import { AppContribution } from '@arkcode/app-bar/lib/browser/app-bar-contribution';
import { StorageService } from '@theia/core/lib/browser/storage-service';
import { ThemeService } from '@theia/core/lib/browser/theming';
import { inject, injectable } from '@theia/core/shared/inversify';
import * as React from '@theia/core/shared/react';
import { WorkspaceService } from '@theia/workspace/lib/browser';
import type { AgentsFrame } from '../common/agents-api';
import { TerminalPage } from '../ui/terminal/terminal-page';
import { AgentsConnection } from './agents-connection';
import { agentsStorageAdapter, AgentsService } from './agents-platform';

/**
 * Desktop entry of the Terminal app.
 *
 * The app bar owns the entry; `TerminalPage` renders the sidebar with the terminal tabs and
 * the xterm panes. Terminals run in the agents host, so the same host serves both this page
 * and the Web gateway.
 */
@injectable()
export class TerminalApp implements AppContribution {
    readonly id = 'terminal';
    readonly label = 'Terminal';
    readonly iconClass = 'codicon codicon-terminal';
    readonly area = 'full';
    readonly order = 30;

    @inject(AgentsService)
    protected readonly service: AgentsService;

    @inject(AgentsConnection)
    protected readonly connection: AgentsConnection;

    @inject(ThemeService)
    protected readonly themeService: ThemeService;

    @inject(StorageService)
    protected readonly storageService: StorageService;

    @inject(WorkspaceService)
    protected readonly workspaceService: WorkspaceService;

    render(): React.ReactNode {
        return <TerminalShell
            service={this.service}
            connection={this.connection}
            themeService={this.themeService}
            storageService={this.storageService}
            workspaceService={this.workspaceService}
        />;
    }
}

interface TerminalShellProps {
    service: AgentsService;
    connection: AgentsConnection;
    themeService: ThemeService;
    storageService: StorageService;
    workspaceService: WorkspaceService;
}

function currentTheme(themeService: ThemeService): 'light' | 'dark' {
    return themeService.getCurrentTheme().type === 'dark' ? 'dark' : 'light';
}

function TerminalShell(props: TerminalShellProps): React.ReactElement {
    const [theme, setTheme] = React.useState<'light' | 'dark'>(() => currentTheme(props.themeService));
    const storage = React.useMemo(() => agentsStorageAdapter(props.storageService), [props.storageService]);
    const subscribeFrame = React.useCallback(
        (listener: (frame: AgentsFrame) => void) => props.connection.listen(listener),
        [props.connection]
    );

    React.useEffect(() => {
        const disposable = props.themeService.onDidColorThemeChange(() => setTheme(currentTheme(props.themeService)));
        return () => disposable.dispose();
    }, [props.themeService]);

    // Terminals belong to the host workspace; follow the folder opened in Theia.
    React.useEffect(() => {
        let lastPath = '';
        const sync = (): void => {
            const path = props.workspaceService.workspace?.resource.path.fsPath();
            if (!path || path === lastPath) {
                return;
            }
            lastPath = path;
            void props.service.selectWorkspace(path).catch(() => {
                lastPath = '';
            });
        };
        sync();
        const disposable = props.workspaceService.onWorkspaceChanged(() => sync());
        return () => disposable.dispose();
    }, [props.service, props.workspaceService]);

    return <TerminalPage
        service={props.service}
        subscribeFrame={subscribeFrame}
        theme={theme}
        storage={storage}
    />;
}
