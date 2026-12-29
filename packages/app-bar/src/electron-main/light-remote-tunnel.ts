import { spawn } from 'node:child_process';
import { get } from 'node:https';
import { createServer, Socket } from 'node:net';
import { join } from 'node:path';
import type { TLSSocket } from 'node:tls';
import { isSshAlias } from '../common/light-remote';

const loopback = '127.0.0.1';
const destination = '127.0.0.1:8444';

function forward(alias: string) {
    const executable = process.platform === 'win32'
        ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe')
        : '/usr/bin/ssh';
    return spawn(executable, [
        '-T', '-a', '-x', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
        '-o', 'UpdateHostKeys=no', '-o', 'ExitOnForwardFailure=yes', '-o', 'ControlMaster=no',
        '-o', 'ControlPath=none', '-o', 'ForkAfterAuthentication=no', '-o', 'PermitLocalCommand=no',
        '-o', 'ClearAllForwardings=yes', '-o', 'Tunnel=no', '-o', 'ConnectTimeout=10',
        '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=2', '-W', destination, alias
    ], { windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'ignore'] });
}

/**
 * Never release and rebind a port between a readiness probe and navigation. Electron connects
 * to this listener for the entire lifetime of the window. Each TLS stream uses OpenSSH stdio
 * forwarding to a fixed destination, including WebSocket and event streams.
 */
export class LightRemoteTunnel {
    private readonly server = createServer(socket => this.accept(socket));
    private readonly streams = new Set<() => void>();
    private readonly abort = new AbortController();

    constructor(private readonly alias: string, private readonly failed: () => void) {
        if (!isSshAlias(alias)) {
            throw new TypeError('Invalid SSH alias');
        }
        this.server.maxConnections = 24;
        this.server.on('error', failed);
    }

    async start(): Promise<{ origin: string; certificate: string }> {
        const { signal } = this.abort;
        const port = await new Promise<number>((resolve, reject) => {
            signal.addEventListener('abort', () => reject(new Error('Closed')), { once: true });
            this.server.listen({ host: loopback, port: 0, exclusive: true, signal }, () => {
                const address = this.server.address();
                if (address && typeof address !== 'string' && address.address === loopback && address.port > 0) {
                    resolve(address.port);
                } else {
                    reject(new Error('Loopback unavailable'));
                }
            });
        });
        signal.throwIfAborted();
        const origin = `https://${loopback}:${port}`;
        return { origin, certificate: await probe(origin, signal) };
    }

    close(): void {
        this.abort.abort();
        for (const stop of this.streams) {
            stop();
        }
    }

    private accept(socket: Socket): void {
        if (this.abort.signal.aborted || socket.remoteAddress !== loopback) {
            socket.destroy();
            return;
        }
        let child: ReturnType<typeof forward>;
        try {
            child = forward(this.alias);
        } catch {
            socket.destroy();
            this.failed();
            return;
        }
        const stop = () => {
            if (this.streams.delete(stop)) {
                socket.destroy();
                if (child.exitCode === null && child.signalCode === null) {
                    child.kill('SIGKILL');
                }
            }
        };
        this.streams.add(stop);
        socket.on('error', stop).once('close', stop);
        child.on('error', () => {
            if (this.streams.has(stop)) {
                this.failed();
            }
        });
        child.once('exit', code => {
            if (code !== 0 && this.streams.has(stop) && !socket.destroyed) {
                this.failed();
            }
        });
        child.stdin.on('error', stop);
        child.stdout.on('error', stop);
        socket.pipe(child.stdin);
        child.stdout.pipe(socket);
    }
}

/**
 * The service uses a locally generated certificate. Trust the strict SSH host key for the
 * first unauthenticated health request, then pin the leaf in this window's session only.
 * Node's HTTPS client does not follow redirects. Never return the health body to the IDE.
 */
function probe(origin: string, signal: AbortSignal): Promise<string> {
    return new Promise((resolve, reject) => {
        const request = get(`${origin}/api/health`, { agent: false, rejectUnauthorized: false, signal }, response => {
            const certificate = (response.socket as TLSSocket).getPeerX509Certificate()?.toString().replace(/\r/g, '').trim();
            const invalid = () => reject(new Error('Agent Service unavailable'));
            let body = '';
            response.setEncoding('utf8');
            response.on('error', invalid);
            response.on('data', chunk => {
                body += chunk;
                if (body.length > 16_384) {
                    response.destroy();
                    invalid();
                }
            });
            response.on('end', () => {
                try {
                    const health = JSON.parse(body);
                    if (certificate && response.statusCode === 200 && health?.status === 'ok' && [1, 2].includes(health.serviceApi)) {
                        resolve(certificate);
                        return;
                    }
                } catch {
                    // Invalid health response.
                }
                invalid();
            });
        });
        request.on('error', reject);
    });
}
