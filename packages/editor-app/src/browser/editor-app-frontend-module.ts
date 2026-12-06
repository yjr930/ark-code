import { ContainerModule } from '@theia/core/shared/inversify';
import { AppContribution } from '@arkcode/app-bar/lib/browser/app-bar-contribution';
import { EditorApp } from './editor-app';

export default new ContainerModule(bind => {
    bind(EditorApp).toSelf().inSingletonScope();
    bind(AppContribution).toService(EditorApp);
});
