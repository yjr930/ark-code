import type { ArkAboutTabContribution } from '@arkcode/app-bar/lib/browser/ark-about-tab';
import { ThemeService } from '@theia/core/lib/browser/theming';
import { inject, injectable } from '@theia/core/shared/inversify';
import * as React from '@theia/core/shared/react';
import { AgentServiceMaintenancePanel } from '../ui/about/agent-service-maintenance';
import { AgentsClientStore } from '../ui/client/agents-client';
import { AgentsService } from './agents-app-v2';
import { AgentsConnection } from './agents-connection';

/**
 * Tab of the `About Ark Code` dialog that shows the release of the agent service and the Web UI
 * included in it, with the update, rollback and confirmed restart controls. The dialog mounts this
 * tab lazily, so the store and its frame subscription live only while the tab is mounted.
 */
@injectable()
export class AgentServiceAboutTab implements ArkAboutTabContribution {
    readonly id = 'agent-service';
    readonly label = 'Agent Service';
    readonly order = 10;

    @inject(AgentsService)
    protected readonly service: AgentsService;

    @inject(AgentsConnection)
    protected readonly connection: AgentsConnection;

    @inject(ThemeService)
    protected readonly themeService: ThemeService;

    render(): React.ReactNode {
        return <AgentServiceAboutTabPanel
            service={this.service}
            connection={this.connection}
            theme={this.themeService.getCurrentTheme().type === 'dark' ? 'dark' : 'light'}
        />;
    }
}

function AgentServiceAboutTabPanel(props: {
    service: AgentsService;
    connection: AgentsConnection;
    theme: 'light' | 'dark';
}): React.ReactElement {
    const session = React.useMemo(() => {
        const store = new AgentsClientStore(props.service);
        const stop = props.connection.listen(frame => store.onFrame(frame));
        return { store, stop };
    }, [props.service, props.connection]);
    React.useEffect(() => () => {
        session.stop();
        session.store.dispose();
    }, [session]);
    return <div className="arkcode-about-agent-service" data-arkcode-agents-theme={props.theme}>
        <AgentServiceMaintenancePanel client={session.store} />
    </div>;
}
