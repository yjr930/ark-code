import { ConnectionHandler, RpcConnectionHandler } from '@theia/core';
import { BackendApplicationContribution } from '@theia/core/lib/node';
import { ContainerModule, interfaces } from '@theia/core/shared/inversify';
import { agentsServicePath, type AgentsClient } from '../common/agents-api';
import { agentServiceConnectionPath } from '../common/agent-service-api';
import { AgentsBackendService } from './agents-backend-service';
import { AgentServiceConnection } from './agent-service/connection';
import { AgentServiceConnectionServiceImpl } from './agent-service/connection-service';

export default new ContainerModule((bind: interfaces.Bind) => {
    bind(AgentServiceConnection).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(AgentServiceConnection);

    bind(AgentServiceConnectionServiceImpl).toSelf().inSingletonScope();
    bind(ConnectionHandler).toDynamicValue(context => new RpcConnectionHandler<Record<string, never>>(
        agentServiceConnectionPath,
        () => context.container.get(AgentServiceConnectionServiceImpl)
    )).inSingletonScope();

    bind(ConnectionHandler).toDynamicValue(context => new RpcConnectionHandler<AgentsClient>(
        agentsServicePath,
        client => {
            const service = new AgentsBackendService(context.container.get(AgentServiceConnection), client);
            client.onDidCloseConnection(() => service.dispose());
            return service;
        }
    )).inSingletonScope();
});
