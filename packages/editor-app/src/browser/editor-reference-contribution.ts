import {
    Command,
    CommandContribution,
    CommandRegistry,
    Disposable,
    MenuContribution,
    MenuModelRegistry,
    MessageService
} from '@theia/core/lib/common';
import { ApplicationShell } from '@theia/core/lib/browser';
import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { EditorContextMenu, EditorWidget, Selection } from '@theia/editor/lib/browser';
import { WorkspaceService } from '@theia/workspace/lib/browser';
import { FileRevealService, FileRevealTarget, FileRevealHandler } from '@arkcode/app-bar/lib/browser/file-reveal-service';
import { writeRichClipboard } from '@arkcode/app-bar/lib/browser/rich-clipboard';
import {
    FileReferenceSource,
    REFERENCE_CLIPBOARD_LIMIT,
    Reference,
    newReferenceId,
    referenceClipboardHtml,
    referenceClipboardPlainText,
    referenceClipboardSize,
    referenceLabel,
    truncateQuote
} from '@arkcode/references';

export const COPY_REFERENCE_COMMAND: Command = {
    id: 'arkcode.editor.copyReference',
    label: 'Copy Reference'
};

const COPY_REFERENCE_MENU_ORDER = '3';

/**
 * Adds a Copy Reference editor context menu action and lets the app bar reveal file references
 * inside editor widgets.
 */
@injectable()
export class EditorReferenceContribution implements CommandContribution, MenuContribution {
    @inject(ApplicationShell)
    protected readonly shell: ApplicationShell;

    @inject(WorkspaceService)
    protected readonly workspaceService: WorkspaceService;

    @inject(FileRevealService)
    protected readonly fileRevealService: FileRevealService;

    @inject(MessageService)
    protected readonly messageService: MessageService;

    protected revealDisposable: Disposable | undefined;

    @postConstruct()
    protected initialize(): void {
        this.revealDisposable = this.fileRevealService.register(this.createRevealHandler());
    }

    registerCommands(commands: CommandRegistry): void {
        commands.registerCommand(COPY_REFERENCE_COMMAND, {
            isEnabled: () => {
                const widget = this.shell.getCurrentWidget('main');
                return widget instanceof EditorWidget && hasSelection(widget.editor.selection);
            },
            isVisible: () => true,
            execute: (widget?: unknown) => this.copyReference(widget)
        });
    }

    registerMenus(menus: MenuModelRegistry): void {
        menus.registerMenuAction(EditorContextMenu.CUT_COPY_PASTE, {
            commandId: COPY_REFERENCE_COMMAND.id,
            order: COPY_REFERENCE_MENU_ORDER
        });
    }

    protected createRevealHandler(): FileRevealHandler {
        return {
            canReveal: widget => widget instanceof EditorWidget,
            reveal: (widget, target) => this.revealInEditor(widget, target)
        };
    }

    protected revealInEditor(widget: unknown, target: FileRevealTarget): boolean {
        try {
            if (!(widget instanceof EditorWidget) || !target.range) {
                return false;
            }
            const editor = widget.editor;
            const start = { line: target.range.start.line, character: target.range.start.column };
            const end = { line: target.range.end.line, character: target.range.end.column };
            const selection: Selection = { start, end, direction: 'ltr' };
            editor.selection = selection;
            editor.revealRange({ start, end }, { at: 'center' });
            return true;
        } catch {
            return false;
        }
    }

    protected resolveWidget(candidate: unknown): EditorWidget | undefined {
        if (candidate instanceof EditorWidget) {
            return candidate;
        }
        const current = this.shell.getCurrentWidget('main');
        return current instanceof EditorWidget ? current : undefined;
    }

    protected async copyReference(candidate?: unknown): Promise<void> {
        const widget = this.resolveWidget(candidate);
        if (!widget) {
            return;
        }
        const selection = widget.editor.selection;
        if (!hasSelection(selection)) {
            return;
        }
        const range = { start: selection.start, end: selection.end };
        const selectedText = widget.editor.document.getText(range);
        const { quote, truncated } = truncateQuote(selectedText.trim());
        const uri = widget.getResourceUri();
        if (!uri) {
            return;
        }
        const path = uri.path.fsPath();
        const displayPath = this.workspaceRelativePath(path);
        const source: FileReferenceSource = {
            kind: 'file',
            path,
            ...(displayPath ? { displayPath } : {}),
            range: {
                start: { line: selection.start.line, column: selection.start.character },
                end: { line: selection.end.line, column: selection.end.character }
            }
        };
        const reference: Reference = {
            id: newReferenceId(),
            source,
            label: referenceLabel(source, quote),
            quote,
            truncated,
            ...(widget.saveable.dirty ? { dirty: true } : {}),
            createdAt: Date.now()
        };
        const html = referenceClipboardSize(reference) <= REFERENCE_CLIPBOARD_LIMIT
            ? referenceClipboardHtml(reference)
            : undefined;
        const copied = await writeRichClipboard({
            text: referenceClipboardPlainText(reference),
            ...(html ? { html } : {})
        });
        if (!copied) {
            await this.messageService.warn('Cannot copy the reference to the clipboard.');
        }
    }

    protected workspaceRelativePath(path: string): string | undefined {
        const resource = this.workspaceService.workspace?.resource;
        if (!resource) {
            return undefined;
        }
        const workspacePath = resource.path.fsPath();
        if (!workspacePath) {
            return undefined;
        }
        const separator = workspacePath.endsWith('\\') ? '\\' : '/';
        const prefix = workspacePath.endsWith('/') || workspacePath.endsWith('\\')
            ? workspacePath
            : workspacePath + separator;
        if (!path.startsWith(prefix)) {
            return undefined;
        }
        return path.slice(prefix.length).replace(/\\/g, '/');
    }
}

function hasSelection(selection: Selection): boolean {
    return selection.start.line !== selection.end.line || selection.start.character !== selection.end.character;
}
