import { ContainerModule } from '@theia/core/shared/inversify';
import { BackendApplicationContribution } from '@theia/core/lib/node';
import { ImagePreviewBackendContribution } from './image-preview-endpoint';

export default new ContainerModule(bind => {
    bind(ImagePreviewBackendContribution).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(ImagePreviewBackendContribution);
});
