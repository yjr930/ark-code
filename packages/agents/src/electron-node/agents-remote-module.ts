import { ContainerModule } from '@theia/core/shared/inversify';
import { RemoteCopyContribution } from '@theia/core/lib/node/remote/remote-copy-contribution';
import { AgentsRemoteCopyContribution } from './agents-remote-copy-contribution';

export default new ContainerModule(bind => {
    bind(AgentsRemoteCopyContribution).toSelf().inSingletonScope();
    bind(RemoteCopyContribution).toService(AgentsRemoteCopyContribution);
});
