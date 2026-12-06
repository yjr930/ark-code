import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { promisify } from 'node:util';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
    AUTH_COOKIE_NAME,
    DEFAULT_SESSION_TTL_MS,
    normalizeUsername,
    serverHomeLayout,
    writePrivateFile
} from './config.js';

/**
 * Username and password authentication for the Web gateway.
 *
 * The password hash lives in `<home>/web/auth.json`. Login sessions are
 * persisted in `<home>/web/auth-sessions.json`, keyed by the SHA-256 digest of
 * the cookie token, so the file never contains a usable bearer token.
 */

const scrypt = promisify(scryptCallback);
const AUTH_FILE_VERSION = 1;
const SESSION_FILE_VERSION = 1;
const LOGIN_WINDOW_MS = 60 * 1000;
const LOGIN_ATTEMPT_LIMIT = 5;

export interface StoredAuth {
    version: 1;
    username: string;
    passwordHash: string;
    updatedAt: string;
}

interface PersistedAuthSessions {
    version: 1;
    fingerprint: string;
    sessions: Record<string, number>;
}

export interface AuthServiceOptions {
    home: string;
    cookieName?: string;
    sessionTtlMs?: number;
    secureCookies?: boolean;
}

export type LoginFailureReason = 'invalid-credentials' | 'not-configured' | 'rate-limited';

export type LoginResult =
    | { ok: true; username: string; expiresAt: number }
    | { ok: false; reason: LoginFailureReason; retryAfterSeconds?: number };

export interface LoginBody {
    username?: string;
    password?: string;
}

export interface AuthHandlers {
    login(request: FastifyRequest<{ Body: LoginBody }>, reply: FastifyReply): Promise<unknown>;
    logout(request: FastifyRequest, reply: FastifyReply): Promise<unknown>;
    session(request: FastifyRequest, reply: FastifyReply): Promise<unknown>;
}

