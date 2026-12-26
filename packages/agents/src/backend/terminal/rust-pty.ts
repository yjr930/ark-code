// Also transpiled as a standalone CommonJS module for agent-service/native.
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import type { IPty } from 'node-pty';

export type TerminalProcess = Pick<IPty, 'onData' | 'onExit' | 'resize' | 'kill'> & {
    readonly pid?: number;
    write(data: string): void;
};
interface Launch {
    executable: string;
    args: string[];
    env: Record<string, string>;
    cwd: string;
    cols: number;
    rows: number;
}
type Fallback = () => IPty;
type Log = (message: string) => void;
type Action = { op: 'input'; data: string } | { op: 'resize'; cols: number; rows: number };
const frameLimit = 1 << 20;
const timeoutMs = 6000;
const hosts = new Map<string, Host>();
const rejectedLaunch = new Set(['terminal limit reached', 'dimensions must be 1..=1024', 'invalid launch options', 'shell launch failed']);

const hostName = process.platform === 'win32' ? 'arkcode-pty-host.exe' : 'arkcode-pty-host';

function ideHostDirectory(): string | undefined {
    if (!isAbsolute(__dirname)) return;
    // Theia bundles the module into lib/backend/main.js or a nested chunk.
    // Match only the nearest layout boundary; never probe successive ancestors.
    const marker = `${sep}lib${sep}backend${sep}`;
    const boundary = (__dirname + sep).lastIndexOf(marker);
    if (boundary < 0) return;
    const base = __dirname.slice(0, boundary);
    if (!isAbsolute(base)) return;
    const unbundled = base.endsWith(`${sep}packages${sep}agents`);
    try {
        const app = realpathSync(unbundled ? join(base, '../..') : base);
        const manifest = JSON.parse(readFileSync(join(app, 'package.json'), 'utf8'));
        if (manifest.name !== 'ark-code' || manifest.main !== 'lib/backend/start.js') return;
        let directory = join(app, 'packages/agents/native');
        // Source mode can be inherited by an installed IDE. Staged native
        // components always take priority; a flag alone cannot identify a checkout.
        if (!existsSync(directory) && process.env.ARKCODE_SOURCE_MODE !== '0' &&
            !existsSync(join(app, 'RELEASE.json')) && existsSync(join(app, 'rust/pty-host/Cargo.toml')) &&
            existsSync(join(app, 'packages/agents/src/backend/terminal/rust-pty.ts'))) {
            directory = join(app, 'rust/pty-host/target/release');
        }
        const binary = join(directory, hostName);
        if (relative(binary, realpathSync(binary)) === '' && statSync(binary).isFile()) return directory;
    } catch { /* An incomplete or unexpected layout uses node-pty. */ }
    return;
}

export function spawnIdePty(launch: Launch, fallback: Fallback, log: Log): TerminalProcess {
    if (process.env.ARKCODE_RUST_PTY !== '1') return fallback();
    const directory = ideHostDirectory();
    if (directory) return spawnRustPty(directory, launch, fallback, log);
    log('Rust PTY host unavailable; using node-pty.');
    return fallback();
}

export function spawnRustPty(directory: string, launch: Launch, fallback: Fallback, log: Log): TerminalProcess {
    const binary = join(directory, hostName);
    if (!isAbsolute(binary) || !existsSync(binary)) {
        log('Rust PTY host unavailable; using node-pty.');
        return fallback();
    }
    // A lone surrogate in launch settings makes serde_json reject the whole
    // frame, including its ID. Keep that error local to this terminal.
    const invalid = (value: string) => /[\ud800-\udfff]/u.test(value);
    if (invalid(launch.executable) || invalid(launch.cwd) || launch.args.some(invalid) ||
        Object.entries(launch.env).some(([key, value]) => invalid(key) || invalid(value))) {
        log('Rust PTY launch requires valid Unicode; using node-pty.');
        return fallback();
    }
    const id = randomUUID();
    const create = JSON.stringify({ ...launch, op: 'create', id }) + '\n';
    if (Buffer.byteLength(create) > frameLimit || (hosts.get(binary)?.sessions.size ?? 0) >= 16) {
        log('Rust PTY launch exceeds host capacity; using node-pty.');
        return fallback();
    }
    let host = hosts.get(binary);
    if (!host) {
        try {
            host = new Host(binary);
            hosts.set(binary, host);
        } catch {
            log('Cannot start Rust PTY host; using node-pty.');
            return fallback();
        }
    }
    const session = new RustPty(host, id, create, fallback, log);
    host.sessions.set(id, session);
    // Give callers time to install listeners, even when the shared host is ready.
    queueMicrotask(() => host.pump());
    return session;
}

