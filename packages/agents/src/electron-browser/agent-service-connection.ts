import { Emitter, Event } from '@theia/core/lib/common/event';
import { injectable } from '@theia/core/shared/inversify';
import type { AgentServiceConnectionService, AgentServiceStatus } from '../common/agent-service-api';

/**
 * Injection token of the RPC proxy of the machine-level agent service connection.
 *
 * The frontend module binds this token to `WebSocketConnectionProvider.createProxy` for
 * `agentServiceConnectionPath`, so the commands and the Agent page talk to the IDE backend
 * instead of a local implementation. The type alias of the same name keeps
 * `@inject(AgentServiceConnection) connection: AgentServiceConnection` readable.
 */
export const AgentServiceConnection = Symbol('AgentServiceConnection');

export type AgentServiceConnection = AgentServiceConnectionService;

/** Status of the frontend before the first probe of the backend. */
export const INITIAL_AGENT_SERVICE_STATUS: AgentServiceStatus = { phase: 'unknown', url: '', updatedAt: 0 };

/**
 * Frontend copy of the connection state of the machine-level agent service.
 *
 * The status bar contribution probes the backend every two seconds and writes the result here.
 * The Agent page subscribes to `onDidChange` and switches between the offline panel and the
 * three-column layout. The store of the page stays alive across those switches because the
 * connection state does not touch it.
 */
@injectable()
export class AgentServiceFrontendStatus {
    protected status: AgentServiceStatus = INITIAL_AGENT_SERVICE_STATUS;

    protected readonly changeEmitter = new Emitter<AgentServiceStatus>();

    readonly onDidChange: Event<AgentServiceStatus> = this.changeEmitter.event;

    get current(): AgentServiceStatus {
        return this.status;
    }

    /**
     * Stores the newest backend status and notifies subscribers when a rendered field changed.
     * The notification is limited to phase, URL, version, workspace and error; changes of
     * `updatedAt`, `username`, `home` or `logPath` only update the stored value.
     */
    setStatus(status: AgentServiceStatus): void {
        const previous = this.status;
        this.status = status;
        if (sameRenderedStatus(previous, status)) {
            return;
        }
        this.changeEmitter.fire(status);
    }
}

function sameRenderedStatus(left: AgentServiceStatus, right: AgentServiceStatus): boolean {
    return left.phase === right.phase
        && left.url === right.url
        && left.version === right.version
        && left.workspace?.id === right.workspace?.id
        && left.workspace?.path === right.workspace?.path
        && left.error === right.error;
}
