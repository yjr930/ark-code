import { Command, CommandRegistry, DisposableCollection } from '@theia/core';
import { FrontendApplicationContribution } from '@theia/core/lib/browser';
import { inject, injectable } from '@theia/core/shared/inversify';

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

    protected readonly toDispose = new DisposableCollection();

    onStart(): void {
        this.toDispose.push(this.commandRegistry.registerCommand(REMOTE_CONNECT_COMMAND, {
            execute: () => this.commandRegistry.executeCommand(REMOTE_SELECT_COMMAND_ID)
        }));
        this.renameRemoteCommandCategories();
        this.toDispose.push(this.commandRegistry.onCommandsChanged(() => this.renameRemoteCommandCategories()));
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
