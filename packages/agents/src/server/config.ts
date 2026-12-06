import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path';

/**
 * Server configuration is read from `<home>/server.json` with environment
 * overrides. The file stores only the fields an operator edits; runtime
 * derived values such as the resolved home stay in memory.
 */

export const SERVER_CONFIG_VERSION = 1;
export const DEFAULT_SERVER_PORT = 8444;
export const DEFAULT_SERVER_HOST = '0.0.0.0';
export const DEFAULT_SERVER_USERNAME = 'admin';
export const DEFAULT_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const AUTH_COOKIE_NAME = 'arkcode_session';

export interface ServerListenConfig {
    host: string;
    port: number;
}

export interface ServerTlsConfig {
    enabled: boolean;
    keyPath: string;
    certPath: string;
}

export interface ServerWorkspaceConfig {
    id: string;
    name: string;
    path: string;
}

export interface ServerConfigFile {
    version: 1;
    listen: ServerListenConfig;
    tls: ServerTlsConfig;
    auth: { username: string };
    workspaces: ServerWorkspaceConfig[];
    web?: { root?: string };
    updatedAt?: string;
}

export interface ResolvedServerConfig {
    version: 1;
    home: string;
    configFile: string;
    configFileExists: boolean;
    listen: ServerListenConfig;
    tls: ServerTlsConfig;
    auth: { username: string };
    workspaces: ServerWorkspaceConfig[];
    web: { root: string };
    sessionTtlMs: number;
}

export interface ServerHomeLayout {
    home: string;
    configFile: string;
    webDir: string;
    authFile: string;
    authSessionsFile: string;
    tlsDir: string;
    tlsKeyFile: string;
    tlsCertFile: string;
    pidFile: string;
}

export interface LoadServerConfigOptions {
    home?: string;
    env?: NodeJS.ProcessEnv;
}

export function resolveServerHome(home?: string, env: NodeJS.ProcessEnv = process.env): string {
    const configured = home ?? env.ARKCODE_HOME;
    return resolve(configured && configured.trim() ? configured : join(homedir(), '.arkcode', 'server'));
}

export function serverHomeLayout(home: string): ServerHomeLayout {
    const webDir = join(home, 'web');
    const tlsDir = join(webDir, 'tls');
    return {
        home,
        configFile: join(home, 'server.json'),
        webDir,
        authFile: join(webDir, 'auth.json'),
        authSessionsFile: join(webDir, 'auth-sessions.json'),
        tlsDir,
        tlsKeyFile: join(tlsDir, 'key.pem'),
        tlsCertFile: join(tlsDir, 'cert.pem'),
        pidFile: join(home, 'server.pid')
    };
}

export async function ensureServerHomeLayout(home: string): Promise<ServerHomeLayout> {
    const layout = serverHomeLayout(home);
    await mkdir(layout.webDir, { recursive: true, mode: 0o700 });
    return layout;
}

export function normalizeWorkspaceId(value: string): string {
    const slug = value
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 48);
    return slug || 'workspace';
}

export function normalizeServerWorkspaces(input: unknown): ServerWorkspaceConfig[] {
    if (!Array.isArray(input)) {
        return [];
    }
    const workspaces: ServerWorkspaceConfig[] = [];
    const ids = new Set<string>();
    const paths = new Set<string>();
    for (const item of input) {
        const raw = typeof item === 'string' ? { path: item } : item;
        if (!isRecord(raw) || typeof raw.path !== 'string' || !raw.path.trim()) {
            continue;
        }
        const workspacePath = resolve(raw.path.trim());
        if (paths.has(workspacePath)) {
            continue;
        }
        paths.add(workspacePath);
        const requestedId = typeof raw.id === 'string' && raw.id.trim() ? normalizeWorkspaceId(raw.id) : normalizeWorkspaceId(basename(workspacePath));
        let id = requestedId;
        let suffix = 2;
        while (ids.has(id)) {
            id = `${requestedId}-${suffix}`;
            suffix += 1;
        }
        ids.add(id);
        const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : basename(workspacePath) || workspacePath;
        workspaces.push({ id, name, path: workspacePath });
    }
    return workspaces;
}

