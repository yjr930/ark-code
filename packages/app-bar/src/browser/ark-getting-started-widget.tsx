import { codicon, isRemote, Message } from '@theia/core/lib/browser';
import { nls } from '@theia/core/lib/common/nls';
import { injectable } from '@theia/core/shared/inversify';
import * as React from '@theia/core/shared/react';
import { GettingStartedWidget } from '@theia/getting-started/lib/browser/getting-started-widget';
import { ARK_OPEN_WORKSPACE_ID, ARK_RECENT_WORKSPACE_ID } from '../common/workbench-mode';
import type { DirectoryWorkspaceService, RecentEntries } from './directory-workspace-service';
import '../../src/browser/style/ark-welcome.css';

const OPEN_ENTRY = 'arkcode.workspace.openRecentEntry';

@injectable()
export class ArkGettingStartedWidget extends GettingStartedWidget {
    private entries: RecentEntries | 'loading' | 'error' = 'loading';
    private request = 0;
    private actionError?: string;

    // Keep Theia’s widget identity, but use Ark Code’s recent history exclusively.
    protected override async doInit(): Promise<void> {
        this.id = GettingStartedWidget.ID;
        this.title.label = this.title.caption = GettingStartedWidget.LABEL;
        this.title.closable = true;
        this.node.tabIndex = -1;
        this.update();
    }

    protected override onAfterAttach(msg: Message): void {
        super.onAfterAttach(msg);
        if (this.isVisible) {
            void this.refreshRecent();
        }
    }

    protected override onAfterShow(msg: Message): void {
        super.onAfterShow(msg);
        void this.refreshRecent();
    }

    protected override onActivateRequest(msg: Message): void {
        super.onActivateRequest(msg);
        if (!this.node.contains(document.activeElement)) {
            (this.node.querySelector('button') ?? this.node).focus();
        }
    }

    private async refreshRecent(): Promise<void> {
        const request = ++this.request;
        this.entries = 'loading';
        this.actionError = undefined;
        this.update();
        const entries = await (this.workspaceService as DirectoryWorkspaceService).recentEntries().catch(() => 'error' as const);
        if (!this.isDisposed && request === this.request) {
            this.entries = entries;
            this.update();
        }
    }

    private async runAction(command: string, ...args: unknown[]): Promise<void> {
        this.actionError = undefined;
        this.update();
        try {
            await this.commandRegistry.executeCommand(command, ...args);
        } catch (error) {
            if (!this.isDisposed) {
                this.actionError = error instanceof Error ? error.message : String(error);
                this.update();
            }
        }
    }

    protected override render(): React.ReactNode {
        const action = (icon: string, label: string, command: string) =>
            <button type='button' onClick={() => this.runAction(command)}>
                <i aria-hidden='true' className={codicon(icon)} />{label}
            </button>;
        return <div className='ark-welcome'>
            <article>
                <h1>Ark Code</h1>
                <div className='ark-welcome-actions'>
                    {action('folder-opened', nls.localizeByDefault('Open Workspace...'), ARK_OPEN_WORKSPACE_ID)}
                    {action('history', nls.localizeByDefault('Open Recent Workspace...'), ARK_RECENT_WORKSPACE_ID)}
                    {!isRemote && action('remote', nls.localizeByDefault('Connect to Remote...'), 'arkcode.remote.connect')}
                </div>
                {this.actionError && <p role='alert'>{this.actionError}</p>}
                <h2>{nls.localizeByDefault('Recent')}</h2>
                {this.renderRecentWorkspaces()}
            </article>
        </div>;
    }

    protected override renderRecentWorkspaces(): React.ReactNode {
        if (this.entries === 'loading') {
            return <p role='status'>{nls.localizeByDefault('Loading...')}</p>;
        }
        if (this.entries === 'error') {
            return <>
                <p role='alert'>{nls.localizeByDefault('Could not load recent workspaces.')}</p>
                <button type='button' onClick={() => this.refreshRecent()}>{nls.localizeByDefault('Retry')}</button>
            </>;
        }
        const { directories, hosts } = this.entries;
        return <>
            <section>
                <h3>{isRemote ? nls.localizeByDefault('Remote folders') : nls.localizeByDefault('Local folders')}</h3>
                {directories.length === 0 ? <p>{nls.localizeByDefault('No recent folders.')}</p> :
                    <ul>{directories.map(({ uri, label, description }) =>
                        <li key={uri.toString()}>
                            <button type='button' title={description} onClick={() => this.runAction(OPEN_ENTRY, uri)}>
                                <i aria-hidden='true' className={codicon('folder')} />
                                <span className='ark-welcome-folder'>
                                    <strong>{label}</strong>
                                    <span>{description}</span>
                                </span>
                            </button>
                        </li>
                    )}</ul>}
            </section>
            {!isRemote && <section>
                <h3>{nls.localizeByDefault('SSH hosts')}</h3>
                {hosts.length === 0 ? <p>{nls.localizeByDefault('No recent SSH hosts.')}</p> :
                    <ul>{hosts.map(host => {
                        const address = `${host.user}@${host.host}`;
                        return <li key={address}>
                            <button type='button' title={address} onClick={() => this.runAction(OPEN_ENTRY, host)}>
                                <i aria-hidden='true' className={codicon('server')} />
                                <strong>{address}</strong>
                                <span className='ark-welcome-window'>
                                    {nls.localizeByDefault('New Window')}<i aria-hidden='true' className={codicon('link-external')} />
                                </span>
                            </button>
                        </li>;
                    })}</ul>}
            </section>}
        </>;
    }
}