class Host {
    readonly sessions = new Map<string, RustPty>();
    private readonly child: ChildProcessByStdio<Writable, Readable, null>;
    private ready = false;
    private closed = false;
    private partial = '';
    private timer?: NodeJS.Timeout;

    constructor(private readonly binary: string) {
        const child = this.child = spawn(binary, ['--shell'], {
            cwd: dirname(binary), stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, shell: false
        });
        child.on('error', () => this.fail());
        child.stdin.on('error', () => this.fail());
        child.stdout.on('error', () => this.fail());
        child.stdout.on('close', () => this.fail());
        child.on('close', () => { this.fail(); clearTimeout(this.timer); });
        child.stdin.on('drain', () => { if (!this.closed) { clearTimeout(this.timer); this.pump(); } });
        child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
            if (this.closed) return;
            this.partial += chunk;
            while (!this.closed) {
                const end = this.partial.indexOf('\n');
                if (end < 0) break;
                const line = this.partial.slice(0, end);
                this.partial = this.partial.slice(end + 1);
                try {
                    if (Buffer.byteLength(line) > frameLimit || !this.receive(JSON.parse(line))) return this.fail();
                } catch { return this.fail(); }
            }
            if (this.partial.length > frameLimit) this.fail();
        });
    }

    private receive(frame: Record<string, unknown>): boolean {
        if (!this.ready) {
            if (frame.type !== 'ready') return false;
            this.ready = true;
            this.pump();
            return true;
        }
        if (typeof frame.id !== 'string' || !frame.id) return false;
        const session = this.sessions.get(frame.id);
        // Input or stop may cross a natural exit in the opposite pipe.
        if (!session) return frame.type === 'error' && frame.message === 'unknown terminal';
        if (frame.type === 'created' && frame.pid !== this.child.pid && typeof frame.pid === 'number' &&
            Number.isSafeInteger(frame.pid) && frame.pid > 0) return session.created(frame.pid);
        if (frame.type === 'error' && typeof frame.message === 'string') return session.error(frame.message);
        if (session.pid === undefined) return false;
        if (frame.type === 'data' && typeof frame.data === 'string') session.events.emit('data', frame.data);
        else if (frame.type === 'exit' && typeof frame.exitCode === 'number' && Number.isSafeInteger(frame.exitCode)) session.exit(frame.exitCode);
        else return false;
        return true;
    }

    // Keep one bounded FIFO per shell. Once write returns false Node owns that
    // frame; nothing else enters its buffer until drain, including new creates.
    pump(): void {
        const input = this.child.stdin;
        if (!this.ready || this.closed || input.writableNeedDrain) return;
        try {
            for (const session of this.sessions.values()) {
                for (let line; (line = session.next()) !== undefined;) {
                    if (!input.write(line)) {
                        this.timer = setTimeout(() => this.fail(), timeoutMs);
                        return;
                    }
                }
            }
        } catch { queueMicrotask(() => this.fail()); }
    }

    remove(id: string): void {
        this.sessions.delete(id);
        if (!this.sessions.size) this.close();
    }

    private close(): void {
        if (this.closed) return;
        this.closed = true;
        hosts.delete(this.binary);
        this.partial = '';
        clearTimeout(this.timer);
        // EOF is the protocol's shutdown request. Allow the host to reap jobs.
        this.child.stdin.end();
        this.timer = setTimeout(() => this.child.kill('SIGKILL'), timeoutMs).unref();
    }

    fail(): void {
        if (this.closed) return;
        this.close();
        for (const session of this.sessions.values()) session.lost();
    }
}

class RustPty implements TerminalProcess {
    readonly events = new EventEmitter();
    pid?: number;
    private native?: IPty;
    private stopping = false;
    private exited = false;
    private timer?: NodeJS.Timeout;
    private readonly pending: string[] = [];
    private bytes = 0;

    constructor(private host: Host | undefined, readonly id: string, private create: string | undefined,
        private fallback: Fallback | undefined, private readonly log: Log) {
        this.timer = setTimeout(() => this.host?.fail(), timeoutMs);
    }

