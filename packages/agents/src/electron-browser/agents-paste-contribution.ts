import { ClipboardService } from '@theia/core/lib/browser/clipboard-service';
import { CommonCommands } from '@theia/core/lib/browser/common-commands';
import { CommandContribution, CommandRegistry } from '@theia/core/lib/common/command';
import { inject, injectable } from '@theia/core/shared/inversify';
import { activeComposerEditingTarget } from '../ui/conversation/composer-editing';
import { focusedTerminalClient } from '../ui/terminal/terminal-client';

/**
 * Routes the clipboard shortcut into the composer textarea.
 *
 * The Theia keybinding registry handles `ctrlcmd+v` in the capture phase and cancels the browser
 * default, so the browser never emits the native paste event that carries images and files. The
 * core implementation of the paste command only reads clipboard text. This handler replaces it
 * while the composer owns the focus and replays the native paste into the focused textarea, which
 * reaches the composer paste handler for images and files and inserts text through the usual
 * DOM input path.
 */
@injectable()
export class AgentsPasteContribution implements CommandContribution {
    @inject(ClipboardService)
    protected readonly clipboardService: ClipboardService;

    registerCommands(commands: CommandRegistry): void {
        commands.registerHandler(CommonCommands.PASTE.id, {
            isEnabled: () => focusedTerminalClient() !== undefined || activeComposerEditingTarget() !== undefined,
            execute: () => this.execute()
        });
    }

    /**
     * Pastes with the native command, and inserts the clipboard text when that command reports
     * failure.
     */
    protected async execute(): Promise<void> {
        const terminal = focusedTerminalClient();
        if (terminal) {
            return terminal.paste();
        }
        const target = activeComposerEditingTarget();
        if (!target) {
            return;
        }
        target.focus();
        if (pasteNatively()) {
            return;
        }
        const text = await this.clipboardService.readText();
        if (text) {
            document.execCommand('insertText', false, text);
        }
    }
}

/**
 * Runs the deprecated paste command of Electron, which is enabled for the desktop build and
 * dispatches the native paste event on the focused element. Chromium throws when the command is
 * disabled, so the failure becomes a `false` result for the text fallback.
 */
function pasteNatively(): boolean {
    try {
        return document.execCommand('paste');
    } catch (error) {
        console.debug('The native paste command is unavailable.', error);
        return false;
    }
}
