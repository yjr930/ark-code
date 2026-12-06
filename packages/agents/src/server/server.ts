import { createReadStream } from 'node:fs';
import { existsSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import cookie from '@fastify/cookie';
import websocket from '@fastify/websocket';
import Fastify, {
    type FastifyInstance,
    type FastifyReply,
    type FastifyRequest,
    type FastifyServerOptions
} from 'fastify';
// qrcode 1.5.x ships without type declarations. The documented CommonJS API is
// imported through the default export, which Node and esbuild both support.
// @ts-ignore qrcode has no bundled type declarations.
import qrCodeModule from 'qrcode';
import { AuthService, createAuthHandlers, type LoginBody } from './auth.js';
import type { ResolvedServerConfig } from './config.js';
import { registerFilePreview } from './files.js';
import { createUnavailableRuntimePort } from './runtime.js';
import { ensureTlsCertificate } from './tls.js';
import { AGENT_WEBSOCKET_PATH, registerAgentWebSocket, type RuntimePort } from './ws.js';

/**
 * Fastify gateway used by the Web shell and by long-running servers.
 *
 * REST carries health, authentication and static assets. Agent commands and
 * frames travel over `/ws/agent`; the runtime is injected through RuntimePort.
 */

export const SERVER_PROTOCOL_VERSION = 1;
export const LOGIN_PAGE = 'login.html';
export const INDEX_PAGE = 'index.html';

const PUBLIC_API_PATHS = new Set([
    '/api/health',
    '/api/qr',
    '/api/auth/login',
    '/api/auth/logout',
    '/api/auth/session'
]);

const HOST_HEADER = /^(?:[A-Za-z0-9._-]+|\[[0-9A-Fa-f:.]+\])(?::\d{1,5})?$/;

interface QrCodeRenderer {
    toDataURL(text: string, options?: { errorCorrectionLevel?: 'L' | 'M' | 'Q' | 'H'; margin?: number; width?: number }): Promise<string>;
}

const qrCode = qrCodeModule as QrCodeRenderer;

const MIME_TYPES: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.htm': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.cjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.map': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.ico': 'image/x-icon',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.txt': 'text/plain; charset=utf-8',
    '.wasm': 'application/wasm'
};

export interface CreateServerOptions {
    config: ResolvedServerConfig;
    auth?: AuthService;
    runtime?: RuntimePort;
    webRoot?: string;
    logger?: FastifyServerOptions['logger'];
    heartbeatMs?: number;
}

export interface ListenResult {
    url: string;
    host: string;
    port: number;
    tls: boolean;
    address: string;
}

export interface AgentGateway {
    readonly app: FastifyInstance;
    readonly config: ResolvedServerConfig;
    readonly auth: AuthService;
    readonly webRoot: string;
    listen(): Promise<ListenResult>;
    close(): Promise<void>;
}

export interface HealthResponse {
    status: 'ok';
    service: 'arkcode-server';
    protocolVersion: number;
    time: string;
    tls: boolean;
    authConfigured: boolean;
    webAssets: boolean;
}

