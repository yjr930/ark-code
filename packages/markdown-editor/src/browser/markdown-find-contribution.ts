import { ApplicationShell, FrontendApplicationContribution } from '@theia/core/lib/browser';
import { CommonCommands } from '@theia/core/lib/browser/common-commands';
import { CommandRegistry } from '@theia/core/lib/common';
import { inject, injectable } from '@theia/core/shared/inversify';
import { MarkdownEditorWidget } from './markdown-editor-widget';

/**
 * Routes the global Find command to the find bar of the active Markdown editor.
 * The core Find command has a no-op handler, and the core ctrlcmd+f keybinding runs in the
 * document capture phase before the widget sees the key event, so the editor contributes a
 * handler for the same command and leaves every other widget to the existing handlers.
 */
@injectable()
export class MarkdownFindContribution implements FrontendApplicationContribution {
    @inject(ApplicationShell)
    protected readonly shell: ApplicationShell;

    @inject(CommandRegistry)
    protected readonly commands: CommandRegistry;

    onStart(): void {
        this.commands.registerHandler(CommonCommands.FIND.id, {
            isEnabled: () => Boolean(this.currentMarkdownEditor()),
            execute: () => {
                this.currentMarkdownEditor()?.revealFind();
            }
        });
    }

    protected currentMarkdownEditor(): MarkdownEditorWidget | undefined {
        for (const widget of [this.shell.currentWidget, this.shell.activeWidget]) {
            if (widget instanceof MarkdownEditorWidget) {
                return widget;
            }
        }
        return undefined;
    }
}