    readonly onData: IPty['onData'] = listener => {
        this.events.on('data', listener);
        return { dispose: () => this.events.off('data', listener) };
    };
    readonly onExit: IPty['onExit'] = listener => {
        this.events.on('exit', listener);
        return { dispose: () => this.events.off('exit', listener) };
    };

    next(): string | undefined {
        if (this.create !== undefined) {
            const line = this.create;
            this.create = undefined; // From this write onward a shell may exist.
            return line;
        }
        if (!this.pid && !this.stopping) return;
        const line = this.pending.shift();
        if (line) this.bytes -= Buffer.byteLength(line);
        return line;
    }

    created(pid: number): boolean {
        if (this.pid || this.create) return false;
        this.pid = pid;
        this.fallback = undefined;
        if (!this.stopping) clearTimeout(this.timer);
        this.host?.pump();
        return true;
    }

    private enqueue(action: Action | { op: 'stop' }): void {
        const line = JSON.stringify({ ...action, id: this.id }) + '\n';
        const bytes = Buffer.byteLength(line);
        if (bytes > frameLimit || this.pending.length >= 64 || this.bytes + bytes > 2 * frameLimit) {
            throw new Error('Rust PTY input exceeds queue capacity');
        }
        this.pending.push(line);
        this.bytes += bytes;
        this.host?.pump();
    }

    write(data: string): void {
        if (this.exited || this.stopping) return;
        if (this.native) return this.native.write(data);
        if (data.length > frameLimit) throw new Error('Rust PTY input exceeds frame capacity');
        // serde_json rejects unpaired UTF-16 surrogates. Match a UTF-8 pipe.
        this.enqueue({ op: 'input', data: Buffer.from(data).toString() });
    }

    resize(cols: number, rows: number): void {
        if (this.exited || this.stopping) return;
        if (this.native) return this.native.resize(cols, rows);
        if (![cols, rows].every(n => Number.isInteger(n) && n >= 1 && n <= 1024)) throw new Error('Rust PTY dimensions must be 1..1024');
        this.enqueue({ op: 'resize', cols, rows });
    }

    kill(): void {
        if (this.exited || this.stopping) return;
        this.stopping = true;
        if (this.native) return this.native.kill();
        if (this.create) {
            this.detach();
            queueMicrotask(() => this.exit(1));
            return;
        }
        clearTimeout(this.timer);
        this.timer = setTimeout(() => this.host?.fail(), timeoutMs);
        this.pending.length = 0;
        this.bytes = 0;
        this.enqueue({ op: 'stop' });
    }

    private detach(): void {
        clearTimeout(this.timer);
        this.host?.remove(this.id);
        this.host = undefined;
        this.create = undefined;
        this.fallback = undefined;
    }

    exit(exitCode: number): void {
        if (this.exited) return;
        this.exited = true;
        this.detach();
        this.native = undefined;
        this.pending.length = 0;
        this.events.emit('exit', { exitCode });
        this.events.removeAllListeners();
    }

    lost(): void {
        if (this.create) return this.useFallback();
        this.log('Lost Rust PTY host after requesting a shell; terminating the terminal.');
        this.exit(1);
    }

    error(message: string): boolean {
        if (!this.pid) {
            if (this.create || !rejectedLaunch.has(message)) return false;
            this.useFallback();
        } else if (!this.stopping) {
            // Input is not acknowledged individually. Continuing after a lost
            // write could execute a later command against an incomplete line.
            this.log('Rust PTY rejected a terminal operation; terminating the terminal.');
            this.kill();
        }
        return true;
    }

    private useFallback(): void {
        if (this.stopping || !this.fallback) return this.exit(1);
        const fallback = this.fallback;
        this.detach();
        this.log('Rust PTY could not launch the shell; using node-pty.');
        try {
            const native = this.native = fallback();
            this.pid = native.pid;
            native.onData(data => this.events.emit('data', data));
            native.onExit(({ exitCode }) => this.exit(exitCode));
            for (const line of this.pending) {
                const action: Action = JSON.parse(line);
                if (action.op === 'resize') native.resize(action.cols, action.rows);
                else native.write(action.data);
            }
            this.pending.length = 0;
        } catch {
            this.log('Cannot start or initialize the node-pty fallback.');
            try { this.native?.kill(); } catch { /* The child may have already exited. */ }
            this.exit(1);
        }
    }
}
