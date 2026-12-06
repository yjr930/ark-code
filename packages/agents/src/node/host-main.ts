import { createInterface } from 'node:readline';
import { mkdir, open, readFile, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { registerBunOAuthFlows } from '@earendil-works/pi-ai/bun-oauth';
import type { AgentsFrame } from '../common/agents-api';
import { createAgentRuntime, type AgentRuntime } from './agent/index';
import { startWebGateway, type WebGateway } from './web-gateway';

const PROTOCOL_VERSION = 1;

// OAuth provider flows are loaded through computed imports by the pi SDK, which a
// bundle cannot follow. Register the statically bundled flows before the runtime starts.
registerBunOAuthFlows();

interface HostRequest {
    type?: string;
    id?: string | number;
    method?: string;
    args?: unknown[];
}

function log(message: string): void {
    process.stderr.write(`[agents-host] ${message}\n`);
}

function send(payload: unknown): void {
    process.stdout.write(`${JSON.stringify(payload)}\n`);
}

const workspace = resolve(process.argv[2] ?? process.cwd());
const home = resolve(process.argv[3] ?? join(workspace, '.arkcode'));

/**
 * Warning shown when the workspace lock is held by another instance. Multiple Ark Code
 * instances share one Agents home, so the lock is advisory: hosts always start, and only
 * the lock owner deletes the lock file.
 */
const ADVISORY_LOCK_WARNING = 'Another Ark Code instance is using this workspace. Agents sessions are shared; operate the agent in one instance at a time.';

interface WorkspaceLock {
    /** Releases the lock. A host that did not create the lock gets a no-op release. */
    release: () => Promise<void>;
    /** Advisory message forwarded to the frontend as a warning frame. */
    warning?: string;
}

function describeError(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function isProcessAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        // EPERM means the process exists but belongs to another user.
        return (error as NodeJS.ErrnoException).code !== 'ESRCH';
    }
}

async function acquireWorkspaceLock(): Promise<WorkspaceLock> {
    const noopRelease = async (): Promise<void> => undefined;
    const directory = join(workspace, '.arkcode', 'agents');
    const lockFile = join(directory, 'host.lock');
    try {
        await mkdir(directory, { recursive: true });
    } catch (error) {
        const message = `Cannot create the Agents workspace lock directory for ${workspace}: ${describeError(error)}`;
        log(`advisory: ${message}`);
        return { release: noopRelease, warning: message };
    }
    for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
            const handle = await open(lockFile, 'wx');
            await handle.writeFile(JSON.stringify({ pid: process.pid, workspace, started: new Date().toISOString() }));
            await handle.close();
            return {
                release: async () => {
                    await unlink(lockFile).catch(() => undefined);
                }
            };
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
                const message = `Cannot acquire the Agents workspace lock for ${workspace}: ${describeError(error)}. Continuing without the lock.`;
                log(`advisory: ${message}`);
                return { release: noopRelease, warning: message };
            }
            const existing = await readFile(lockFile, 'utf8').then(text => JSON.parse(text) as { pid?: number }).catch(() => undefined);
            if (existing?.pid && isProcessAlive(existing.pid)) {
                log(`advisory: ${ADVISORY_LOCK_WARNING} (lock owned by pid ${existing.pid})`);
                return { release: noopRelease, warning: ADVISORY_LOCK_WARNING };
            }
            await unlink(lockFile).catch(() => undefined);
        }
    }
    const message = `Cannot acquire the Agents workspace lock for ${workspace}. Continuing without the lock.`;
    log(`advisory: ${message}`);
    return { release: noopRelease, warning: message };
}

async function main(): Promise<void> {
    await mkdir(home, { recursive: true });
    const lock = await acquireWorkspaceLock();
    process.env.PI_CODING_AGENT_DIR = join(home, 'pi-agent');

    let webGateway: WebGateway | undefined;
    let runtime: AgentRuntime;
    try {
        runtime = await createAgentRuntime({
            workspace,
            home,
            fake: process.env.ARKCODE_AGENTS_FAKE === '1',
            onFrame: (frame: AgentsFrame) => {
                send({ type: 'frame', frame });
                webGateway?.broadcast(frame);
            }
        });
    } catch (error) {
        send({ type: 'error', message: error instanceof Error ? error.message : String(error) });
        log(`runtime startup failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
        process.exit(1);
    }

    const state = await runtime.getState();
    send({ type: 'ready', protocolVersion: PROTOCOL_VERSION, state });
    if (lock.warning) {
        send({ type: 'warning', message: lock.warning });
        log(`warning sent: ${lock.warning}`);
    }
    webGateway = await startWebGateway(runtime, home, workspace);
    log(`ready workspace=${workspace} home=${home} sessions=${state.sessions.length}`);

    let stopping = false;
    const shutdown = async (): Promise<void> => {
        if (stopping) {
            return;
        }
        stopping = true;
        await webGateway?.close().catch(error => log(`web gateway close failed: ${String(error)}`));
        await runtime.dispose().catch(error => log(`dispose failed: ${String(error)}`));
        await lock.release().catch(() => undefined);
        process.exit(0);
    };

    const reader = createInterface({ input: process.stdin });
    reader.on('line', line => {
        const text = line.trim();
        if (!text) {
            return;
        }
        let request: HostRequest;
        try {
            request = JSON.parse(text) as HostRequest;
        } catch {
            send({ type: 'error', message: 'Invalid JSON request.' });
            return;
        }
        if (request.type !== 'request' || typeof request.method !== 'string') {
            send({ type: 'error', message: 'Invalid request envelope.' });
            return;
        }
        const method = request.method;
        if (method === 'shutdown') {
            send({ type: 'response', id: request.id, result: { shuttingDown: true } });
            void shutdown();
            return;
        }
        const implementation = (runtime as unknown as Record<string, unknown>)[method];
        if (typeof implementation !== 'function') {
            send({ type: 'response', id: request.id, error: `Unknown method: ${method}` });
            return;
        }
        void Promise.resolve()
            .then(() => implementation.apply(runtime, request.args ?? []))
            .then(result => {
                send({ type: 'response', id: request.id, result });
            })
            .catch(error => {
                send({
                    type: 'response',
                    id: request.id,
                    error: error instanceof Error ? error.message : String(error)
                });
            });
    });
    reader.on('close', () => {
        // A standalone Web host has no supervisor pipe; keep running until SIGTERM.
        if (!process.env.ARKCODE_WEB_PORT) {
            void shutdown();
        }
    });

    process.on('SIGTERM', () => {
        void shutdown();
    });
    process.on('SIGINT', () => {
        void shutdown();
    });
}

main().catch(error => {
    send({ type: 'error', message: error instanceof Error ? error.message : String(error) });
    log(`startup failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
    process.exit(1);
});
