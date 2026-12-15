import { CommonCommands } from '@theia/core/lib/browser/common-commands';
import { CommandContribution, CommandRegistry } from '@theia/core/lib/common/command';
import { isOSX } from '@theia/core/lib/common/os';
import { injectable } from '@theia/core/shared/inversify';
import { focusedTerminalClient } from '../ui/terminal/terminal-client';

/**
 * Routes the copy shortcut into the focused terminal pane.
 *
 * The Theia keybinding registry handles `ctrlcmd+c` in the capture phase and cancels the key
 * stroke. The core copy command then copies the selection of the focused textarea, which is the
 * empty xterm input, so the terminal selection never reaches the clipboard and the shell never
 * receives the key. This handler restores the platform convention while a terminal pane owns the
 * focus: Command+C copies the selection on macOS, and Ctrl+C interrupts the running command on
 * Windows and Linux, where Ctrl+Shift+C copies through the pane key handler.
 */
@injectable()
export class AgentsTerminalCopyContribution implements CommandContribution {
    registerCommands(commands: CommandRegistry): void {
        commands.registerHandler(CommonCommands.COPY.id, {
            isEnabled: () => focusedTerminalClient() !== undefined,
            execute: () => {
                const client = focusedTerminalClient();
                if (!client) {
                    return;
                }
                if (isOSX || client.terminal.hasSelection()) {
                    return client.copy();
                }
                client.interrupt();
            }
        });
    }
}
