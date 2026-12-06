import { BackendApplicationContribution } from '@theia/core/lib/node';
import { injectable } from '@theia/core/shared/inversify';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import type { AgentsClient, AgentsFrame, AgentsState } from '../common/agents-api';

interface PendingRequest {
    resolve: (value: unknown) => void;
    reject: (reason: Error) => void;
}

type HostFrame =
    | { type: 'ready'; protocolVersion?: number; state: AgentsState }
    | { type: 'warning'; message?: string }
    | { type: 'frame'; frame: AgentsFrame }
    | { type: 'response'; id?: string | number; result?: unknown; error?: string }
    | { type: 'error'; message?: string };

/**
 * Owns the agent host child process and multiplexes requests and frames between
 * Theia RPC clients and the host. One bridge exists per backend process.
 */
@injectable()
export class AgentsHostBridge implements BackendApplicationContribution {

    protected child: ChildProcessWithoutNullStreams | undefined;
    protected lockConflict = false;
    protected warning: string | undefined;
    protected starting: Promise<void> | undefined;
    protected ready = false;
    protected stopping = false;
    protected requestCounter = 0;
    protected state: AgentsState | undefined;
    protected readonly pending = new Map<string, PendingRequest>();
    protected readonly clients = new Set<AgentsClient>();

    onStart(): void {
        void this.ensureStarted().catch(error => {
            console.error(`[agents-host] startup failed: ${error instanceof Error ? error.message : String(error)}`);
        });
    }

    onStop(): void {
        this.stopping = true;
        this.ready = false;
        this.rejectPending(new Error('Agent host stopped.'));
        this.child?.kill();
        this.child = undefined;
    }

    addClient(client: AgentsClient): void {
        this.clients.add(client);
        if (this.warning) {
            try {
                client.onFrame({ type: 'warning', message: this.warning });
            } catch (error) {
                console.error(`[agents-host] warning delivery failed: ${error instanceof Error ? error.message : String(error)}`);
            }
        }
    }

    removeClient(client: AgentsClient): void {
        this.clients.delete(client);
    }

    getState(): AgentsState | undefined {
        return this.state;
    }

    async ensureStarted(): Promise<void> {
        if (this.ready) {
            return;
        }
        if (this.starting) {
            return this.starting;
        }
        this.starting = new Promise<void>((resolveReady, rejectReady) => {
            this.startHost(resolveReady, rejectReady);
        }).finally(() => {
            this.starting = undefined;
        });
        return this.starting;
    }

    async request<T>(method: string, args: unknown[]): Promise<T> {
        await this.ensureStarted();
        const child = this.child;
        if (!child) {
            throw new Error('Agent host is not running.');
        }
        this.requestCounter += 1;
        const id = `${Date.now().toString(36)}-${this.requestCounter}`;
        return new Promise<T>((resolveRequest, rejectRequest) => {
            this.pending.set(id, {
                resolve: value => resolveRequest(value as T),
                reject: rejectRequest
            });
            child.stdin.write(`${JSON.stringify({ type: 'request', id, method, args })}\n`);
        });
    }

    protected startHost(resolveReady: () => void, rejectReady: (error: Error) => void): void {
        const hostEntry = resolve(__dirname, '..', 'agents-host.mjs');
        const workspace = this.resolveWorkspace();
        const home = resolve(process.env.ARKCODE_HOME ?? join(homedir(), '.arkcode'));
        console.info(`[agents-host] starting ${hostEntry} workspace=${workspace} home=${home}`);

        const child = spawn(process.execPath, [hostEntry, workspace, home], {
            env: {
                ...process.env,
                ELECTRON_RUN_AS_NODE: '1',
                PI_CODING_AGENT_DIR: join(home, 'pi-agent')
            },
            stdio: ['pipe', 'pipe', 'pipe']
        });
        this.child = child;
        this.warning = undefined;
        let settled = false;

        createInterface({ input: child.stdout }).on('line', line => {
            if (line.includes('Another agents host is already running')) {
                this.lockConflict = true;
            }
            const frame = this.parse(line);
            if (!frame) {
                return;
            }
            if (frame.type === 'warning') {
                const message = frame.message ?? 'Agents host warning.';
                this.warning = message;
                console.warn(`[agents-host] warning: ${message}`);
                this.broadcast({ type: 'warning', message });
                return;
            }
            if (frame.type === 'ready') {
                this.lockConflict = false;
                this.ready = true;
                this.state = frame.state;
                settled = true;
                console.info('[agents-host] ready');
                resolveReady();
                return;
            }
            if (frame.type === 'error') {
                const error = new Error(frame.message ?? 'Agent host error.');
                console.error(`[agents-host] ${error.message}`);
                if (!settled) {
                    settled = true;
                    rejectReady(error);
                }
                return;
            }
            if (frame.type === 'response') {
                const key = frame.id === undefined ? undefined : String(frame.id);
                const pending = key === undefined ? undefined : this.pending.get(key);
                if (!pending || key === undefined) {
                    return;
                }
                this.pending.delete(key);
                if (frame.error) {
                    pending.reject(new Error(frame.error));
                } else {
                    pending.resolve(frame.result);
                }
                return;
            }
            if (frame.type === 'frame') {
                this.broadcast(frame.frame);
            }
        });

        createInterface({ input: child.stderr }).on('line', line => {
            if (line.includes('Another agents host is already running')) {
                this.lockConflict = true;
            }
            console.info(`[agents-host] ${line}`);
        });

        child.on('error', error => {
            console.error(`[agents-host] spawn failed: ${error.message}`);
            if (!settled) {
                settled = true;
                rejectReady(error);
            }
        });

        child.on('exit', (code, signal) => {
            console.info(`[agents-host] exited code=${code ?? 'null'} signal=${signal ?? 'null'}`);
            this.ready = false;
            this.state = undefined;
            this.child = undefined;
            const error = new Error(`Agent host exited (code=${code ?? 'null'}, signal=${signal ?? 'null'}).`);
            this.rejectPending(error);
            if (!settled) {
                settled = true;
                rejectReady(error);
            }
            if (!this.stopping && !this.lockConflict) {
                setTimeout(() => {
                    void this.ensureStarted().catch(restartError => {
                        console.error(`[agents-host] restart failed: ${restartError instanceof Error ? restartError.message : String(restartError)}`);
                    });
                }, 1000);
            }
        });
    }

    protected broadcast(frame: AgentsFrame): void {
        for (const client of this.clients) {
            try {
                client.onFrame(frame);
            } catch (error) {
                console.error(`[agents-host] frame delivery failed: ${error instanceof Error ? error.message : String(error)}`);
            }
        }
    }

    protected rejectPending(error: Error): void {
        for (const pending of this.pending.values()) {
            pending.reject(error);
        }
        this.pending.clear();
    }

    protected parse(line: string): HostFrame | undefined {
        try {
            return JSON.parse(line) as HostFrame;
        } catch {
            console.info(`[agents-host] ${line}`);
            return undefined;
        }
    }

    protected resolveWorkspace(): string {
        if (process.env.ARKCODE_AGENTS_WORKSPACE) {
            return resolve(process.env.ARKCODE_AGENTS_WORKSPACE);
        }
        const directories = process.argv
            .slice(1)
            .filter(argument => !argument.startsWith('-') && existsSync(argument) && statSync(argument).isDirectory())
            .map(argument => resolve(argument));
        return directories[directories.length - 1] ?? resolve(process.cwd());
    }
}
