import { ConnectionHandler, RpcConnectionHandler } from '@theia/core';
import { BackendApplicationContribution } from '@theia/core/lib/node';
import { ContainerModule, interfaces } from '@theia/core/shared/inversify';
import { agentsServicePath, type AgentsClient } from '../common/agents-api';
import { AgentsBackendService } from './agents-backend-service';
import { AgentsHostBridge } from './agents-host-bridge';

export default new ContainerModule((bind: interfaces.Bind) => {
    bind(AgentsHostBridge).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(AgentsHostBridge);

    bind(AgentsBackendService).toSelf().inSingletonScope();
    bind(ConnectionHandler).toDynamicValue(context => new RpcConnectionHandler<AgentsClient>(
        agentsServicePath,
        client => {
            const bridge = context.container.get(AgentsHostBridge);
            const service = context.container.get(AgentsBackendService);
            bridge.addClient(client);
            client.onDidCloseConnection(() => bridge.removeClient(client));
            return service;
        }
    )).inSingletonScope();
});