export async function createServer(options: CreateServerOptions): Promise<AgentGateway> {
    const config = options.config;
    const webRoot = resolveWebRoot(options.webRoot ?? config.web.root);

    const https = config.tls.enabled
        ? await (async () => {
            const material = await ensureTlsCertificate(config);
            return { key: material.key, cert: material.cert };
        })()
        : undefined;

    // Fastify overloads narrow the instance type for HTTPS. The gateway exposes
    // the default HTTP instance type and accepts TLS material at runtime.
    const app = (https
        ? Fastify({ logger: options.logger ?? true, https, bodyLimit: 1024 * 1024 })
        : Fastify({ logger: options.logger ?? true, bodyLimit: 1024 * 1024 })) as FastifyInstance;

    const auth = options.auth ?? new AuthService({
        home: config.home,
        secureCookies: config.tls.enabled,
        sessionTtlMs: config.sessionTtlMs
    });
    await auth.initialize();

    const runtime = options.runtime ?? createUnavailableRuntimePort();

    await app.register(cookie);
    await app.register(websocket, { options: { maxPayload: 28 * 1024 * 1024 } });

    app.addHook('onRequest', async (request, reply) => {
        const pathname = requestPathname(request.raw.url ?? request.url);
        if (pathname.startsWith('/api/') && !PUBLIC_API_PATHS.has(pathname) && !auth.isAuthenticated(request)) {
            reply.code(401).send({ error: 'Authentication required' });
            return;
        }
    });

    app.addHook('onSend', async (_request, reply, payload) => {
        reply.header('x-content-type-options', 'nosniff');
        reply.header('x-frame-options', 'SAMEORIGIN');
        reply.header('referrer-policy', 'same-origin');
        return payload;
    });

    app.setErrorHandler<Error>((error, request, reply) => {
        request.log.error({ err: error }, 'request failed');
        const statusCode = errorStatusCode(error);
        if (statusCode >= 500) {
            reply.code(500).send({ error: 'Internal server error' });
            return;
        }
        reply.code(statusCode).send({ error: error.message });
    });

    const handlers = createAuthHandlers(auth);

    app.get('/api/health', async (): Promise<HealthResponse> => ({
        status: 'ok',
        service: 'arkcode-server',
        protocolVersion: SERVER_PROTOCOL_VERSION,
        time: new Date().toISOString(),
        tls: config.tls.enabled,
        authConfigured: auth.configured,
        webAssets: existsSync(join(webRoot, LOGIN_PAGE)) || existsSync(join(webRoot, INDEX_PAGE))
    }));

    app.get('/api/qr', async (request, reply) => {
        // The payload is always the origin of this server. Query parameters are
        // ignored so the endpoint cannot be turned into an open redirect.
        const host = request.headers.host;
        if (!host || !HOST_HEADER.test(host)) {
            return reply.code(400).send({ error: 'The request host is not usable' });
        }
        const forwardedProto = request.headers['x-forwarded-proto'];
        const forwarded = Array.isArray(forwardedProto) ? forwardedProto[0] : forwardedProto;
        const negotiated = forwarded?.split(',')[0].trim() || request.protocol;
        const protocol = negotiated === 'https' ? 'https' : 'http';
        const url = `${protocol}://${host}/`;
        try {
            const dataUrl = await qrCode.toDataURL(url, { errorCorrectionLevel: 'M', margin: 1, width: 240 });
            reply.header('cache-control', 'no-store');
            return { url, dataUrl };
        } catch (error) {
            request.log.error({ err: error }, 'qr code generation failed');
            return reply.code(500).send({ error: 'Unable to generate the QR code' });
        }
    });

    app.post<{ Body: LoginBody }>('/api/auth/login', (request, reply) => handlers.login(request, reply));
    app.post('/api/auth/logout', (request, reply) => handlers.logout(request, reply));
    app.get('/api/auth/session', (request, reply) => handlers.session(request, reply));

    const fileRoot = config.workspaces[0]?.path;
    if (fileRoot) {
        registerFilePreview(app, async () => {
            try {
                const state = (await runtime.call('getState', [])) as { runtime?: { workspace?: { path?: unknown } } } | undefined;
                const active = state?.runtime?.workspace?.path;
                if (typeof active === 'string' && active.trim()) {
                    return active;
                }
            } catch {
                // A standalone gateway has no runtime; use the configured workspace.
            }
            return fileRoot;
        });
    }

    registerAgentWebSocket(app, {
        runtime,
        isAuthenticated: request => auth.isAuthenticated(request),
        path: AGENT_WEBSOCKET_PATH,
        heartbeatMs: options.heartbeatMs
    });

    app.setNotFoundHandler(async (request, reply) => {
        const pathname = requestPathname(request.raw.url ?? request.url);
        if (pathname.startsWith('/api/') || pathname.startsWith('/ws/')) {
            reply.code(404).send({ error: 'Not found' });
            return;
        }
        if (request.method !== 'GET' && request.method !== 'HEAD') {
            reply.code(404).send({ error: 'Not found' });
            return;
        }
        await serveWebRequest(request, reply, webRoot, auth);
    });

    let listening = false;
    let closing = false;

    return {
        app,
        config,
        auth,
        webRoot,
        async listen(): Promise<ListenResult> {
            if (listening) {
                throw new Error('The server is already listening');
            }
            const address = await app.listen({ host: config.listen.host, port: config.listen.port });
            listening = true;
            const bound = app.server.address();
            const port = typeof bound === 'object' && bound !== null ? bound.port : config.listen.port;
            const scheme = config.tls.enabled ? 'https' : 'http';
            const displayHost = config.listen.host === '0.0.0.0' || config.listen.host === '::'
                ? '127.0.0.1'
                : config.listen.host;
            return {
                url: `${scheme}://${formatHost(displayHost)}:${port}`,
                host: config.listen.host,
                port,
                tls: config.tls.enabled,
                address
            };
        },
        async close(): Promise<void> {
            if (closing) {
                return;
            }
            closing = true;
            await app.close();
            listening = false;
        }
    };
}

export function webRootCandidates(explicit?: string): string[] {
    const configured = explicit || process.env.ARKCODE_WEB_ROOT;
    if (configured && configured.trim()) {
        return [resolve(configured)];
    }
    const moduleDir = dirname(fileURLToPath(import.meta.url));
    const appRoot = findApplicationRoot(moduleDir) ?? findApplicationRoot(process.cwd());
    const candidates = [
        ...(appRoot ? [resolve(appRoot, 'lib', 'agents-web')] : []),
        resolve(moduleDir, 'agents-web'),
        resolve(moduleDir, '..', 'agents-web'),
        resolve(moduleDir, '..', '..', '..', '..', 'lib', 'agents-web'),
        resolve(process.cwd(), 'lib', 'agents-web'),
        resolve(process.cwd(), 'app', 'lib', 'agents-web')
    ];
    return [...new Set(candidates)];
}

