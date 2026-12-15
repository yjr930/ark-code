import { CommandContribution } from '@theia/core/lib/common';
import { OpenHandler, WidgetFactory } from '@theia/core/lib/browser';
import { ContainerModule, interfaces } from '@theia/core/shared/inversify';
import { AppContribution } from '@arkcode/app-bar/lib/browser/app-bar-contribution';
import { QuickFileSelectService } from '@theia/file-search/lib/browser/quick-file-select-service';
import { EditorApp } from './editor-app';
import { EditorQuickFileSelectService } from './editor-quick-file-select-service';
import { ImagePreviewCommandContribution } from './image-preview-command-contribution';
import { ImagePreviewOpenHandler } from './image-preview-open-handler';
import { ImagePreviewWidgetFactory } from './image-preview-widget-factory';
import '../../src/browser/style/image-preview.css';

export default new ContainerModule((
    bind: interfaces.Bind,
    _unbind: interfaces.Unbind,
    _isBound: interfaces.IsBound,
    rebind: interfaces.Rebind
) => {
    bind(EditorApp).toSelf().inSingletonScope();
    bind(AppContribution).toService(EditorApp);

    rebind(QuickFileSelectService).to(EditorQuickFileSelectService).inSingletonScope();

    bind(ImagePreviewWidgetFactory).toSelf().inSingletonScope();
    bind(WidgetFactory).toService(ImagePreviewWidgetFactory);

    bind(ImagePreviewOpenHandler).toSelf().inSingletonScope();
    bind(OpenHandler).toService(ImagePreviewOpenHandler);

    bind(ImagePreviewCommandContribution).toSelf().inSingletonScope();
    bind(CommandContribution).toService(ImagePreviewCommandContribution);
});
