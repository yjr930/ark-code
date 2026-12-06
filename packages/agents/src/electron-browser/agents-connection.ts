import { MessageService } from '@theia/core/lib/common/message-service';
import { inject, injectable } from '@theia/core/shared/inversify';
import type { AgentsClient, AgentsFrame } from '../common/agents-api';

export type AgentsFrameListener = (frame: AgentsFrame) => void;

/**
 * Frames that arrive between host connection setup and the first subscription are kept
 * so the interface does not start without session status. The limit bounds memory if the
 * shell is never mounted.
 */
const MAX_PENDING_FRAMES = 256;

/**
 * Frontend receiver of the agents host.
 *
 * The frontend module passes this object to
 * `WebSocketConnectionProvider.createProxy(agentsServicePath, AgentsConnection)`,
 * so the host invokes `onFrame` for every pushed frame. React components subscribe with
 * `listen` and hand the frames to `AgentsClientStore.onFrame`.
 */
@injectable()
export class AgentsConnection implements AgentsClient {
    @inject(MessageService)
    protected readonly messageService: MessageService;

    protected readonly listeners = new Set<AgentsFrameListener>();
    protected pending: AgentsFrame[] = [];

    onFrame(frame: AgentsFrame): void {
        if (frame.type === 'warning') {
            void this.messageService.warn(frame.message);
            return;
        }
        if (this.listeners.size === 0) {
            this.pending.push(frame);
            if (this.pending.length > MAX_PENDING_FRAMES) {
                this.pending.shift();
            }
            return;
        }
        this.deliver(frame);
    }

    /** Subscribe to host frames; the returned function removes the listener. */
    listen(listener: AgentsFrameListener): () => void {
        this.listeners.add(listener);
        const queued = this.pending;
        this.pending = [];
        for (const frame of queued) {
            this.deliver(frame);
        }
        return () => {
            this.listeners.delete(listener);
        };
    }

    protected deliver(frame: AgentsFrame): void {
        for (const listener of [...this.listeners]) {
            try {
                listener(frame);
            } catch {
                // One failing subscriber must not stop delivery to the remaining subscribers.
            }
        }
    }
}
