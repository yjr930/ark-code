import { inject, injectable } from '@theia/core/shared/inversify';
import type { RemoteSSHConnectionProviderOptions } from '@theia/remote/lib/electron-common/remote-ssh-connection-provider';
import { RemoteConnectionService } from '@theia/remote/lib/electron-node/remote-connection-service';
import type { RemoteSSHConnection } from '@theia/remote/lib/electron-node/ssh/remote-ssh-connection-provider';
import { once } from 'node:events';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import type { RecoveryAction, RecoveryState, SshHost, SshSession } from '../common/ssh-recovery';
import { SshHistory } from './ssh-history';

type Connect = (
    options: RemoteSSHConnectionProviderOptions,
    interactive: boolean,
    signal: AbortSignal,
    expectedHost: string,
    activity?: () => void,
    previousRemotePort?: number
) => Promise<RemoteSSHConnection>;

export const SSH_STALL_TIMEOUT = 60_000;
export const SSH_ATTEMPT_HARD_CAP = 20 * 60_000;

const retryDelays = [2000, 4000, 8000, 16000, 30000];
const maxRetryDelay = 30000;
const idleLease = 30 * 60_000;
const attachGrace = 10_000;

function authenticationFailed(error: unknown): boolean {
    const failure = error as { level?: string; message?: string } | undefined;
    return failure?.level === 'client-authentication'
        || (typeof error === 'string' ? error : failure?.message) === 'All configured authentication methods failed';
}

function fatalFailure(error: unknown): boolean {
    const failure = error as { fatal?: boolean; message?: string } | undefined;
    const message = typeof error === 'string' ? error : failure?.message;
    return failure?.fatal === true
        || (typeof message === 'string' && message.startsWith('SSH configuration '));
}

interface PendingAttempt {
    controller: AbortController;
    token: number;
    stall: NodeJS.Timeout;
    hard: NodeJS.Timeout;
}

/** The local endpoint belongs to the session, not to any one SSH connection. */
@injectable()
export class SshTunnels {
    private readonly tunnels = new Map<number, Tunnel>();
    private readonly history = new SshHistory();
    private stopped = false;

    constructor(@inject(RemoteConnectionService) private readonly connections: RemoteConnectionService) { }

    async open(options: RemoteSSHConnectionProviderOptions, remote: RemoteSSHConnection): Promise<string> {
        const original = { ...options };
        const server = createServer();
        let disconnected = false;
        const lost = () => { disconnected = true; };
        const listener = remote.onDidDisconnect(lost);
        remote.client.once('close', lost);
        try {
            // Both Electron and Node connect to localhost. Pin the listener to IPv4 loopback
            // so Node's DNS preference for ::1 cannot exclude IPv4 clients.
            server.listen(0, '127.0.0.1');
            await once(server, 'listening');
            if (this.stopped || disconnected) {
                throw new Error('SSH session closed while opening the local proxy');
            }
            const port = (server.address() as AddressInfo).port;
            const tunnel = new Tunnel(port, server, this.connections, original, remote, () => {
                if (this.tunnels.get(port) === tunnel) {
                    this.close(port);
                }
            });
            this.tunnels.set(port, tunnel);
            return String(port);
        } catch (error) {
            server.close();
            remote.dispose();
            throw error;
        } finally {
            listener.dispose();
            remote.client.off('close', lost);
        }
    }

    recordLogin(port: number): void {
        const target = this.tunnels.get(port)?.identity;
        if (target) {
            void this.history.recordLogin(target);
        }
    }

    recentHosts(): Promise<SshHost[]> {
        return this.history.recentHosts();
    }

    async readSession(port: number): Promise<SshSession | undefined> {
        const target = this.tunnels.get(port)?.identity;
        return target && this.history.readSession(target);
    }

    async saveSession(port: number, session: SshSession): Promise<void> {
        const target = this.tunnels.get(port)?.identity;
        if (target) {
            await this.history.saveSession(target, session);
        }
    }

    recover(port: number, action: RecoveryAction, connect: Connect): RecoveryState | undefined {
        return this.tunnels.get(port)?.recover(action, connect);
    }

    close(port: number): boolean {
        const tunnel = this.tunnels.get(port);
        if (!tunnel) {
            return false;
        }
        this.tunnels.delete(port);
        tunnel.close();
        return true;
    }

    onStop(): void {
        this.stopped = true;
        for (const port of [...this.tunnels.keys()]) {
            this.close(port);
        }
    }
}

