import { Command, CommandContribution, CommandRegistry } from '@theia/core/lib/common';
import { ApplicationShell, Widget } from '@theia/core/lib/browser';
import { TabBarToolbarContribution, TabBarToolbarRegistry } from '@theia/core/lib/browser/shell/tab-bar-toolbar';
import { EditorManager, EditorWidget } from '@theia/editor/lib/browser';
import { inject, injectable } from '@theia/core/shared/inversify';
import { MarkdownViewSwitcher } from './markdown-view-switcher';
import { isMarkdownUri } from './markdown-uri';

export namespace MarkdownSwitchCommands {
    export const SWITCH_TO_PREVIEW: Command = {
        id: 'arkcode.markdown.switchToPreview',
        label: 'Switch to Preview',
        category: 'Markdown',
        iconClass: 'codicon codicon-open-preview'
    };
}

function isMarkdownSourceEditor(widget: Widget | undefined): widget is EditorWidget {
    return widget instanceof EditorWidget && isMarkdownUri(widget.getResourceUri());
}

@injectable()
export class MarkdownSwitchContribution implements CommandContribution, TabBarToolbarContribution {
    @inject(ApplicationShell)
    protected readonly shell: ApplicationShell;

    @inject(EditorManager)
    protected readonly editorManager: EditorManager;

    @inject(MarkdownViewSwitcher)
    protected readonly switcher: MarkdownViewSwitcher;

    registerCommands(commands: CommandRegistry): void {
        commands.registerCommand(MarkdownSwitchCommands.SWITCH_TO_PREVIEW, {
            execute: async (widget?: Widget) => {
                const editor = this.resolveMarkdownEditor(widget);
                if (editor) {
                    await this.switcher.switchToPreview(editor);
                }
            },
            isEnabled: (widget?: Widget) => Boolean(this.resolveMarkdownEditor(widget)),
            isVisible: (widget?: Widget) => widget === undefined || isMarkdownSourceEditor(widget)
        });
    }

    registerToolbarItems(registry: TabBarToolbarRegistry): void {
        registry.registerItem({
            id: MarkdownSwitchCommands.SWITCH_TO_PREVIEW.id,
            command: MarkdownSwitchCommands.SWITCH_TO_PREVIEW.id,
            tooltip: 'Switch to Preview',
            group: 'navigation',
            priority: 0,
            isVisible: widget => isMarkdownSourceEditor(widget)
        });
    }

    protected resolveMarkdownEditor(widget?: Widget): EditorWidget | undefined {
        if (widget instanceof EditorWidget) {
            return isMarkdownUri(widget.getResourceUri()) ? widget : undefined;
        }
        if (widget) {
            return undefined;
        }
        const candidates: Array<Widget | undefined> = [
            this.shell.currentWidget,
            this.shell.activeWidget,
            this.editorManager.currentEditor,
            this.editorManager.activeEditor
        ];
        for (const candidate of candidates) {
            if (isMarkdownSourceEditor(candidate)) {
                return candidate;
            }
        }
        return undefined;
    }
}
