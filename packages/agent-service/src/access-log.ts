/**
 * Paths that a healthy client polls on a timer with a constant payload, so a successful response
 * carries no information that is missing from the request line. Every one of them still produces a
 * record when it fails, because a failing poll is the signal an operator needs.
 */
const SKIPPED_PATHS = new Set([
    "/api/health",
    "/api/auth/session",
    "/api/events",
    "/api/components/events",
]);

/** The liveness poll of one workspace: the id segment varies, the segment shape does not. */
const SESSION_STATUSES_PATH = /^\/api\/workspaces\/[^/]+\/session-statuses$/;

/** WebSocket upgrades, which answer with a stream rather than with one response. */
const WEBSOCKET_PATH_PREFIX = "/ws/";

/** Requests per key that the fault channel keeps inside one aggregation window. */
const FAULT_WINDOW_MS = 10_000;

/** The request fields the access log keeps; a `FastifyRequest` of any server type satisfies it. */
export interface AccessLogRequest {
    method: string;
    url: string;
}

/** The response fields the access log reads; a `FastifyReply` of any server type satisfies it. */
export interface AccessLogResponse {
    statusCode: number;
    elapsedTime: number;
}

/** One request as the access log writes it: two serializers reduce it to five fields. */
export interface AccessLogPayload {
    req: AccessLogRequest;
    res: AccessLogResponse;
    responseTime: number;
}

/** The aggregated failures of one key, written when the aggregation window of that key closes. */
export interface SuppressedFaultRecord {
    suppressed: number;
    firstAt: string;
    route: string;
    message: string;
}

interface FaultWindow {
    route: string;
    message: string;
    firstAt: number;
    suppressed: number;
}

/** Removes the query string from a request url, so a rule matches on the path alone. */
export function stripQuery(url: string): string {
    const queryIndex = url.indexOf("?");
    return queryIndex === -1 ? url : url.slice(0, queryIndex);
}

/**
 * Reports whether one request may stay out of the access log. The method is part of the rule
 * signature so a later method-dependent rule can be expressed; the routes listed above are all
 * read-only polls, so the current rules do not read it.
 */
export function shouldSkipAccessLog(method: string, url: string, statusCode: number): boolean {
    if (statusCode >= 400) return false;
    const path = stripQuery(url);
    if (path.startsWith(WEBSOCKET_PATH_PREFIX)) return true;
    if (SKIPPED_PATHS.has(path)) return true;
    return SESSION_STATUSES_PATH.test(path);
}

/** Builds the access log object of one request; the serializers keep the url and drop the rest. */
export function accessLogPayload(request: AccessLogRequest, response: AccessLogResponse): AccessLogPayload {
    return { req: request, res: response, responseTime: response.elapsedTime };
}

/** Keeps the method and the url of a request in the record and drops host and socket data. */
export function requestSerializer(request: AccessLogRequest): { method: string; url: string } {
    return { method: request.method, url: request.url };
}

/** Keeps the status code of a response in the record and drops the headers. */
export function responseSerializer(response: { statusCode: number }): { statusCode: number } {
    return { statusCode: response.statusCode };
}

/**
 * Aggregates identical request failures per key, because one stale request that a client replays
 * at a few attempts per second fills the log with the same record and its stack. The first failure
 * of a window is written in full; later failures of that window only increment a counter; the
 * counter becomes one record when the window closes. Keys of closed windows are dropped, so a
 * failure that never repeats leaves no state behind.
 */
export class FaultChannelLimiter {
    private readonly windows = new Map<string, FaultWindow>();

    private readonly sweepTimer: NodeJS.Timeout;

    constructor(
        private readonly emit: (record: SuppressedFaultRecord) => void,
        private readonly windowMs: number = FAULT_WINDOW_MS,
    ) {
        this.sweepTimer = setInterval(() => this.sweep(Date.now()), this.windowMs);
        this.sweepTimer.unref();
    }

    /** Records one failure; a true result means the caller writes the full error record. */
    note(message: string, route: string): boolean {
        const now = Date.now();
        this.sweep(now);
        const key = `${route}\u0000${message}`;
        const open = this.windows.get(key);
        if (open) {
            open.suppressed += 1;
            return false;
        }
        this.windows.set(key, { route, message, firstAt: now, suppressed: 0 });
        return true;
    }

    /** Stops the sweep timer and writes the aggregates still pending, so shutdown keeps the evidence. */
    stop(): void {
        clearInterval(this.sweepTimer);
        for (const window of this.windows.values()) this.close(window);
        this.windows.clear();
    }

    private sweep(now: number): void {
        for (const [key, window] of this.windows) {
            if (now - window.firstAt < this.windowMs) continue;
            this.windows.delete(key);
            this.close(window);
        }
    }

    private close(window: FaultWindow): void {
        if (window.suppressed === 0) return;
        this.emit({
            suppressed: window.suppressed,
            firstAt: new Date(window.firstAt).toISOString(),
            route: window.route,
            message: window.message,
        });
    }
}
