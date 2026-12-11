import { request as httpRequest, type IncomingHttpHeaders, type IncomingMessage } from 'node:http';
import { request as httpsRequest, type RequestOptions } from 'node:https';
import WebSocket, { type ClientOptions } from 'ws';

/** Session cookie name of the Ark Code agent service. */
export const SERVICE_COOKIE_NAME = 'arkcode_session';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_BODY_BYTES = 16 * 1024 * 1024;

/** Failure reported by the agent service or by its transport. */
export class AgentServiceHttpError extends Error {
    /** HTTP status, or `0` when the request never reached the service. */
    readonly statusCode: number;
    /** Node error code such as `ECONNREFUSED`, when the transport failed. */
    readonly code?: string;

    constructor(message: string, statusCode: number, code?: string) {
        super(message);
        this.name = 'AgentServiceHttpError';
        this.statusCode = statusCode;
        this.code = code;
    }
}

/** True when a request failed before the service answered. */
export function isNetworkFailure(error: unknown): error is AgentServiceHttpError {
    return error instanceof AgentServiceHttpError && error.statusCode === 0;
}

/** True when the service is not listening at the configured URL. */
export function isConnectionRefused(error: unknown): boolean {
    return isNetworkFailure(error) && (error.code === 'ECONNREFUSED' || error.code === 'ECONNRESET' || error.code === 'EHOSTUNREACH');
}

export function isLoopbackHost(hostname: string): boolean {
    const normalized = hostname.replace(/^\[|\]$/g, '').toLowerCase();
    return LOOPBACK_HOSTS.has(normalized);
}

/** Adds the protocol when missing and removes a trailing slash from the base path. */
export function normalizeServiceUrl(value: string): string {
    const trimmed = value.trim();
    if (!trimmed) {
        throw new Error('The Ark Code agent service URL is required.');
    }
    const withProtocol = /^[a-z][a-z\d+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    let parsed: URL;
    try {
        parsed = new URL(withProtocol);
    } catch {
        throw new Error(`Invalid Ark Code agent service URL: ${value}`);
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        throw new Error('The Ark Code agent service URL must use http or https.');
    }
    const path = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.protocol}//${parsed.host}${path}`;
}

export interface AgentServiceRequestOptions {
    timeoutMs?: number;
    headers?: Record<string, string>;
}

export interface AgentServiceRawResponse {
    statusCode: number;
    headers: IncomingHttpHeaders;
    text: string;
}

/**
 * HTTPS client of one agent service URL with an in-memory session cookie.
 *
 * Loopback URLs use the self-signed service certificate, so certificate validation is
 * disabled there. Non-loopback URLs keep the normal Node validation.
 */
export class AgentServiceHttp {

    readonly baseUrl: string;
    readonly trustSelfSigned: boolean;
    protected cookieHeader: string | undefined;

    constructor(baseUrl: string, cookie?: string) {
        this.baseUrl = normalizeServiceUrl(baseUrl);
        const hostname = new URL(this.baseUrl).hostname;
        this.trustSelfSigned = isLoopbackHost(hostname);
        this.cookieHeader = cookie?.trim() || undefined;
    }

    /** Raw `name=value` cookie sent with each request; `undefined` when signed out. */
    get cookie(): string | undefined {
        return this.cookieHeader;
    }

    setCookie(cookie: string | undefined): void {
        this.cookieHeader = cookie?.trim() || undefined;
    }

    clearCookie(): void {
        this.cookieHeader = undefined;
    }

    async request<T>(method: string, path: string, body?: unknown, options: AgentServiceRequestOptions = {}): Promise<T> {
        const response = await this.requestRaw(method, path, body, options);
        if (response.statusCode === 401) {
            throw new AgentServiceHttpError(errorMessage(response.text) || 'Authentication is required by the Ark Code agent service.', 401);
        }
        if (response.statusCode < 200 || response.statusCode >= 300) {
            throw new AgentServiceHttpError(
                errorMessage(response.text) || `The Ark Code agent service returned status ${response.statusCode}.`,
                response.statusCode
            );
        }
        if (!response.text) {
            return undefined as T;
        }
        try {
            return JSON.parse(response.text) as T;
        } catch {
            throw new AgentServiceHttpError(`The Ark Code agent service returned invalid JSON for ${method} ${path}.`, response.statusCode);
        }
    }

