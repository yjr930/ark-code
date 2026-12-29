import { PreloadContribution } from '@theia/core/lib/browser/preload/preloader';
import { ContainerModule } from '@theia/core/shared/inversify';
import { SshRecoveryPreloadContribution } from './ssh-recovery-preload';

export default new ContainerModule(bind => {
    bind(SshRecoveryPreloadContribution).toSelf().inSingletonScope();
    bind(PreloadContribution).toService(SshRecoveryPreloadContribution);
});
