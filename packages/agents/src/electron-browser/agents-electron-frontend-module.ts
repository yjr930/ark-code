import { ArkAboutTabContribution } from '@arkcode/app-bar/lib/browser/ark-about-tab';
import { AppContribution } from '@arkcode/app-bar/lib/browser/app-bar-contribution';
import { FrontendApplicationContribution } from '@theia/core/lib/browser';
import { WebSocketConnectionProvider } from '@theia/core/lib/browser/messaging/ws-connection-provider';
import { CommandContribution } from '@theia/core/lib/common/command';
import { ContainerModule, interfaces } from '@theia/core/shared/inversify';
import '@xterm/xterm/css/xterm.css';
import { agentServiceConnectionPath, type AgentServiceConnectionService } from '../common/agent-service-api';
import { agentsServicePath, type AgentsClient } from '../common/agents-api';
import '../ui/style/tokens.css';
import '../ui/style/agents.css';
import '../ui/style/conversation-parity.css';
import '../ui/style/settings-parity.css';
import '../ui/style/pages-parity.css';
import '../ui/style/composer-parity.css';
import '../ui/style/terminal.css';
import { AgentServiceConnection, AgentServiceFrontendStatus } from './agent-service-connection';
import { AgentServiceAboutTab } from './agent-service-about-tab';
import { AgentsServiceContribution } from './agents-service-contribution';
import { AgentsStatusBarContribution } from './agents-status-bar-contribution';
import { AgentsAppV2, AgentsService } from './agents-app-v2';
import { AgentsConnection } from './agents-connection';
import { AgentsFileDropContribution } from './agents-file-drop-contribution';
import { AgentsConversationFindContribution } from './agents-conversation-find-contribution';
import { AgentsPasteContribution } from './agents-paste-contribution';
import { AgentsTerminalCopyContribution } from './agents-terminal-copy-contribution';
import { AgentsTextEditingContribution } from './agents-text-editing-contribution';
import { TerminalApp } from './terminal-app';

export default new ContainerModule((bind: interfaces.Bind) => {
    bind(AgentsConnection).toSelf().inSingletonScope();
    bind(AgentsService).toDynamicValue(context => WebSocketConnectionProvider.createProxy<AgentsService>(
        context.container,
        agentsServicePath,
        context.container.get<AgentsClient>(AgentsConnection)
    )).inSingletonScope();
    bind(AgentServiceConnection).toDynamicValue(context => WebSocketConnectionProvider.createProxy<AgentServiceConnectionService>(
        context.container,
        agentServiceConnectionPath
    )).inSingletonScope();
    bind(AgentServiceFrontendStatus).toSelf().inSingletonScope();
    bind(AgentsServiceContribution).toSelf().inSingletonScope();
    bind(CommandContribution).toService(AgentsServiceContribution);
    bind(FrontendApplicationContribution).toService(AgentsServiceContribution);
    bind(AgentsAppV2).toSelf().inSingletonScope();
    bind(AppContribution).toService(AgentsAppV2);
    bind(FrontendApplicationContribution).toService(AgentsAppV2);
    bind(AgentServiceAboutTab).toSelf().inSingletonScope();
    bind(ArkAboutTabContribution).toService(AgentServiceAboutTab);
    bind(AgentsStatusBarContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(AgentsStatusBarContribution);
    bind(AgentsConversationFindContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(AgentsConversationFindContribution);
    bind(AgentsPasteContribution).toSelf().inSingletonScope();
    bind(CommandContribution).toService(AgentsPasteContribution);
    bind(AgentsFileDropContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(AgentsFileDropContribution);
    bind(AgentsTerminalCopyContribution).toSelf().inSingletonScope();
    bind(CommandContribution).toService(AgentsTerminalCopyContribution);
    bind(AgentsTextEditingContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(AgentsTextEditingContribution);
    bind(CommandContribution).toService(AgentsTextEditingContribution);
    bind(TerminalApp).toSelf().inSingletonScope();
    bind(AppContribution).toService(TerminalApp);
});
