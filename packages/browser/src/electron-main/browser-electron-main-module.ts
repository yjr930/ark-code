import { ContainerModule, interfaces } from '@theia/core/shared/inversify';
import { RpcConnectionHandler } from '@theia/core/lib/common/messaging';
import { ElectronConnectionHandler } from '@theia/core/lib/electron-main/messaging/electron-connection-handler';
import { ElectronMainApplicationContribution } from '@theia/core/lib/electron-main/electron-main-application';
import { BrowserClient, browserServicePath, BrowserService } from '../common/browser-protocol';
import { BrowserViewManager } from './browser-view-manager';

export default new ContainerModule((bind: interfaces.Bind) => {
    bind(BrowserViewManager).toSelf().inSingletonScope();
    bind(BrowserService).toService(BrowserViewManager);
    bind(ElectronMainApplicationContribution).toService(BrowserViewManager);
    bind(ElectronConnectionHandler).toDynamicValue(context => new RpcConnectionHandler<BrowserClient>(
        browserServicePath,
        client => {
            const manager = context.container.get(BrowserViewManager);
            manager.setClient(client);
            client.onDidCloseConnection(() => manager.setClient(undefined));
            return manager;
        }
    )).inSingletonScope();
});
