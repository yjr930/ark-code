import type { RuntimePort } from './ws.js';

/**
 * Placeholder runtime used by the standalone gateway until the host bridge is
 * attached. It keeps health, authentication and static assets usable while
 * reporting every command as unavailable.
 */

export class RuntimeUnavailableError extends Error {

    readonly code = 'runtime_unavailable';

    constructor(message = 'The agent runtime is not attached to this gateway') {
        super(message);
        this.name = 'RuntimeUnavailableError';
    }
}

export function createUnavailableRuntimePort(reason = 'The agent runtime is not attached to this gateway'): RuntimePort {
    return {
        async call(method: string): Promise<unknown> {
            throw new RuntimeUnavailableError(`${reason}; command "${method}" was not executed`);
        },
        subscribe(): () => void {
            return () => undefined;
        }
    };
}