class Tunnel {
    private readonly sockets = new Map<Socket, number>();
    private readonly state: RecoveryState;
    private live?: { remote: RemoteSSHConnection; release(): void };
    private pending?: PendingAttempt;
    private lease?: NodeJS.Timeout;
    private retryTimer?: NodeJS.Timeout;
    private connect?: Connect;
    private remoteBackendPort?: number;
    private protectedUntil = 0;
    private generation = 0;
    private readonly onConnection: (socket: Socket) => void;
    private readonly onServerError: () => void;

    constructor(
        private readonly port: number,
        private readonly server: Server,
        private readonly connections: RemoteConnectionService,
        private readonly options: RemoteSSHConnectionProviderOptions,
        remote: RemoteSSHConnection,
        private readonly expire: () => void
    ) {
        this.state = { phase: 'connected', name: remote.name, attempt: 0 };
        this.onConnection = socket => this.forward(socket);
        this.onServerError = () => this.expire();
        server.on('connection', this.onConnection);
        server.on('error', this.onServerError);
        this.attach(remote);
    }

    get identity(): SshHost | undefined {
        const { host, user } = this.options;
        return this.live ? { host, user } : undefined;
    }

    private forward(socket: Socket): void {
        const remote = this.live?.remote;
        if (!remote) {
            socket.destroy();
            return;
        }
        this.sockets.set(socket, 0);
        socket.on('error', () => socket.destroy());
        socket.once('close', () => this.sockets.delete(socket));
        try {
            remote.forwardOut(socket);
        } catch {
            socket.destroy();
        }
    }

    private attach(remote: RemoteSSHConnection): void {
        remote.localPort = this.port;
        this.remoteBackendPort = typeof remote.remotePort === 'number' && remote.remotePort > 0
            ? remote.remotePort
            : this.remoteBackendPort;
        this.clearRetryTimer();
        const registration = this.connections.register(remote);
        const lost = () => {
            if (this.live?.remote === remote) {
                // Theia already disposes the client on disconnect. A client close can also arrive independently.
                this.detach();
                if (this.state.phase === 'paused') {
                    this.armLease();
                } else {
                    this.wait();
                }
            }
        };
        const listener = remote.onDidDisconnect(lost);
        remote.client.once('close', lost);
        this.live = {
            remote,
            release: () => {
                listener.dispose();
                remote.client.off('close', lost);
                registration.dispose();
            }
        };
        clearTimeout(this.lease);
        this.lease = undefined;
        this.protectedUntil = Date.now() + attachGrace;
        // SSH setup can succeed while the workspace socket is still unreachable.
        this.state.phase = 'connected';
        delete this.state.retryAt;
    }

    private detach(): RemoteSSHConnection | undefined {
        const live = this.live;
        this.live = undefined;
        live?.release();
        for (const socket of this.sockets.keys()) {
            socket.destroy();
        }
        this.sockets.clear();
        return live?.remote;
    }

    recover(action: RecoveryAction, connect: Connect): RecoveryState {
        this.connect = connect;
        this.lease?.refresh();
        const now = Date.now();
        // A page may report a stale backend while another page still receives replies.
        // Sample forwarded bytes without adding a data listener before SSH starts piping.
        for (const [socket, previous] of this.sockets) {
            if (previous > 0 && socket.bytesWritten > previous) {
                this.protectedUntil = now + attachGrace;
            }
            this.sockets.set(socket, socket.bytesWritten);
        }
        const { phase, retryAt } = this.state;
        const due = phase === 'waiting' && (action === 'online' || (action === 'auto' && retryAt !== undefined && now >= retryAt));
        const stale = phase === 'connected' && action === 'auto' && now >= this.protectedUntil;
        if (action === 'restored') {
            if (this.live && !this.pending) {
                this.clearRetryTimer();
                this.state.attempt = 0;
                this.state.phase = 'connected';
                delete this.state.retryAt;
                this.protectedUntil = now + attachGrace;
            }
        } else if (action === 'pause') {
            this.cancel();
            this.state.phase = 'paused';
            delete this.state.retryAt;
            // Pausing retries must leave an existing connection available to other pages.
            if (!this.live) {
                this.armLease();
            }
        } else if (action === 'retry') {
            // A manual retry always cancels the current attempt and starts over interactively.
            this.cancel();
            void this.reconnect(connect, true);
        } else if (this.pending) {
            // Status, automatic and online polls must never start a second parallel attempt.
        } else if (stale && this.state.attempt >= retryDelays.length) {
            // Keep the last live SSH connection available for a late workspace handshake.
            this.clearRetryTimer();
            this.state.phase = 'failed';
            delete this.state.retryAt;
        } else if (due || stale) {
            void this.reconnect(connect, false);
        }
        this.ensureRetryTimer();
        return { ...this.state };
    }

