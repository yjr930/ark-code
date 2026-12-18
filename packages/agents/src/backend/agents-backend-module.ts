import { ConnectionHandler, RpcConnectionHandler } from '@theia/core';
import { BackendApplicationContribution } from '@theia/core/lib/node';
import { ContainerModule, interfaces } from '@theia/core/shared/inversify';
import { agentsServicePath, type AgentsClient } from '../common/agents-api';
import { agentServiceConnectionPath } from '../common/agent-service-api';
import { AgentsBackendService } from './agents-backend-service';
import { AgentServiceConnection } from './agent-service/connection';
import { AgentServiceConnectionServiceImpl } from './agent-service/connection-service';
import { LocalTerminalHost } from './terminal/terminal-service';
import { IdeTerminalSettings } from './terminal/terminal-settings';

export default new ContainerModule((bind: interfaces.Bind) => {
    bind(AgentServiceConnection).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(AgentServiceConnection);

    bind(LocalTerminalHost).toSelf().inSingletonScope();
    bind(IdeTerminalSettings).toDynamicValue(context =>
        new IdeTerminalSettings(context.container.get(AgentServiceConnection).home)
    ).inSingletonScope();
    bind(BackendApplicationContribution).toDynamicValue(context => {
        const host = context.container.get(LocalTerminalHost);
        return { onStop: () => host.dispose() };
    }).inSingletonScope();

    bind(AgentServiceConnectionServiceImpl).toSelf().inSingletonScope();
    bind(ConnectionHandler).toDynamicValue(context => new RpcConnectionHandler<Record<string, never>>(
        agentServiceConnectionPath,
        () => context.container.get(AgentServiceConnectionServiceImpl)
    )).inSingletonScope();

    bind(ConnectionHandler).toDynamicValue(context => new RpcConnectionHandler<AgentsClient>(
        agentsServicePath,
        client => {
            const service = new AgentsBackendService(
                context.container.get(AgentServiceConnection),
                client,
                context.container.get(LocalTerminalHost),
                context.container.get(IdeTerminalSettings)
            );
            client.onDidCloseConnection(() => service.dispose());
            return service;
        }
    )).inSingletonScope();
});
