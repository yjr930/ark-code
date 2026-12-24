import { WebsocketEndpoint } from '@theia/core/lib/node/messaging/websocket-endpoint';
import { injectable } from '@theia/core/shared/inversify';

/**
 * Shortens client detection of a dead SSH tunnel or backend from about 90 seconds to about 30 seconds.
 * The same class runs in the local backend and the remote backend.
 */
@injectable()
export class ArkWebsocketEndpoint extends WebsocketEndpoint {
    constructor() {
        super();
        // Socket.IO uses this value as pingInterval (10 s) and twice this value as pingTimeout (20 s).
        this.checkAliveTimeout = 10_000;
    }
}
