import { spawn } from 'node:child_process';
import { randomBytes, X509Certificate } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { connect } from 'node:net';
import { basename, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { loadStoredAuth, saveAuthCredentials } from './auth.js';
import {
    DEFAULT_SERVER_HOST,
    DEFAULT_SERVER_PORT,
    DEFAULT_SERVER_USERNAME,
    loadServerConfig,
    normalizeServerWorkspaces,
    normalizeUsername,
    parseBoolean,
    parsePort,
    resolveServerHome,
    saveServerConfig,
    serverHomeLayout,
    type ResolvedServerConfig,
    type ServerConfigFile,
    type ServerWorkspaceConfig
} from './config.js';
import { LOGIN_PAGE, INDEX_PAGE, resolveWebRoot, SERVER_PROTOCOL_VERSION } from './server.js';
import { ensureTlsCertificate } from './tls.js';

/**
 * `arkcode-server` CLI. Arguments are parsed from process.argv directly; the
 * gateway package does not depend on a CLI framework.
 */

interface ParsedArgs {
    positionals: string[];
    flags: Map<string, string[]>;
}

interface TlsStatus {
    enabled: boolean;
    keyPath: string;
    certPath: string;
    keyPresent: boolean;
    certPresent: boolean;
    notAfter?: string;
    error?: string;
}

interface StatusReport {
    home: string;
    configFile: string;
    configFileExists: boolean;
    listen: { host: string; port: number };
    tls: TlsStatus;
    auth: {
        configured: boolean;
        username?: string;
        activeSessions?: number;
        error?: string;
    };
    workspaces: ServerWorkspaceConfig[];
    web: {
        root: string;
        present: boolean;
        loginPage: boolean;
        indexPage: boolean;
    };
    process: { pid?: number; running: boolean };
    port: { listening: boolean };
}

const USAGE = `arkcode-server ${SERVER_PROTOCOL_VERSION}

Usage:
  arkcode-server init [options]     Create server.json and credentials
  arkcode-server start [options]    Run the agent host and Web gateway in the foreground
  arkcode-server passwd [options]   Replace the login password
  arkcode-server status [options]   Show configuration and runtime status

Options:
  --home <path>         Server home containing server.json (default ~/.arkcode/server)
  --host <address>      Listen address (default ${DEFAULT_SERVER_HOST})
  --port <number>       Listen port (default ${DEFAULT_SERVER_PORT})
  --username <name>     Login user name (default ${DEFAULT_SERVER_USERNAME})
  --password <text>     Password for init and passwd (generated when omitted)
  --tls                 Enable TLS in server.json (init also creates a certificate)
  --no-tls              Disable TLS
  --tls-key <path>      TLS private key path
  --tls-cert <path>     TLS certificate path
  --workspace <path>    Workspace to register; repeat for multiple paths
  --web-root <path>     Web asset directory (default app/lib/agents-web)
  --force               Overwrite an existing server.json during init
  --json                Print status as JSON
  --help                Show this message

Environment:
  ARKCODE_HOME, ARKCODE_SERVER_HOST, ARKCODE_SERVER_PORT,
  ARKCODE_SERVER_TLS, ARKCODE_SERVER_TLS_KEY, ARKCODE_SERVER_TLS_CERT,
  ARKCODE_SERVER_USERNAME, ARKCODE_SERVER_WORKSPACES, ARKCODE_WEB_ROOT

start reads server.json, launches app/lib/agents-host.mjs with the first
workspace, and serves the Web gateway from the host process. The server home
must be <ARKCODE_HOME>/server so the host gateway finds the credentials
written by init. Set ARKCODE_HOST_ENTRY to override the host bundle path.
`;

async function main(): Promise<void> {
    const args = parseArgs(process.argv.slice(2));
    if (args.positionals.length === 0 || args.flags.has('help') || args.flags.has('h')) {
        process.stdout.write(USAGE);
        return;
    }
    switch (args.positionals[0]) {
        case 'init':
            await runInit(args);
            return;
        case 'start':
            await runStart(args);
            return;
        case 'passwd':
            await runPasswd(args);
            return;
        case 'status':
            await runStatus(args);
            return;
        default:
            throw new Error(`Unknown command "${args.positionals[0]}". Run arkcode-server --help.`);
    }
}

async function runInit(args: ParsedArgs): Promise<void> {
    const home = resolveServerHome(flag(args, 'home'));
    const layout = serverHomeLayout(home);
    if (existsSync(layout.configFile) && !boolFlag(args, 'force')) {
        throw new Error(`Configuration already exists at ${layout.configFile}. Use --force to overwrite it.`);
    }

    const username = normalizeUsername(flag(args, 'username') ?? process.env.ARKCODE_SERVER_USERNAME ?? DEFAULT_SERVER_USERNAME);
    const password = flag(args, 'password') ?? generatePassword();
    if (password.length < 8) {
        throw new Error('Password must be at least 8 characters');
    }
    const host = flag(args, 'host') ?? DEFAULT_SERVER_HOST;
    const port = parsePort(flag(args, 'port') ?? DEFAULT_SERVER_PORT, '--port');
    const tlsEnabled = hasFlag(args, 'no-tls') ? false : boolFlag(args, 'tls') ?? false;
    const workspaceValues = flagValues(args, 'workspace');
    const workspacePaths = workspaceValues.length > 0 ? workspaceValues : [process.cwd()];
    const workspaces = normalizeServerWorkspaces(workspacePaths);
    const keyPath = resolve(flag(args, 'tls-key') ?? layout.tlsKeyFile);
    const certPath = resolve(flag(args, 'tls-cert') ?? layout.tlsCertFile);
    const webRoot = flag(args, 'web-root');

    const configFile: ServerConfigFile = {
        version: 1,
        listen: { host, port },
        tls: { enabled: tlsEnabled, keyPath, certPath },
        auth: { username },
        workspaces,
        web: { root: webRoot ? resolve(webRoot) : '' }
    };
    await saveServerConfig(home, configFile);
    await saveAuthCredentials(home, username, password);

    let tlsMessage = 'disabled';
    if (tlsEnabled) {
        const config = await loadServerConfig({ home });
        const material = await ensureTlsCertificate(config);
        tlsMessage = `${material.generated ? 'generated' : 'existing'} ${material.certPath}`;
    }

    const lines = [
        'Ark Code server initialized.',
        `Home: ${home}`,
        `Config: ${layout.configFile}`,
        `Listen: ${host}:${port}`,
        `Username: ${username}`,
        `Password: ${password}`,
        'The password is shown once; record it before closing this terminal.',
        `TLS: ${tlsMessage}`,
        'Workspaces:',
        ...workspaces.map(workspace => `  - ${workspace.id}  ${workspace.path}`),
        `Start: arkcode-server start --home ${home}`
    ];
    process.stdout.write(`${lines.join('\n')}\n`);
}

interface HostProcessOptions {
    config: ResolvedServerConfig;
    workspace: ServerWorkspaceConfig;
    hostHome: string;
    hostEntry: string;
    pidFile: string;
}

async function runStart(args: ParsedArgs): Promise<void> {
    const config = await loadServerConfig({ home: flag(args, 'home') });
    applyConfigOverrides(config, args);

    const layout = serverHomeLayout(config.home);
    const stored = await loadStoredAuth(layout.authFile);
    if (!stored) {
        throw new Error(`Authentication is not configured at ${layout.authFile}. Run "arkcode-server init --home ${config.home}" first.`);
    }
    const requestedUsername = flag(args, 'username');
    if (requestedUsername && requestedUsername !== stored.username) {
        throw new Error(`Stored username is "${stored.username}", not "${requestedUsername}". Use arkcode-server passwd to change it.`);
    }
    if (config.workspaces.length === 0) {
        throw new Error(`No workspaces are configured in ${layout.configFile}. Run "arkcode-server init --workspace <path>" first, or add a workspace to that file.`);
    }
    const workspace = config.workspaces[0];
    if (!existsSync(workspace.path)) {
        throw new Error(`Workspace path does not exist: ${workspace.path}`);
    }

    // The host Web gateway reads its server data from <host home>/server.
    // Keep the CLI server home aligned with that layout so the credentials
    // written by init are the credentials the gateway loads at startup.
    if (basename(config.home) !== 'server') {
        throw new Error([
            `The agent host Web gateway reads server data from <host-home>/server, but the server home is ${config.home}.`,
            `Use a server home named "server", for example ${join(dirname(config.home), 'server')}, and run init there.`,
            'The --home option points at the directory that contains server.json.'
        ].join('\n'));
    }
    const hostHome = dirname(config.home);
    const hostEntry = resolveHostEntry();

    const existingPid = await readPid(layout.pidFile);
    if (existingPid !== undefined && isProcessRunning(existingPid)) {
        throw new Error(`Another arkcode-server instance is running with PID ${existingPid}.`);
    }
    if (await probeTcp(config.listen.host, config.listen.port)) {
        throw new Error(`Port ${config.listen.port} on ${config.listen.host} is already in use.`);
    }

    const displayHost = config.listen.host === '0.0.0.0' || config.listen.host === '::'
        ? '127.0.0.1'
        : config.listen.host;
    const url = `http://${formatUrlHost(displayHost)}:${config.listen.port}`;
    const lines = [
        'Ark Code server',
        `  Home: ${config.home}`,
        `  Host home (ARKCODE_HOME): ${hostHome}`,
        `  Workspace: ${workspace.path}`,
        `  Web: ${url} (bind ${config.listen.host}:${config.listen.port})`,
        `  Agent host: ${hostEntry}`
    ];
    if (config.workspaces.length > 1) {
        lines.push(
            `  Workspaces: ${config.workspaces.length} configured; this host serves only the first (${workspace.path}).`,
            '  Additional workspaces are ignored until the host supports multiple workspaces.'
        );
    }
    if (config.tls.enabled) {
        lines.push('  TLS: enabled in server.json, but the host Web gateway currently serves HTTP; start does not apply TLS.');
    }
    lines.push('Press Ctrl+C to stop.');
    process.stdout.write(`${lines.join('\n')}\n`);

    await runHostProcess({
        config,
        workspace,
        hostHome,
        hostEntry,
        pidFile: layout.pidFile
    });
}

async function runHostProcess(options: HostProcessOptions): Promise<void> {
    const { config, workspace, hostHome, hostEntry, pidFile } = options;
    const env: NodeJS.ProcessEnv = {
        ...process.env,
        ARKCODE_HOME: hostHome,
        ARKCODE_WEB_PORT: String(config.listen.port),
        ARKCODE_WEB_HOST: config.listen.host,
        ARKCODE_WEB_USERNAME: config.auth.username
    };
    if (config.web.root) {
        env.ARKCODE_WEB_ROOT = config.web.root;
    } else {
        delete env.ARKCODE_WEB_ROOT;
    }
    delete env.ARKCODE_WEB_PASSWORD;

    await new Promise<void>((resolvePromise, rejectPromise) => {
        const child = spawn(process.execPath, [hostEntry, workspace.path, hostHome], {
            env,
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true
        });
        let settled = false;
        let stopping = false;
        let stopTimer: NodeJS.Timeout | undefined;

        const finish = (error?: Error): void => {
            if (settled) {
                return;
            }
            settled = true;
            if (stopTimer) {
                clearTimeout(stopTimer);
            }
            void removePidFile(pidFile).then(() => {
                if (error) {
                    rejectPromise(error);
                } else {
                    resolvePromise();
                }
            });
        };

        const forwardSignal = (signal: NodeJS.Signals): void => {
            if (settled) {
                return;
            }
            if (stopping) {
                child.kill('SIGKILL');
                return;
            }
            stopping = true;
            process.stderr.write(`[arkcode-server] received ${signal}; forwarding to the agent host\n`);
            try {
                child.kill(signal);
            } catch (error) {
                process.stderr.write(`[arkcode-server] cannot forward ${signal}: ${errorMessage(error)}\n`);
                child.kill('SIGKILL');
            }
            stopTimer = setTimeout(() => {
                if (settled) {
                    return;
                }
                process.stderr.write('[arkcode-server] agent host did not stop in 15 seconds; killing it\n');
                child.kill('SIGKILL');
            }, 15000);
            stopTimer.unref();
        };
        process.on('SIGINT', () => forwardSignal('SIGINT'));
        process.on('SIGTERM', () => forwardSignal('SIGTERM'));

        child.once('error', error => {
            finish(new Error(`Cannot start the agent host at ${hostEntry}: ${errorMessage(error)}`));
        });
        child.once('spawn', () => {
            try {
                mkdirSync(dirname(pidFile), { recursive: true });
                writeFileSync(pidFile, `${child.pid}\n`, { mode: 0o644 });
            } catch (error) {
                process.stderr.write(`[arkcode-server] cannot write ${pidFile}: ${errorMessage(error)}\n`);
            }
            process.stderr.write(`[arkcode-server] agent host started (PID ${child.pid})\n`);
        });

        const reportListening = (line: string): void => {
            const listening = /\[agents-web\] listening (\S+)/.exec(line);
            if (listening?.[1]) {
                process.stdout.write(`Ark Code server listening on ${listening[1]}\n`);
            }
        };
        if (child.stdout) {
            createInterface({ input: child.stdout }).on('line', line => {
                let message: unknown;
                try {
                    message = JSON.parse(line);
                } catch {
                    process.stderr.write(`${line}\n`);
                    reportListening(line);
                    return;
                }
                if (!isRecord(message)) {
                    return;
                }
                if (message.type === 'error' && typeof message.message === 'string') {
                    process.stderr.write(`[arkcode-server] agent host error: ${message.message}\n`);
                } else if (message.type === 'ready') {
                    process.stderr.write('[arkcode-server] agent host ready\n');
                }
            });
        }
        if (child.stderr) {
            createInterface({ input: child.stderr }).on('line', line => {
                process.stderr.write(`${line}\n`);
                reportListening(line);
            });
        }
        child.once('exit', (code, signal) => {
            const expected = stopping || code === 0 || signal === 'SIGINT' || signal === 'SIGTERM';
            if (expected) {
                finish();
                return;
            }
            finish(new Error(`Agent host exited unexpectedly (${signal ? `signal ${signal}` : `code ${code}`}).`));
        });
    });
}

function resolveHostEntry(): string {
    const configured = process.env.ARKCODE_HOST_ENTRY?.trim();
    if (configured) {
        const entry = resolve(configured);
        if (existsSync(entry)) {
            return entry;
        }
        throw new Error([
            `ARKCODE_HOST_ENTRY points to ${entry}, which does not exist.`,
            'Build the host from the app repository root with "npm run build:agents" or "node packages/agents/scripts/build-host.mjs".'
        ].join('\n'));
    }
    const cliDirectory = dirname(fileURLToPath(import.meta.url));
    const candidates = hostEntryCandidates(cliDirectory);
    const found = candidates.find(candidate => existsSync(candidate));
    if (found) {
        return found;
    }
    throw new Error([
        'The agent host bundle is missing.',
        `Looked for: ${candidates.join(', ')}`,
        'Build it from the app repository root with "npm run build:agents" or "node packages/agents/scripts/build-host.mjs".',
        'Set ARKCODE_HOST_ENTRY to use another path.'
    ].join('\n'));
}

function hostEntryCandidates(cliDirectory: string): string[] {
    const values: string[] = [
        join(cliDirectory, 'agents-host.mjs'),
        resolve(cliDirectory, '..', 'agents-host.mjs'),
        resolve(process.cwd(), 'lib', 'agents-host.mjs'),
        resolve(cliDirectory, '..', '..', '..', '..', 'lib', 'agents-host.mjs')
    ];
    const candidates: string[] = [];
    for (const value of values) {
        const candidate = resolve(value);
        if (!candidates.includes(candidate)) {
            candidates.push(candidate);
        }
    }
    return candidates;
}

function formatUrlHost(host: string): string {
    return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

async function runPasswd(args: ParsedArgs): Promise<void> {
    const home = resolveServerHome(flag(args, 'home'));
    const layout = serverHomeLayout(home);
    const stored = await loadStoredAuth(layout.authFile);
    if (!stored) {
        throw new Error(`No credentials found at ${layout.authFile}. Run "arkcode-server init --home ${home}" first.`);
    }
    const username = normalizeUsername(flag(args, 'username') ?? stored.username);
    const password = flag(args, 'password') ?? generatePassword();
    await saveAuthCredentials(home, username, password);
    process.stdout.write([
        'Password updated.',
        `Home: ${home}`,
        `Username: ${username}`,
        `Password: ${password}`,
        'The password is shown once; existing login sessions were invalidated.'
    ].join('\n') + '\n');
}

async function runStatus(args: ParsedArgs): Promise<void> {
    const home = resolveServerHome(flag(args, 'home'));
    const config = await loadServerConfig({ home });
    const layout = serverHomeLayout(home);

    let storedUsername: string | undefined;
    let authError: string | undefined;
    try {
        storedUsername = (await loadStoredAuth(layout.authFile))?.username;
    } catch (error) {
        authError = errorMessage(error);
    }
    const activeSessions = await countActiveSessions(layout.authSessionsFile);
    const tls = await tlsStatus(config);
    const pid = await readPid(layout.pidFile);
    const running = pid !== undefined && isProcessRunning(pid);
    const listening = await probeTcp(config.listen.host, config.listen.port);
    const webRoot = resolveWebRoot(config.web.root || undefined);

    const report: StatusReport = {
        home,
        configFile: layout.configFile,
        configFileExists: config.configFileExists,
        listen: config.listen,
        tls,
        auth: {
            configured: storedUsername !== undefined,
            username: storedUsername,
            activeSessions,
            error: authError
        },
        workspaces: config.workspaces,
        web: {
            root: webRoot,
            present: existsSync(webRoot),
            loginPage: existsSync(join(webRoot, LOGIN_PAGE)),
            indexPage: existsSync(join(webRoot, INDEX_PAGE))
        },
        process: { pid, running },
        port: { listening }
    };

    if (boolFlag(args, 'json')) {
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
        return;
    }
    process.stdout.write(formatStatus(report));
}

function applyConfigOverrides(config: ResolvedServerConfig, args: ParsedArgs): void {
    const host = flag(args, 'host');
    if (host) {
        config.listen.host = host;
    }
    const port = flag(args, 'port');
    if (port) {
        config.listen.port = parsePort(port, '--port');
    }
    if (hasFlag(args, 'no-tls')) {
        config.tls.enabled = false;
    } else {
        const tls = boolFlag(args, 'tls');
        if (tls !== undefined) {
            config.tls.enabled = tls;
        }
    }
    const keyPath = flag(args, 'tls-key');
    if (keyPath) {
        config.tls.keyPath = resolve(keyPath);
        config.tls.enabled = true;
    }
    const certPath = flag(args, 'tls-cert');
    if (certPath) {
        config.tls.certPath = resolve(certPath);
        config.tls.enabled = true;
    }
    const webRoot = flag(args, 'web-root');
    if (webRoot) {
        config.web.root = resolve(webRoot);
    }
}

async function tlsStatus(config: ResolvedServerConfig): Promise<TlsStatus> {
    const keyPresent = existsSync(config.tls.keyPath);
    const certPresent = existsSync(config.tls.certPath);
    const status: TlsStatus = {
        enabled: config.tls.enabled,
        keyPath: config.tls.keyPath,
        certPath: config.tls.certPath,
        keyPresent,
        certPresent
    };
    if (!config.tls.enabled) {
        return status;
    }
    try {
        const certificate = new X509Certificate(await readFile(config.tls.certPath));
        status.notAfter = certificate.validTo;
    } catch (error) {
        status.error = errorMessage(error);
    }
    return status;
}

async function countActiveSessions(file: string): Promise<number | undefined> {
    try {
        const parsed = JSON.parse(await readFile(file, 'utf8')) as unknown;
        if (!isRecord(parsed) || !isRecord(parsed.sessions)) {
            return 0;
        }
        const now = Date.now();
        return Object.values(parsed.sessions).filter(value => typeof value === 'number' && value > now).length;
    } catch (error) {
        return isMissingFile(error) ? 0 : undefined;
    }
}

async function readPid(file: string): Promise<number | undefined> {
    try {
        const value = Number.parseInt((await readFile(file, 'utf8')).trim(), 10);
        return Number.isInteger(value) && value > 0 ? value : undefined;
    } catch {
        return undefined;
    }
}

async function removePidFile(file: string): Promise<void> {
    await rm(file, { force: true }).catch(() => undefined);
}

function isProcessRunning(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'EPERM';
    }
}

function probeTcp(host: string, port: number, timeoutMs = 500): Promise<boolean> {
    const target = host === '0.0.0.0' ? '127.0.0.1' : host === '::' ? '::1' : host;
    return new Promise(resolvePromise => {
        const socket = connect({ host: target, port });
        let settled = false;
        const finish = (value: boolean): void => {
            if (settled) {
                return;
            }
            settled = true;
            socket.destroy();
            resolvePromise(value);
        };
        socket.setTimeout(timeoutMs);
        socket.once('connect', () => finish(true));
        socket.once('timeout', () => finish(false));
        socket.once('error', () => finish(false));
    });
}

function formatStatus(report: StatusReport): string {
    const tls = report.tls.enabled
        ? `enabled (${report.tls.certPresent ? 'certificate present' : 'certificate missing'}${report.tls.notAfter ? `, valid until ${report.tls.notAfter}` : ''})`
        : 'disabled';
    const auth = report.auth.configured
        ? `${report.auth.username} (configured)${report.auth.activeSessions !== undefined ? `, ${report.auth.activeSessions} active session(s)` : ''}`
        : 'not configured';
    const workspaceLines = report.workspaces.length > 0
        ? report.workspaces.map(workspace => `    - ${workspace.id}  ${workspace.path}`)
        : ['    (none)'];
    const lines = [
        'Ark Code server status',
        `  Home: ${report.home}`,
        `  Config: ${report.configFile} (${report.configFileExists ? 'present' : 'missing'})`,
        `  Listen: ${report.listen.host}:${report.listen.port}`,
        `  TLS: ${tls}`,
        `  Authentication: ${auth}${report.auth.error ? ` [${report.auth.error}]` : ''}`,
        `  Workspaces: ${report.workspaces.length}`,
        ...workspaceLines,
        `  Web assets: ${report.web.root} (${report.web.present ? 'present' : 'missing'}, login page ${report.web.loginPage ? 'present' : 'missing'})`,
        `  Process: ${report.process.running ? `running (PID ${report.process.pid})` : report.process.pid ? `not running (stale PID ${report.process.pid})` : 'not running'}`,
        `  Port: ${report.port.listening ? 'listening' : 'not listening'}`
    ];
    return `${lines.join('\n')}\n`;
}

function parseArgs(argv: string[]): ParsedArgs {
    const positionals: string[] = [];
    const flags = new Map<string, string[]>();
    for (let index = 0; index < argv.length; index += 1) {
        const argument = argv[index];
        if (argument === '--') {
            positionals.push(...argv.slice(index + 1));
            break;
        }
        if (argument.startsWith('--')) {
            const body = argument.slice(2);
            const equals = body.indexOf('=');
            if (equals >= 0) {
                addFlag(flags, body.slice(0, equals), body.slice(equals + 1));
                continue;
            }
            const next = argv[index + 1];
            if (next !== undefined && !next.startsWith('--')) {
                addFlag(flags, body, next);
                index += 1;
            } else {
                addFlag(flags, body, 'true');
            }
            continue;
        }
        if (argument.startsWith('-') && argument.length > 1) {
            addFlag(flags, argument.slice(1), 'true');
            continue;
        }
        positionals.push(argument);
    }
    return { positionals, flags };
}

function addFlag(flags: Map<string, string[]>, name: string, value: string): void {
    const values = flags.get(name) ?? [];
    values.push(value);
    flags.set(name, values);
}

function flag(args: ParsedArgs, name: string): string | undefined {
    const values = args.flags.get(name);
    return values?.[values.length - 1];
}

function flagValues(args: ParsedArgs, name: string): string[] {
    return args.flags.get(name) ?? [];
}

function hasFlag(args: ParsedArgs, name: string): boolean {
    return args.flags.has(name);
}

function boolFlag(args: ParsedArgs, name: string): boolean | undefined {
    if (!args.flags.has(name)) {
        return undefined;
    }
    return parseBoolean(flag(args, name), `--${name}`) ?? true;
}

function generatePassword(): string {
    return randomBytes(18).toString('base64url');
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function isMissingFile(error: unknown): boolean {
    return Boolean(error && typeof error === 'object' && 'code' in error && (error as NodeJS.ErrnoException).code === 'ENOENT');
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

main().catch(error => {
    console.error(`arkcode-server: ${errorMessage(error)}`);
    process.exitCode = 1;
});