    private async reconnect(connect: Connect, interactive: boolean): Promise<void> {
        this.clearRetryTimer();
        this.state.phase = 'connecting';
        this.state.attempt = interactive ? 0 : this.state.attempt + 1;
        delete this.state.retryAt;
        const token = ++this.generation;
        const controller = new AbortController();
        const pending = { controller, token } as PendingAttempt;
        const activity = () => {
            if (this.pending !== pending) {
                return;
            }
            clearTimeout(pending.stall);
            pending.stall = setTimeout(() => this.timeoutAttempt(pending), SSH_STALL_TIMEOUT);
            pending.stall.unref();
        };
        pending.stall = setTimeout(() => this.timeoutAttempt(pending), SSH_STALL_TIMEOUT);
        pending.hard = setTimeout(() => this.timeoutAttempt(pending), SSH_ATTEMPT_HARD_CAP);
        pending.stall.unref();
        pending.hard.unref();
        this.pending = pending;
        let remote: RemoteSSHConnection | undefined;
        try {
            this.detach()?.dispose();
            remote = await connect(
                { ...this.options },
                interactive,
                controller.signal,
                this.state.name,
                activity,
                this.remoteBackendPort
            );
            if (controller.signal.aborted || token !== this.generation) {
                remote.dispose();
                return;
            }
            this.attach(remote);
        } catch (error) {
            remote?.dispose();
            if (!controller.signal.aborted && token === this.generation) {
                this.wait(error);
            }
        } finally {
            clearTimeout(pending.stall);
            clearTimeout(pending.hard);
            if (this.pending === pending) {
                this.pending = undefined;
                this.ensureRetryTimer();
            }
        }
    }

    private timeoutAttempt(pending: PendingAttempt): void {
        if (this.pending !== pending || this.state.phase !== 'connecting') {
            return;
        }
        this.pending = undefined;
        this.generation++;
        clearTimeout(pending.stall);
        clearTimeout(pending.hard);
        const error = new Error('Remote SSH connection timed out');
        pending.controller.abort(error);
        this.wait(error);
    }

    private cancel(): void {
        this.clearRetryTimer();
        const pending = this.pending;
        this.pending = undefined;
        this.generation++;
        if (pending) {
            clearTimeout(pending.stall);
            clearTimeout(pending.hard);
            pending.controller.abort();
        }
    }

    private wait(error?: unknown): void {
        this.clearRetryTimer();
        const delay = retryDelays[this.state.attempt] ?? maxRetryDelay;
        if (authenticationFailed(error)) {
            this.state.phase = 'authentication';
            delete this.state.retryAt;
        } else if (fatalFailure(error)) {
            this.state.phase = 'failed';
            delete this.state.retryAt;
        } else {
            this.state.phase = 'waiting';
            this.state.retryAt = Date.now() + delay;
            this.scheduleRetry();
        }
        this.armLease();
    }

    private clearRetryTimer(): void {
        if (this.retryTimer !== undefined) {
            clearTimeout(this.retryTimer);
            this.retryTimer = undefined;
        }
    }

    private ensureRetryTimer(): void {
        if (this.retryTimer === undefined && !this.pending && this.connect
            && this.state.phase === 'waiting' && this.state.retryAt !== undefined) {
            this.scheduleRetry();
        }
    }

    private scheduleRetry(): void {
        this.clearRetryTimer();
        const connect = this.connect;
        const retryAt = this.state.retryAt;
        if (!connect || retryAt === undefined || this.state.phase !== 'waiting' || this.pending) {
            return;
        }
        const delay = Math.max(0, retryAt - Date.now());
        this.retryTimer = setTimeout(() => {
            this.retryTimer = undefined;
            if (this.state.phase !== 'waiting' || this.pending || this.connect === undefined) {
                return;
            }
            if (this.state.retryAt !== undefined && Date.now() < this.state.retryAt) {
                this.scheduleRetry();
                return;
            }
            void this.reconnect(this.connect, false);
        }, delay);
        this.retryTimer.unref();
    }

    private armLease(): void {
        // Only abandoned disconnected sessions expire in the background.
        this.lease ??= setTimeout(this.expire, idleLease).unref();
    }

    close(): void {
        this.state.phase = 'closed';
        clearTimeout(this.lease);
        this.lease = undefined;
        this.cancel();
        this.server.off('connection', this.onConnection);
        this.server.off('error', this.onServerError);
        this.server.close();
        this.detach()?.dispose();
    }
}