    async requestRaw(method: string, path: string, body?: unknown, options: AgentServiceRequestOptions = {}): Promise<AgentServiceRawResponse> {
        const target = new URL(`${this.baseUrl}${path.startsWith('/') ? path : `/${path}`}`);
        const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), 'utf8');
        const headers: Record<string, string> = {
            Accept: 'application/json',
            ...options.headers
        };
        if (payload) {
            headers['Content-Type'] = 'application/json';
            headers['Content-Length'] = String(payload.byteLength);
        }
        if (this.cookieHeader) {
            headers.Cookie = this.cookieHeader;
        }
        const requestOptions: RequestOptions = {
            method,
            headers,
            timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS
        };
        if (target.protocol === 'https:') {
            requestOptions.rejectUnauthorized = !this.trustSelfSigned;
        }
        return new Promise<AgentServiceRawResponse>((resolve, reject) => {
            const onResponse = (response: IncomingMessage): void => {
                const chunks: Buffer[] = [];
                let size = 0;
                response.on('data', (chunk: Buffer) => {
                    size += chunk.length;
                    if (size > MAX_BODY_BYTES) {
                        request.destroy(new AgentServiceHttpError(`The Ark Code agent service response for ${method} ${path} is too large.`, 0));
                        return;
                    }
                    chunks.push(chunk);
                });
                response.on('error', error => reject(toHttpError(error, method, path)));
                response.on('end', () => {
                    this.captureCookie(response.headers['set-cookie']);
                    resolve({
                        statusCode: response.statusCode ?? 0,
                        headers: response.headers,
                        text: Buffer.concat(chunks).toString('utf8')
                    });
                });
            };
            const request = target.protocol === 'http:'
                ? httpRequest(target, requestOptions, onResponse)
                : httpsRequest(target, requestOptions, onResponse);
            request.on('timeout', () => {
                request.destroy(new AgentServiceHttpError(`The Ark Code agent service did not answer ${method} ${path} within the request timeout.`, 0, 'ETIMEDOUT'));
            });
            request.on('error', error => reject(toHttpError(error, method, path)));
            if (payload) {
                request.write(payload);
            }
            request.end();
        });
    }

    /** WebSocket URL of a service path, keeping the optional base path of the HTTP URL. */
    websocketUrl(path: string): string {
        return `${this.baseUrl.replace(/^http/, 'ws')}${path.startsWith('/') ? path : `/${path}`}`;
    }

    /** Opens an authenticated WebSocket; the handshake carries the session cookie. */
    createWebSocket(path: string, timeoutMs = DEFAULT_TIMEOUT_MS): WebSocket {
        const options: ClientOptions = {
            headers: this.cookieHeader ? { Cookie: this.cookieHeader } : {},
            handshakeTimeout: timeoutMs
        };
        if (this.trustSelfSigned) {
            options.rejectUnauthorized = false;
        }
        return new WebSocket(this.websocketUrl(path), options);
    }

    protected captureCookie(setCookie: string[] | undefined): void {
        if (!setCookie) {
            return;
        }
        for (const header of setCookie) {
            const pair = header.split(';')[0]?.trim();
            if (!pair) {
                continue;
            }
            const separator = pair.indexOf('=');
            if (separator <= 0) {
                continue;
            }
            const name = pair.slice(0, separator).trim();
            if (name !== SERVICE_COOKIE_NAME) {
                continue;
            }
            const value = pair.slice(separator + 1).trim();
            this.cookieHeader = value ? `${SERVICE_COOKIE_NAME}=${value}` : undefined;
        }
    }
}

function toHttpError(error: unknown, method: string, path: string): AgentServiceHttpError {
    if (error instanceof AgentServiceHttpError) {
        return error;
    }
    const code = typeof error === 'object' && error !== null && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
        ? (error as { code: string }).code
        : undefined;
    const message = error instanceof Error ? error.message : String(error);
    return new AgentServiceHttpError(`Cannot reach the Ark Code agent service at ${method} ${path}: ${message}`, 0, code);
}

function errorMessage(text: string): string | undefined {
    if (!text) {
        return undefined;
    }
    try {
        const parsed = JSON.parse(text) as unknown;
        if (parsed && typeof parsed === 'object' && 'error' in parsed && typeof (parsed as { error?: unknown }).error === 'string') {
            return (parsed as { error: string }).error;
        }
    } catch {
        // The body is not JSON; the caller falls back to the status text.
    }
    return text.length > 500 ? `${text.slice(0, 500)}…` : text;
}
