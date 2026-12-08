import { AppContribution } from '@arkcode/app-bar/lib/browser/app-bar-contribution';
import { WebSocketConnectionProvider } from '@theia/core/lib/browser/messaging/ws-connection-provider';
import { CommandContribution } from '@theia/core/lib/common/command';
import { ContainerModule, interfaces } from '@theia/core/shared/inversify';
import '@xterm/xterm/css/xterm.css';
import { agentsServicePath, type AgentsClient } from '../common/agents-api';
import '../ui/style/agents.css';
import '../ui/style/terminal.css';
import { AgentsAppV2, AgentsService } from './agents-app-v2';
import { AgentsConnection } from './agents-connection';
import { AgentsPasteContribution } from './agents-paste-contribution';
import { AgentsTerminalCopyContribution } from './agents-terminal-copy-contribution';
import { TerminalApp } from './terminal-app';

export default new ContainerModule((bind: interfaces.Bind) => {
    bind(AgentsConnection).toSelf().inSingletonScope();
    bind(AgentsService).toDynamicValue(context => WebSocketConnectionProvider.createProxy<AgentsService>(
        context.container,
        agentsServicePath,
        context.container.get<AgentsClient>(AgentsConnection)
    )).inSingletonScope();
    bind(AgentsAppV2).toSelf().inSingletonScope();
    bind(AppContribution).toService(AgentsAppV2);
    bind(AgentsPasteContribution).toSelf().inSingletonScope();
    bind(CommandContribution).toService(AgentsPasteContribution);
    bind(AgentsTerminalCopyContribution).toSelf().inSingletonScope();
    bind(CommandContribution).toService(AgentsTerminalCopyContribution);
    bind(TerminalApp).toSelf().inSingletonScope();
    bind(AppContribution).toService(TerminalApp);
});
