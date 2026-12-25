import { isDeepStrictEqual } from 'node:util';
import { AgentServiceEvents, type AgentServiceEventsHandlers, type AgentServiceEventsState } from './events';
import type { AgentServiceHttp } from './http';

// The singleton connection replaces its HTTP client on login, even for the same URL.
// Within one client, compare header snapshots directly: its cookie can also change in place.
const streams = new WeakMap<AgentServiceHttp, Set<SharedStatusEvents>>();

class SharedStatusEvents implements AgentServiceEventsHandlers {
    readonly upstream = new AgentServiceEvents();
    readonly listeners = new Set<AgentServiceEventsHandlers>();
    state?: AgentServiceEventsState;

    constructor(readonly baseUrl: string, readonly headers: Record<string, string>) {}

    onEvent(name: string, data: string): void {
        this.broadcast(listener => listener.onEvent(name, data));
    }

    onState(state: AgentServiceEventsState): void {
        this.state = state;
        this.broadcast(listener => listener.onState(state));
    }

    private broadcast(send: (listener: AgentServiceEventsHandlers) => void): void {
        // A callback can dispose another facade during delivery.
        for (const listener of [...this.listeners]) {
            if (this.listeners.has(listener)) {
                notify(listener, send);
            }
        }
    }
}

function notify(listener: AgentServiceEventsHandlers, send: (listener: AgentServiceEventsHandlers) => void): void {
    try {
        send(listener);
    } catch {
        console.warn('[agent-service] status event listener failed.');
    }
}

/** Subscribe one facade to the service-wide stream. Workspace filtering stays in the facade. */
export function subscribeStatusEvents(
    http: AgentServiceHttp, headers: Record<string, string>, listener: AgentServiceEventsHandlers
): () => void {
    const group = streams.get(http) ?? new Set<SharedStatusEvents>();
    const current = [...group].find(stream => stream.baseUrl === http.baseUrl && isDeepStrictEqual(stream.headers, headers));
    const stream = current ?? new SharedStatusEvents(http.baseUrl, { ...headers });
    stream.listeners.add(listener);
    const unsubscribe = (): void => {
        if (stream.listeners.delete(listener) && !stream.listeners.size) {
            group.delete(stream);
            if (!group.size) {
                streams.delete(http);
            }
            stream.upstream.close();
        }
    };
    if (!current) {
        group.add(stream);
        streams.set(http, group);
        try {
            stream.upstream.open(stream.baseUrl, stream.headers, stream);
        } catch (error) {
            unsubscribe();
            throw error;
        }
    } else {
        // A facade joining during backoff needs the next open to trigger a resync too.
        const state = current.state;
        if (state) {
            notify(listener, target => target.onState(state));
        }
    }
    return unsubscribe;
}
