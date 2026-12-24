import { Disposable } from '@theia/core/lib/common/disposable';
import { Emitter, Event } from '@theia/core/lib/common/event';
import { RpcProtocol } from '@theia/core/lib/common/message-rpc/rpc-protocol';
import { injectable } from '@theia/core/shared/inversify';

export interface RemoteRequestActivity {
    pending: number;
    oldestMs: number;
}

interface PendingRequest {
    method: string;
    startedAt: number;
}

type SendRequest = (this: RpcProtocol, method: string, args: any[]) => Promise<any>;

const TICK_INTERVAL_MS = 500;
const pendingRequests = new Map<object, PendingRequest>();
const listeners = new Set<() => void>();
let originalSendRequest: SendRequest | undefined;
let installedWrapper: SendRequest | undefined;
let tickTimer: any;
let tickTarget: any;

function timerTarget(): any {
    return (globalThis as any).window ?? globalThis;
}

function currentActivity(): RemoteRequestActivity {
    if (pendingRequests.size === 0) {
        return { pending: 0, oldestMs: 0 };
    }
    let oldest = Number.POSITIVE_INFINITY;
    for (const request of pendingRequests.values()) {
        if (request.startedAt < oldest) {
            oldest = request.startedAt;
        }
    }
    return { pending: pendingRequests.size, oldestMs: Math.max(0, Date.now() - oldest) };
}

function notifyListeners(): void {
    for (const listener of [...listeners]) {
        listener();
    }
}

function stopTimer(): void {
    if (tickTimer !== undefined) {
        (tickTarget ?? timerTarget()).clearInterval(tickTimer);
        tickTimer = undefined;
        tickTarget = undefined;
    }
}

function syncTimer(): void {
    if (pendingRequests.size > 0 && listeners.size > 0) {
        if (tickTimer === undefined) {
            tickTarget = timerTarget();
            tickTimer = tickTarget.setInterval(() => {
                notifyListeners();
            }, TICK_INTERVAL_MS);
        }
    } else {
        stopTimer();
    }
}

function settle(token: object): void {
    if (!pendingRequests.delete(token)) {
        return;
    }
    notifyListeners();
    syncTimer();
}

function installWrapper(): void {
    const original = RpcProtocol.prototype.sendRequest as SendRequest;
    originalSendRequest = original;
    const wrapper: SendRequest = function (this: RpcProtocol, method: string, args: any[]): Promise<any> {
        const token = {};
        pendingRequests.set(token, { method, startedAt: Date.now() });
        syncTimer();
        notifyListeners();
        let result: Promise<any>;
        try {
            result = original.apply(this, arguments as any);
        } catch (error) {
            settle(token);
            throw error;
        }
        if (result && typeof (result as any).then === 'function') {
            result.then(
                () => settle(token),
                () => settle(token)
            );
        } else {
            settle(token);
        }
        return result;
    };
    installedWrapper = wrapper;
    RpcProtocol.prototype.sendRequest = wrapper;
}

function uninstallWrapper(): void {
    if (installedWrapper && RpcProtocol.prototype.sendRequest === installedWrapper) {
        RpcProtocol.prototype.sendRequest = originalSendRequest as SendRequest;
    }
    installedWrapper = undefined;
    originalSendRequest = undefined;
}

@injectable()
export class RemoteRequestMonitor implements Disposable {
    private readonly changeEmitter = new Emitter<RemoteRequestActivity>();
    readonly onDidChange: Event<RemoteRequestActivity> = this.changeEmitter.event;
    private readonly notify = (): void => {
        if (!this.hasListeners()) {
            return;
        }
        this.changeEmitter.fire(currentActivity());
    };

    constructor() {
        listeners.add(this.notify);
        if (!installedWrapper) {
            installWrapper();
        }
        syncTimer();
    }

    get activity(): RemoteRequestActivity {
        return currentActivity();
    }

    dispose(): void {
        listeners.delete(this.notify);
        if (listeners.size === 0) {
            stopTimer();
            uninstallWrapper();
        }
        this.changeEmitter.dispose();
    }

    private hasListeners(): boolean {
        const callbacks = (this.changeEmitter as any)._callbacks;
        return !!callbacks && !callbacks.isEmpty();
    }
}
