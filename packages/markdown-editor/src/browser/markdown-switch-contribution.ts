import { Command, CommandContribution, CommandRegistry } from '@theia/core/lib/common';
import { ApplicationShell, FrontendApplicationContribution, Widget } from '@theia/core/lib/browser';
import { ContextKeyService } from '@theia/core/lib/browser/context-key-service';
import { TabBarToolbarContribution, TabBarToolbarRegistry } from '@theia/core/lib/browser/shell/tab-bar-toolbar';
import { TabBarToolbarItem } from '@theia/core/lib/browser/shell/tab-bar-toolbar/tab-toolbar-item';
import { TabBarToolbarItemFilter } from '@arkcode/editor-app/lib/browser/ark-tab-bar-toolbar-registry';
import { EditorManager, EditorWidget } from '@theia/editor/lib/browser';
import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { MarkdownViewSwitcher } from './markdown-view-switcher';
import { isMarkdownUri } from './markdown-uri';

export namespace MarkdownSwitchCommands {
    export const SWITCH_TO_PREVIEW: Command = {
        id: 'arkcode.markdown.switchToPreview',
        label: 'Switch to Rendered View',
        category: 'Markdown',
        iconClass: 'codicon codicon-open-preview'
    };
    export const PREVIEW_TO_SIDE: Command = {
        id: 'arkcode.markdown.previewToSide',
        label: 'Preview on Other Side',
        category: 'Markdown',
        iconClass: 'codicon codicon-open-preview'
    };
}

const BUILTIN_PREVIEW_TOOLBAR_IDS = new Set<string>([
    'markdown.showPreview-as-tabbar-toolbar-item',
    'markdown.showPreviewToSide-as-tabbar-toolbar-item',
    'markdown.showLockedPreviewToSide-as-tabbar-toolbar-item',
    'mini-browser.preview'
]);

function isMarkdownSourceEditor(widget: Widget | undefined): widget is EditorWidget {
    return widget instanceof EditorWidget && isMarkdownUri(widget.getResourceUri());
}

@injectable()
export class MarkdownSwitchContribution implements CommandContribution, TabBarToolbarContribution, TabBarToolbarItemFilter, FrontendApplicationContribution {
    @inject(ApplicationShell)
    protected readonly shell: ApplicationShell;

    @inject(EditorManager)
    protected readonly editorManager: EditorManager;

    @inject(MarkdownViewSwitcher)
    protected readonly switcher: MarkdownViewSwitcher;

    @inject(ContextKeyService)
    protected readonly contextKeyService: ContextKeyService;

    @postConstruct()
    protected initializeContextKeys(): void {
        this.contextKeyService.createKey<boolean>('hasCustomMarkdownPreview', true);
    }

    onStart(): void {
        // no-op: instantiation is enough to create the context key.
    }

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
        commands.registerCommand(MarkdownSwitchCommands.PREVIEW_TO_SIDE, {
            execute: async (widget?: Widget) => {
                const editor = this.resolveMarkdownEditor(widget);
                if (editor) {
                    await this.switcher.previewToSide(editor);
                }
            },
            isEnabled: (widget?: Widget) => Boolean(this.resolveMarkdownEditor(widget)),
            isVisible: (widget?: Widget) => widget === undefined || isMarkdownSourceEditor(widget)
        });
    }

    registerToolbarItems(registry: TabBarToolbarRegistry): void {
        registry.registerItem({
            id: MarkdownSwitchCommands.PREVIEW_TO_SIDE.id,
            command: MarkdownSwitchCommands.PREVIEW_TO_SIDE.id,
            tooltip: 'Preview on Other Side',
            group: 'navigation',
            priority: 0,
            isVisible: widget => isMarkdownSourceEditor(widget)
        });
    }

    accept(item: TabBarToolbarItem, widget: Widget): boolean {
        if (!isMarkdownSourceEditor(widget)) {
            return true;
        }
        return !BUILTIN_PREVIEW_TOOLBAR_IDS.has(item.id);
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
