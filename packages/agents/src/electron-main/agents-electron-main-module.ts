import { ElectronMainApplicationContribution } from '@theia/core/lib/electron-main/electron-main-application';
import { ContainerModule, interfaces } from '@theia/core/shared/inversify';
import { AgentsMigrationContribution } from './agents-migration';

export default new ContainerModule((bind: interfaces.Bind) => {
    bind(AgentsMigrationContribution).toSelf().inSingletonScope();
    bind(ElectronMainApplicationContribution).toService(AgentsMigrationContribution);
});