export async function loadServerConfig(options: LoadServerConfigOptions = {}): Promise<ResolvedServerConfig> {
    const env = options.env ?? process.env;
    const home = resolveServerHome(options.home, env);
    const layout = serverHomeLayout(home);
    let raw: Record<string, unknown> | undefined;
    try {
        raw = parseConfigObject(await readFile(layout.configFile, 'utf8'), layout.configFile);
    } catch (error) {
        if (!isMissingFile(error)) {
            throw error;
        }
    }

    const listen = isRecord(raw?.listen) ? raw.listen : {};
    const tls = isRecord(raw?.tls) ? raw.tls : {};
    const auth = isRecord(raw?.auth) ? raw.auth : {};
    const web = isRecord(raw?.web) ? raw.web : {};

    const filePort = typeof listen.port === 'number' ? listen.port : undefined;
    const envPort = env.ARKCODE_SERVER_PORT;
    const port = envPort !== undefined && envPort !== ''
        ? parsePort(envPort, 'ARKCODE_SERVER_PORT')
        : parsePort(filePort ?? DEFAULT_SERVER_PORT, 'server.json listen.port');
    const host = firstNonEmpty(env.ARKCODE_SERVER_HOST, typeof listen.host === 'string' ? listen.host : undefined) ?? DEFAULT_SERVER_HOST;

    const tlsEnabled = parseBoolean(env.ARKCODE_SERVER_TLS, 'ARKCODE_SERVER_TLS')
        ?? (typeof tls.enabled === 'boolean' ? tls.enabled : false);
    const keyPath = resolveFromHome(home, firstNonEmpty(env.ARKCODE_SERVER_TLS_KEY, typeof tls.keyPath === 'string' ? tls.keyPath : undefined) ?? layout.tlsKeyFile);
    const certPath = resolveFromHome(home, firstNonEmpty(env.ARKCODE_SERVER_TLS_CERT, typeof tls.certPath === 'string' ? tls.certPath : undefined) ?? layout.tlsCertFile);

    const username = normalizeUsername(firstNonEmpty(env.ARKCODE_SERVER_USERNAME, typeof auth.username === 'string' ? auth.username : undefined) ?? DEFAULT_SERVER_USERNAME);

    const workspaceInput = env.ARKCODE_SERVER_WORKSPACES !== undefined && env.ARKCODE_SERVER_WORKSPACES !== ''
        ? env.ARKCODE_SERVER_WORKSPACES.split(delimiter).map(item => item.trim()).filter(Boolean)
        : env.ARKCODE_AGENTS_WORKSPACE
            ? [env.ARKCODE_AGENTS_WORKSPACE]
            : raw?.workspaces;
    const workspaces = normalizeServerWorkspaces(workspaceInput);

    const configuredWebRoot = firstNonEmpty(env.ARKCODE_WEB_ROOT, typeof web.root === 'string' ? web.root : undefined) ?? '';

    return {
        version: SERVER_CONFIG_VERSION,
        home,
        configFile: layout.configFile,
        configFileExists: raw !== undefined,
        listen: { host, port },
        tls: { enabled: tlsEnabled, keyPath, certPath },
        auth: { username },
        workspaces,
        web: { root: configuredWebRoot ? resolveFromHome(home, configuredWebRoot) : '' },
        sessionTtlMs: DEFAULT_SESSION_TTL_MS
    };
}

export async function saveServerConfig(home: string, config: ServerConfigFile): Promise<ResolvedServerConfig> {
    const layout = await ensureServerHomeLayout(home);
    const file: ServerConfigFile = {
        version: SERVER_CONFIG_VERSION,
        listen: {
            host: config.listen.host,
            port: parsePort(config.listen.port, 'server.json listen.port')
        },
        tls: {
            enabled: config.tls.enabled,
            keyPath: config.tls.keyPath,
            certPath: config.tls.certPath
        },
        auth: { username: normalizeUsername(config.auth.username) },
        workspaces: normalizeServerWorkspaces(config.workspaces),
        web: { root: config.web?.root ?? '' },
        updatedAt: new Date().toISOString()
    };
    await writePrivateFile(layout.configFile, `${JSON.stringify(file, null, 2)}\n`, 0o600);
    return loadServerConfig({ home });
}

export async function writePrivateFile(file: string, content: string | Uint8Array, mode = 0o600): Promise<void> {
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    try {
        await writeFile(temporary, content, { mode });
        await rename(temporary, file);
        await chmod(file, mode).catch(() => undefined);
    } finally {
        await rm(temporary, { force: true }).catch(() => undefined);
    }
}

export function parsePort(value: unknown, source: string): number {
    const port = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : Number.NaN;
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error(`${source} must be an integer between 1 and 65535`);
    }
    return port;
}

export function parseBoolean(value: string | undefined, source: string): boolean | undefined {
    if (value === undefined || value.trim() === '') {
        return undefined;
    }
    switch (value.trim().toLowerCase()) {
        case '1':
        case 'true':
        case 'yes':
        case 'on':
            return true;
        case '0':
        case 'false':
        case 'no':
        case 'off':
            return false;
        default:
            throw new Error(`${source} must be one of 1, 0, true, false, yes, no, on, off`);
    }
}

export function normalizeUsername(value: string): string {
    const username = value.trim();
    if (!username) {
        throw new Error('Server username must not be empty');
    }
    if (/[\s\x00-\x1f]/.test(username)) {
        throw new Error('Server username must not contain whitespace or control characters');
    }
    return username;
}

function parseConfigObject(content: string, file: string): Record<string, unknown> {
    let parsed: unknown;
    try {
        parsed = JSON.parse(content);
    } catch (error) {
        throw new Error(`Cannot parse server configuration at ${file}: ${errorMessage(error)}`);
    }
    if (!isRecord(parsed)) {
        throw new Error(`Server configuration at ${file} must be a JSON object`);
    }
    if (parsed.version !== undefined && parsed.version !== SERVER_CONFIG_VERSION) {
        throw new Error(`Server configuration at ${file} uses unsupported version ${String(parsed.version)}`);
    }
    return parsed;
}

function resolveFromHome(home: string, value: string): string {
    return isAbsolute(value) ? resolve(value) : resolve(home, value);
}

function firstNonEmpty(...values: Array<string | undefined>): string | undefined {
    for (const value of values) {
        if (value && value.trim()) {
            return value.trim();
        }
    }
    return undefined;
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

export function configFileExists(home: string): boolean {
    return existsSync(serverHomeLayout(home).configFile);
}
