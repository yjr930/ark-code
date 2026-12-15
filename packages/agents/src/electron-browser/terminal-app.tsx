import { AppContribution } from '@arkcode/app-bar/lib/browser/app-bar-contribution';
import { open, OpenerService } from '@theia/core/lib/browser';
import { ClipboardService } from '@theia/core/lib/browser/clipboard-service';
import { StorageService } from '@theia/core/lib/browser/storage-service';
import { ThemeService } from '@theia/core/lib/browser/theming';
import { inject, injectable } from '@theia/core/shared/inversify';
import * as React from '@theia/core/shared/react';
import { WorkspaceService } from '@theia/workspace/lib/browser';
import type { AgentsFrame } from '../common/agents-api';
import { TerminalPage } from '../ui/terminal/terminal-page';
import { AgentServiceFrontendStatus } from './agent-service-connection';
import { AgentsConnection } from './agents-connection';
import { agentsStorageAdapter, AgentsService, selectRendererWorkspace, toFileUri } from './agents-platform';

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

    @inject(AgentServiceFrontendStatus)
    protected readonly serviceStatus: AgentServiceFrontendStatus;

    @inject(ThemeService)
    protected readonly themeService: ThemeService;

    @inject(StorageService)
    protected readonly storageService: StorageService;

    @inject(WorkspaceService)
    protected readonly workspaceService: WorkspaceService;

    @inject(ClipboardService)
    protected readonly clipboardService: ClipboardService;

    @inject(OpenerService)
    protected readonly openerService: OpenerService;

    render(): React.ReactNode {
        return <TerminalShell
            service={this.service}
            connection={this.connection}
            serviceStatus={this.serviceStatus}
            themeService={this.themeService}
            storageService={this.storageService}
            workspaceService={this.workspaceService}
            clipboardService={this.clipboardService}
            openerService={this.openerService}
        />;
    }
}

interface TerminalShellProps {
    service: AgentsService;
    connection: AgentsConnection;
    serviceStatus: AgentServiceFrontendStatus;
    themeService: ThemeService;
    storageService: StorageService;
    workspaceService: WorkspaceService;
    clipboardService: ClipboardService;
    openerService: OpenerService;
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
    const readClipboard = React.useCallback(async (): Promise<string> => {
        const text = await props.clipboardService.readText();
        if (text) {
            return text;
        }
        if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.readText === 'function') {
            try {
                return await navigator.clipboard.readText();
            } catch {
                return text;
            }
        }
        return text;
    }, [props.clipboardService]);
    const writeClipboard = React.useCallback(async (text: string): Promise<void> => {
        try {
            await props.clipboardService.writeText(text);
        } catch (reason) {
            if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
                await navigator.clipboard.writeText(text);
                return;
            }
            throw reason;
        }
    }, [props.clipboardService]);
    const openFile = React.useCallback(async (path: string): Promise<void> => {
        await open(props.openerService, toFileUri(path));
    }, [props.openerService]);

    React.useEffect(() => {
        const disposable = props.themeService.onDidColorThemeChange(() => setTheme(currentTheme(props.themeService)));
        return () => disposable.dispose();
    }, [props.themeService]);

    // TerminalPage restores a tab and may create a shell on mount. Bind the directory first.
    const [connected, setConnected] = React.useState(props.serviceStatus.current.phase === 'connected');
    const [bound, setBound] = React.useState(false);
    const [error, setError] = React.useState<string>();
    React.useEffect(() => {
        setConnected(props.serviceStatus.current.phase === 'connected');
        const disposable = props.serviceStatus.onDidChange(status => setConnected(status.phase === 'connected'));
        return () => disposable.dispose();
    }, [props.serviceStatus]);
    React.useEffect(() => {
        setBound(false);
        setError(undefined);
        if (!connected) {
            return;
        }
        let cancelled = false;
        void selectRendererWorkspace(props.service, props.workspaceService).then(() => {
            if (!cancelled) setBound(true);
        }, reason => {
            if (!cancelled) setError(reason instanceof Error ? reason.message : String(reason));
        });
        return () => { cancelled = true; };
    }, [connected, props.service, props.workspaceService]);

    if (!connected || !bound) {
        return <div role={error ? 'alert' : 'status'}>
            {error ?? (connected ? 'Loading workspace…' : 'Waiting for the agent service…')}
        </div>;
    }

    return <TerminalPage
        service={props.service}
        subscribeFrame={subscribeFrame}
        theme={theme}
        storage={storage}
        readClipboard={readClipboard}
        writeClipboard={writeClipboard}
        openFile={openFile}
    />;
}