export async function hashPassword(password: string, salt = randomBytes(16).toString('hex')): Promise<string> {
    const digest = await scrypt(password, salt, 64) as Buffer;
    return `scrypt$${salt}$${digest.toString('hex')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
    const [algorithm, salt, expectedHex] = stored.split('$');
    if (algorithm !== 'scrypt' || !salt || !expectedHex || !/^[0-9a-f]+$/i.test(expectedHex)) {
        return false;
    }
    const expected = Buffer.from(expectedHex, 'hex');
    if (expected.length === 0) {
        return false;
    }
    const actual = await scrypt(password, salt, expected.length) as Buffer;
    return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export async function loadStoredAuth(file: string): Promise<StoredAuth | undefined> {
    let content: string;
    try {
        content = await readFile(file, 'utf8');
    } catch (error) {
        if (isMissingFile(error)) {
            return undefined;
        }
        throw new Error(`Cannot read authentication file at ${file}: ${errorMessage(error)}`, { cause: error });
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(content);
    } catch (error) {
        throw new Error(`Cannot parse authentication file at ${file}: ${errorMessage(error)}`, { cause: error });
    }
    if (!isRecord(parsed)
        || parsed.version !== AUTH_FILE_VERSION
        || typeof parsed.username !== 'string'
        || typeof parsed.passwordHash !== 'string'
        || !parsed.username.trim()
        || !parsed.passwordHash.startsWith('scrypt$')) {
        throw new Error(`Authentication file at ${file} is invalid`);
    }
    return {
        version: AUTH_FILE_VERSION,
        username: parsed.username,
        passwordHash: parsed.passwordHash,
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : ''
    };
}

export async function saveAuthCredentials(home: string, username: string, password: string): Promise<StoredAuth> {
    if (password.length < 8) {
        throw new Error('Password must be at least 8 characters');
    }
    const layout = serverHomeLayout(home);
    const stored: StoredAuth = {
        version: AUTH_FILE_VERSION,
        username: normalizeUsername(username),
        passwordHash: await hashPassword(password),
        updatedAt: new Date().toISOString()
    };
    await writePrivateFile(layout.authFile, `${JSON.stringify(stored, null, 2)}\n`, 0o600);
    await rm(layout.authSessionsFile, { force: true }).catch(() => undefined);
    return stored;
}

export class AuthService {

    readonly home: string;
    readonly authFile: string;
    readonly sessionsFile: string;
    readonly cookieName: string;
    readonly sessionTtlMs: number;
    readonly secureCookies: boolean;

    private stored: StoredAuth | undefined;
    private fingerprint = '';
    private readonly sessions = new Map<string, number>();
    private readonly failures = new Map<string, number[]>();
    private writeQueue: Promise<void> = Promise.resolve();
    private initialized = false;

    constructor(options: AuthServiceOptions) {
        const layout = serverHomeLayout(options.home);
        this.home = options.home;
        this.authFile = layout.authFile;
        this.sessionsFile = layout.authSessionsFile;
        this.cookieName = options.cookieName ?? AUTH_COOKIE_NAME;
        this.sessionTtlMs = options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
        this.secureCookies = options.secureCookies ?? false;
    }

    get configured(): boolean {
        return this.stored !== undefined;
    }

    get username(): string | undefined {
        return this.stored?.username;
    }

    async initialize(): Promise<void> {
        this.sessions.clear();
        this.stored = await loadStoredAuth(this.authFile);
        this.fingerprint = this.stored
            ? createHash('sha256').update(`${this.stored.username}\0${this.stored.passwordHash}`).digest('base64url')
            : '';
        this.initialized = true;
        if (!this.stored) {
            return;
        }
        let changed = false;
        let persisted: PersistedAuthSessions | undefined;
        try {
            const parsed = JSON.parse(await readFile(this.sessionsFile, 'utf8')) as unknown;
            if (isRecord(parsed)
                && parsed.version === SESSION_FILE_VERSION
                && parsed.fingerprint === this.fingerprint
                && isRecord(parsed.sessions)) {
                persisted = parsed as unknown as PersistedAuthSessions;
            } else {
                changed = true;
            }
        } catch (error) {
            if (!isMissingFile(error)) {
                console.error(`[arkcode-server] cannot read authentication sessions: ${errorMessage(error)}`);
            }
            changed = true;
        }
        const now = Date.now();
        for (const [key, expiresAt] of Object.entries(persisted?.sessions ?? {})) {
            if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt) || expiresAt <= now) {
                changed = true;
                continue;
            }
            this.sessions.set(key, expiresAt);
        }
        if (changed) {
            await this.persist();
        }
    }

    isAuthenticated(request: FastifyRequest): boolean {
        return this.sessionExpiresAt(request) !== undefined;
    }

    sessionExpiresAt(request: FastifyRequest): number | undefined {
        const token = request.cookies?.[this.cookieName];
        if (!token) {
            return undefined;
        }
        const key = this.sessionKey(token);
        const expiresAt = this.sessions.get(key);
        if (expiresAt === undefined) {
            return undefined;
        }
        if (expiresAt <= Date.now()) {
            this.sessions.delete(key);
            void this.persist();
            return undefined;
        }
        return expiresAt;
    }

    async login(username: string, password: string, reply: FastifyReply, clientIp = ''): Promise<LoginResult> {
        if (!this.initialized) {
            await this.initialize();
        }
        if (!this.stored) {
            return { ok: false, reason: 'not-configured' };
        }
        const rateLimit = this.rateLimitFor(clientIp);
        if (rateLimit > 0) {
            return { ok: false, reason: 'rate-limited', retryAfterSeconds: rateLimit };
        }
        const usernameMatches = username === this.stored.username;
        const passwordMatches = await verifyPassword(password, this.stored.passwordHash);
        if (!usernameMatches || !passwordMatches) {
            this.recordFailure(clientIp);
            return { ok: false, reason: 'invalid-credentials' };
        }
        this.failures.delete(clientIp);
        this.pruneExpired();
        const token = randomBytes(32).toString('base64url');
        const expiresAt = Date.now() + this.sessionTtlMs;
        this.sessions.set(this.sessionKey(token), expiresAt);
        await this.persist();
        reply.setCookie(this.cookieName, token, {
            path: '/',
            httpOnly: true,
            secure: this.secureCookies,
            sameSite: 'lax',
            maxAge: Math.floor(this.sessionTtlMs / 1000)
        });
        return { ok: true, username: this.stored.username, expiresAt };
    }

    async logout(request: FastifyRequest, reply: FastifyReply): Promise<void> {
        const token = request.cookies?.[this.cookieName];
        if (token) {
            this.sessions.delete(this.sessionKey(token));
            await this.persist();
        }
        reply.clearCookie(this.cookieName, {
            path: '/',
            httpOnly: true,
            secure: this.secureCookies,
            sameSite: 'lax'
        });
    }

    private sessionKey(token: string): string {
        return createHash('sha256').update(token).digest('base64url');
    }

    private pruneExpired(): void {
        const now = Date.now();
        for (const [key, expiresAt] of this.sessions) {
            if (expiresAt <= now) {
                this.sessions.delete(key);
            }
        }
    }

    private rateLimitFor(clientIp: string): number {
        if (!clientIp) {
            return 0;
        }
        const now = Date.now();
        const attempts = (this.failures.get(clientIp) ?? []).filter(at => now - at < LOGIN_WINDOW_MS);
        if (attempts.length === 0) {
            this.failures.delete(clientIp);
            return 0;
        }
        this.failures.set(clientIp, attempts);
        if (attempts.length < LOGIN_ATTEMPT_LIMIT) {
            return 0;
        }
        return Math.max(1, Math.ceil((attempts[0] + LOGIN_WINDOW_MS - now) / 1000));
    }

    private recordFailure(clientIp: string): void {
        if (!clientIp) {
            return;
        }
        const now = Date.now();
        const attempts = (this.failures.get(clientIp) ?? []).filter(at => now - at < LOGIN_WINDOW_MS);
        attempts.push(now);
        this.failures.set(clientIp, attempts);
        if (this.failures.size > 1024) {
            for (const [key, values] of this.failures) {
                if (values.every(at => now - at >= LOGIN_WINDOW_MS)) {
                    this.failures.delete(key);
                }
            }
        }
    }

    private persist(): Promise<void> {
        if (!this.initialized) {
            return Promise.resolve();
        }
        const payload = `${JSON.stringify({
            version: SESSION_FILE_VERSION,
            fingerprint: this.fingerprint,
            sessions: Object.fromEntries(this.sessions)
        } satisfies PersistedAuthSessions)}\n`;
        const target = this.sessionsFile;
        const task = this.writeQueue
            .catch(() => undefined)
            .then(() => writePrivateFile(target, payload, 0o600))
            .catch(error => {
                console.error(`[arkcode-server] cannot persist authentication sessions: ${errorMessage(error)}`);
            });
        this.writeQueue = task;
        return task;
    }
}

export function createAuthHandlers(auth: AuthService): AuthHandlers {
    return {
        async login(request, reply) {
            const body = request.body ?? {};
            const username = typeof body.username === 'string' ? body.username : '';
            const password = typeof body.password === 'string' ? body.password : '';
            if (!username || !password) {
                return reply.code(400).send({ error: 'Username and password are required' });
            }
            const result = await auth.login(username, password, reply, request.ip);
            if (result.ok) {
                return { authenticated: true, username: result.username, expiresAt: result.expiresAt };
            }
            switch (result.reason) {
                case 'not-configured':
                    return reply.code(503).send({ error: 'Server authentication is not configured. Run arkcode-server init.' });
                case 'rate-limited':
                    reply.header('retry-after', String(result.retryAfterSeconds ?? 60));
                    return reply.code(429).send({ error: 'Too many login attempts. Try again later.' });
                default:
                    return reply.code(401).send({ error: 'Invalid username or password' });
            }
        },
        async logout(request, reply) {
            await auth.logout(request, reply);
            return { authenticated: false };
        },
        async session(request, reply) {
            const expiresAt = auth.sessionExpiresAt(request);
            if (expiresAt === undefined) {
                return { authenticated: false };
            }
            return { authenticated: true, username: auth.username, expiresAt };
        }
    };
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
