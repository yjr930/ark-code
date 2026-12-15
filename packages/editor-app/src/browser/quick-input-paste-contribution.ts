import { ClipboardService } from '@theia/core/lib/browser/clipboard-service';
import { CommonCommands } from '@theia/core/lib/browser/common-commands';
import { KeybindingContribution, KeybindingRegistry } from '@theia/core/lib/browser/keybinding';
import { CommandContribution, CommandRegistry } from '@theia/core/lib/common/command';
import { inject, injectable } from '@theia/core/shared/inversify';

/**
 * Lets the native paste event reach the focused quick input element and provides a paste handler
 * for quick input menus.
 *
 * The core paste keybinding runs in the capture phase and cancels the browser default, so the
 * core paste command reads the clipboard through Electron IPC and inserts text with
 * `document.execCommand('insertText')`. Registering a passthrough keybinding under `inQuickOpen`
 * leaves the shortcut to the focused input element. The command handler covers menu paste and
 * uses the deprecated Electron paste command before falling back to the clipboard service.
 */
@injectable()
export class QuickInputPasteContribution implements KeybindingContribution, CommandContribution {
    @inject(ClipboardService)
    protected readonly clipboardService: ClipboardService;

    registerKeybindings(keybindings: KeybindingRegistry): void {
        keybindings.registerKeybinding({
            command: KeybindingRegistry.PASSTHROUGH_PSEUDO_COMMAND,
            keybinding: 'ctrlcmd+v',
            when: 'inQuickOpen'
        });
    }

    registerCommands(commands: CommandRegistry): void {
        commands.registerHandler(CommonCommands.PASTE.id, {
            isEnabled: () => this.isQuickInputFocused(),
            execute: () => this.execute()
        });
    }

    protected isQuickInputFocused(): boolean {
        const active = document.activeElement;
        if (!(active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement)) {
            return false;
        }
        return active.closest('.quick-input-widget') !== null;
    }

    protected async execute(): Promise<void> {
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
 * Runs the deprecated paste command of Electron, which dispatches the native paste event on the
 * focused element. Chromium throws when the command is disabled, so the failure becomes a `false`
 * result for the text fallback.
 */
function pasteNatively(): boolean {
    try {
        return document.execCommand('paste');
    } catch (error) {
        console.debug('The native paste command is unavailable.', error);
        return false;
    }
}