export function resolveWebRoot(explicit?: string): string {
    const candidates = webRootCandidates(explicit);
    return candidates.find(candidate => existsSync(candidate)) ?? candidates[0];
}

function findApplicationRoot(start: string): string | undefined {
    let current = resolve(start);
    for (let depth = 0; depth < 8; depth += 1) {
        if (existsSync(join(current, 'packages', 'agents')) || existsSync(join(current, 'lib', 'backend'))) {
            return current;
        }
        const parent = resolve(current, '..');
        if (parent === current) {
            return undefined;
        }
        current = parent;
    }
    return undefined;
}

async function serveWebRequest(request: FastifyRequest, reply: FastifyReply, webRoot: string, auth: AuthService): Promise<void> {
    const pathname = requestPathname(request.raw.url ?? request.url);
    const authenticated = auth.isAuthenticated(request);

    if (!authenticated) {
        if (isPageRequest(pathname, request)) {
            await sendNamedPage(reply, webRoot, LOGIN_PAGE);
            return;
        }
        const asset = await resolveStaticFile(webRoot, pathname);
        if (asset) {
            await sendResolvedFile(reply, asset);
            return;
        }
        reply.code(404).type('text/plain; charset=utf-8').send('Not found\n');
        return;
    }

    const asset = await resolveStaticFile(webRoot, pathname);
    if (asset) {
        await sendResolvedFile(reply, asset);
        return;
    }
    if (isPageRequest(pathname, request)) {
        await sendNamedPage(reply, webRoot, INDEX_PAGE);
        return;
    }
    reply.code(404).type('text/plain; charset=utf-8').send('Not found\n');
}

function isPageRequest(pathname: string, request: FastifyRequest): boolean {
    if (pathname === '' || pathname === '/' || pathname.endsWith('/')) {
        return true;
    }
    const extension = extname(pathname).toLowerCase();
    if (extension === '' || extension === '.html' || extension === '.htm') {
        return true;
    }
    const accept = request.headers.accept;
    return typeof accept === 'string' && accept.includes('text/html');
}

async function sendNamedPage(reply: FastifyReply, webRoot: string, fileName: string): Promise<void> {
    const file = await resolveStaticFile(webRoot, `/${fileName}`);
    if (!file) {
        sendWebDiagnostic(reply, webRoot, fileName);
        return;
    }
    await sendResolvedFile(reply, file);
}

async function sendResolvedFile(reply: FastifyReply, file: string): Promise<void> {
    let info: Awaited<ReturnType<typeof stat>>;
    try {
        info = await stat(file);
    } catch {
        reply.code(404).type('text/plain; charset=utf-8').send('Not found\n');
        return;
    }
    if (!info.isFile()) {
        reply.code(404).type('text/plain; charset=utf-8').send('Not found\n');
        return;
    }
    const extension = extname(file).toLowerCase();
    reply.header('content-type', MIME_TYPES[extension] ?? 'application/octet-stream');
    reply.header('content-length', info.size);
    reply.header('last-modified', info.mtime.toUTCString());
    reply.header('cache-control', extension === '.html' || extension === '.htm' ? 'no-cache' : 'public, max-age=300');
    await reply.send(createReadStream(file));
}

async function resolveStaticFile(webRoot: string, pathname: string): Promise<string | undefined> {
    let decoded: string;
    try {
        decoded = decodeURIComponent(pathname);
    } catch {
        return undefined;
    }
    const relativePath = decoded.replace(/^[/\\]+/, '');
    if (!relativePath || relativePath.includes('\0')) {
        return undefined;
    }
    const candidate = resolve(webRoot, relativePath);
    const relation = relative(webRoot, candidate);
    if (relation.startsWith('..') || isAbsolute(relation)) {
        return undefined;
    }
    try {
        const realRoot = await realpath(webRoot);
        const realCandidate = await realpath(candidate);
        if (realCandidate !== realRoot && !realCandidate.startsWith(realRoot + sep)) {
            return undefined;
        }
        return realCandidate;
    } catch {
        return undefined;
    }
}

function sendWebDiagnostic(reply: FastifyReply, webRoot: string, fileName: string): void {
    const directoryPresent = existsSync(webRoot);
    const lines = [
        'Ark Code Web assets are not available.',
        `Web root: ${webRoot} (${directoryPresent ? 'present' : 'missing'})`,
        `Expected file: ${join(webRoot, fileName)}`,
        'Build the Web shell into app/lib/agents-web, or set ARKCODE_WEB_ROOT.'
    ];
    reply.code(404).type('text/plain; charset=utf-8').send(`${lines.join('\n')}\n`);
}

function requestPathname(url: string): string {
    const raw = url.split('?')[0] || '/';
    try {
        return decodeURIComponent(raw);
    } catch {
        return raw;
    }
}

function formatHost(host: string): string {
    return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

function errorStatusCode(error: unknown): number {
    if (error && typeof error === 'object' && 'statusCode' in error && typeof (error as { statusCode?: unknown }).statusCode === 'number') {
        return (error as { statusCode: number }).statusCode;
    }
    return 500;
}
