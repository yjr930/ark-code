import { Command, CommandRegistry, DisposableCollection, MessageService } from '@theia/core';
import { FrontendApplicationContribution, QuickInputService } from '@theia/core/lib/browser';
import { inject, injectable } from '@theia/core/shared/inversify';
import { isSshAlias } from '../common/light-remote';

export const LIGHT_REMOTE_COMMAND: Command = {
    id: 'arkcode.remote.agents',
    label: 'Open Remote Agents (Lightweight SSH)...'
};

/** Labeled command palette entry for Theia's unlabeled remote selector. */
export const REMOTE_CONNECT_COMMAND: Command = {
    id: 'arkcode.remote.connect',
    label: 'Connect to Remote...'
};

/** Command of the remote status bar entry; it shows the remote quick pick. */
export const REMOTE_SELECT_COMMAND_ID = 'remote.select';

/** Command prefixes whose Theia categories are replaced with product names. */
const REMOTE_COMMAND_CATEGORIES: ReadonlyArray<readonly [RegExp, string]> = [
    [/^remote\.ssh\./, 'Remote-SSH'],
    [/^remote-wsl\./, 'Remote-WSL']
];

/**
 * Adds a visible entry for the remote connection and makes the remote commands findable by name.
 *
 * Theia registers the SSH and WSL commands with the categories `SSH` and `WSL`, so the palette
 * shows `SSH: Connect to Host...` and the search term `remote-ssh` finds nothing. The commands are
 * renamed to `Remote-SSH` and `Remote-WSL`, which matches the command identifiers and the product
 * naming. The Ark menu and the remote status bar use the same selector.
 */
@injectable()
export class RemoteConnectContribution implements FrontendApplicationContribution {
    @inject(CommandRegistry)
    protected readonly commandRegistry: CommandRegistry;

    @inject(QuickInputService)
    protected readonly input: QuickInputService;

    @inject(MessageService)
    protected readonly messages: MessageService;

    protected readonly toDispose = new DisposableCollection();

    onStart(): void {
        this.toDispose.push(this.commandRegistry.registerCommand(REMOTE_CONNECT_COMMAND, {
            execute: () => this.commandRegistry.executeCommand(REMOTE_SELECT_COMMAND_ID)
        }));
        this.toDispose.push(this.commandRegistry.registerCommand(LIGHT_REMOTE_COMMAND, {
            isVisible: () => !!window.arkLightRemote,
            isEnabled: () => !!window.arkLightRemote,
            execute: () => this.openRemoteAgents()
        }));
        this.renameRemoteCommandCategories();
        this.toDispose.push(this.commandRegistry.onCommandsChanged(() => this.renameRemoteCommandCategories()));
    }

    private async openRemoteAgents(): Promise<void> {
        const bridge = window.arkLightRemote;
        if (!bridge) {
            return;
        }
        const alias = await this.input.input({
            title: 'Open Remote Agents over SSH',
            prompt: 'Enter a trusted system OpenSSH alias. Sign in to the Agent Service in the new window.',
            placeHolder: 'SSH config alias',
            validateInput: async value => isSshAlias(value) ? undefined : 'Use a trusted SSH alias (letters, digits, dot, underscore or hyphen).'
        });
        if (!isSshAlias(alias)) {
            return;
        }
        const opened = await bridge.open(alias).catch(() => false);
        if (!opened) {
            this.messages.error('Remote Agents could not open. Check OpenSSH, the known host key, batch authentication and the remote HTTPS Agent Service on port 8444.');
            return;
        }
        const editor = 'Open Full Remote Editor...';
        if (await this.messages.info(`Remote Agents: ${alias}. To start the full Editor, select this host in Remote-SSH.`, editor) === editor) {
            await this.commandRegistry.executeCommand('remote.ssh.connect');
        }
    }

    onStop(): void {
        this.toDispose.dispose();
    }

    /** Applies the product categories to every registered remote command, including later registrations. */
    protected renameRemoteCommandCategories(): void {
        for (const id of this.commandRegistry.commandIds) {
            const category = REMOTE_COMMAND_CATEGORIES.find(([prefix]) => prefix.test(id))?.[1];
            if (!category) {
                continue;
            }
            const command = this.commandRegistry.getCommand(id);
            if (!command) {
                continue;
            }
            command.category = category;
            command.originalCategory = category;
        }
    }
}
