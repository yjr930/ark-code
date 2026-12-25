import { request as httpRequest, type ClientRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest, type RequestOptions } from 'node:https';
import { isLoopbackHost, normalizeServiceUrl } from './http';

/** Path of the service event stream. */
const EVENTS_PATH = '/api/events';

/** First reconnect delay of a dropped stream. */
const RECONNECT_INITIAL_DELAY_MS = 1_000;

/** Upper bound of the reconnect delay. */
const RECONNECT_MAX_DELAY_MS = 30_000;

/** Separator of two SSE frames; CRLF, LF and CR are all allowed by the format. */
const FRAME_SEPARATOR = /\r\n\r\n|\n\n|\r\r/;

/** Line separator inside one SSE frame. */
const LINE_SEPARATOR = /\r\n|\n|\r/;

/** State of the event stream as the caller sees it. */
export type AgentServiceEventsState = 'open' | 'closed';

export interface AgentServiceEventsHandlers {
    /** One complete frame: the `event:` name (default `message`) and its joined `data:` payload. */
    onEvent(name: string, data: string): void;
    /** `open` when a stream answers, `closed` when an opened stream ended. */
    onState(state: AgentServiceEventsState): void;
}

/**
 * SSE client of the Ark Code agent service for the Node side of the IDE.
 *
 * The desktop backend used to read the session status of its workspace on a one-second poll. The
 * service announces a status change over this stream instead, so the IDE reads the status when it
 * changed and keeps a slow fallback poll for the states the stream cannot report.
 *
 * The transport copies `AgentServiceHttp`: the stream carries the same headers as a probe request,
 * and a loopback service uses the self-signed certificate, so validation is disabled only there.
 * Every listener is attached before the request leaves, and `close()` cancels a pending reconnect,
 * so neither a stopped service nor a disposed window leaves an unhandled `error` event behind.
 */
export class AgentServiceEvents {

    protected request: ClientRequest | undefined;
    protected response: IncomingMessage | undefined;
    protected reconnectTimer: NodeJS.Timeout | undefined;
    protected target: URL | undefined;
    protected headers: Record<string, string> = {};
    protected handlers: AgentServiceEventsHandlers | undefined;
    /** Bytes of the current frame that did not yet reach a frame separator. */
    protected buffer = '';
    protected retryDelay = RECONNECT_INITIAL_DELAY_MS;
    protected stopped = true;
    /** True while the current attempt answered with a stream. */
    protected opened = false;

    /** Connects to `GET /api/events` of `baseUrl` and keeps the stream open until `close()`. */
    open(baseUrl: string, headers: Record<string, string>, handlers: AgentServiceEventsHandlers): void {
        this.close();
        this.target = new URL(`${normalizeServiceUrl(baseUrl)}${EVENTS_PATH}`);
        this.headers = headers;
        this.handlers = handlers;
        this.retryDelay = RECONNECT_INITIAL_DELAY_MS;
        this.stopped = false;
        this.connect();
    }

    /** Stops the stream and cancels a pending reconnect. */
    close(): void {
        this.stopped = true;
        this.handlers = undefined;
        this.target = undefined;
        this.headers = {};
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = undefined;
        }
        const response = this.response;
        const request = this.request;
        this.response = undefined;
        this.request = undefined;
        this.buffer = '';
        this.opened = false;
        // Both objects already carry an `error` listener, so destroying them cannot surface as an
        // unhandled event; the response goes first so the request teardown does not read it.
        response?.destroy();
        request?.destroy();
    }

    protected connect(): void {
        const target = this.target;
        const handlers = this.handlers;
        if (this.stopped || !target || !handlers) {
            return;
        }
        const options: RequestOptions = {
            method: 'GET',
            headers: {
                Accept: 'text/event-stream',
                'Cache-Control': 'no-cache',
                ...this.headers
            }
        };
        if (target.protocol === 'https:') {
            options.rejectUnauthorized = !isLoopbackHost(target.hostname);
        }
        // A delayed error or close from a previous attempt must not end its replacement.
        const end = (): void => {
            if (this.request === request) {
                this.handleStreamEnd();
            }
        };
        const onResponse = (response: IncomingMessage): void => {
            response.on('error', end);
            if (this.request !== request) {
                response.destroy();
                return;
            }
            this.response = response;
            response.on('end', end);
            response.on('close', end);
            if (response.statusCode !== 200) {
                // Drain a rejected request before retrying with backoff.
                response.resume();
                return;
            }
            this.buffer = '';
            this.opened = true;
            this.retryDelay = RECONNECT_INITIAL_DELAY_MS;
            response.setEncoding('utf8');
            response.on('data', (chunk: string) => {
                if (this.response === response) {
                    this.consume(chunk);
                }
            });
            this.reportState('open');
        };
        const request = target.protocol === 'http:'
            ? httpRequest(target, options, onResponse)
            : httpsRequest(target, options, onResponse);
        this.request = request;
        request.on('error', end);
        request.end();
    }

    /**
     * Ends the current attempt and schedules the next one.
     *
     * `end` and `close` both fire for one socket, so the attempt is cleared before anything else
     * and a repeated call finds nothing to end.
     */
    protected handleStreamEnd(): void {
        if (this.request === undefined && this.response === undefined) {
            return;
        }
        this.request = undefined;
        this.response = undefined;
        this.buffer = '';
        if (this.stopped) {
            return;
        }
        if (this.opened) {
            this.opened = false;
            this.reportState('closed');
        }
        this.scheduleReconnect();
    }

    protected scheduleReconnect(): void {
        if (this.stopped || this.reconnectTimer) {
            return;
        }
        const delay = this.retryDelay;
        this.retryDelay = Math.min(delay * 2, RECONNECT_MAX_DELAY_MS);
        const timer = setTimeout(() => {
            this.reconnectTimer = undefined;
            this.connect();
        }, delay);
        timer.unref?.();
        this.reconnectTimer = timer;
    }

    protected consume(chunk: string): void {
        this.buffer += chunk;
        for (;;) {
            const separator = FRAME_SEPARATOR.exec(this.buffer);
            if (!separator) {
                return;
            }
            const frame = this.buffer.slice(0, separator.index);
            this.buffer = this.buffer.slice(separator.index + separator[0].length);
            this.dispatch(frame);
        }
    }

    protected dispatch(frame: string): void {
        const handlers = this.handlers;
        if (!handlers) {
            return;
        }
        let name = 'message';
        const data: string[] = [];
        for (const line of frame.split(LINE_SEPARATOR)) {
            // A line that starts with a colon is a comment; the fifteen-second heartbeat uses it.
            if (!line || line.startsWith(':')) {
                continue;
            }
            const colon = line.indexOf(':');
            const field = colon === -1 ? line : line.slice(0, colon);
            let value = colon === -1 ? '' : line.slice(colon + 1);
            if (value.startsWith(' ')) {
                value = value.slice(1);
            }
            if (field === 'event') {
                name = value;
            } else if (field === 'data') {
                data.push(value);
            }
        }
        if (data.length === 0) {
            return;
        }
        try {
            handlers.onEvent(name, data.join('\n'));
        } catch (error) {
            console.warn(`[agent-service] event handler failed for ${name}: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    protected reportState(state: AgentServiceEventsState): void {
        const handlers = this.handlers;
        if (!handlers) {
            return;
        }
        try {
            handlers.onState(state);
        } catch (error) {
            console.warn(`[agent-service] event state handler failed: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
}
