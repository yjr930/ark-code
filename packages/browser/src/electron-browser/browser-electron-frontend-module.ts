import { ContainerModule, interfaces } from '@theia/core/shared/inversify';
import { ElectronIpcConnectionProvider } from '@theia/core/lib/electron-browser/messaging/electron-ipc-connection-source';
import { AppContribution } from '@arkcode/app-bar/lib/browser/app-bar-contribution';
import { BrowserClient, browserServicePath, BrowserService } from '../common/browser-protocol';
import { BrowserApp } from './browser-app';
import { BrowserFrontendState } from './browser-frontend-state';
import '../../src/style/browser.css';

export default new ContainerModule((bind: interfaces.Bind) => {
    bind(BrowserFrontendState).toSelf().inSingletonScope();
    bind(BrowserService).toDynamicValue(context => ElectronIpcConnectionProvider.createProxy<BrowserService>(
        context.container,
        browserServicePath,
        context.container.get<BrowserClient>(BrowserFrontendState)
    )).inSingletonScope();
    bind(BrowserApp).toSelf().inSingletonScope();
    bind(AppContribution).toService(BrowserApp);
});
