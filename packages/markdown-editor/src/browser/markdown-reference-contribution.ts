import {
    Command,
    CommandContribution,
    CommandRegistry,
    MenuContribution,
    MenuModelRegistry,
    MessageService
} from '@theia/core/lib/common';
import { URI } from '@theia/core/lib/common';
import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { WorkspaceService } from '@theia/workspace/lib/browser';
import { FileRevealService, FileRevealHandler, FileRevealTarget } from '@arkcode/app-bar/lib/browser/file-reveal-service';
import { writeRichClipboard } from '@arkcode/app-bar/lib/browser/rich-clipboard';
import {
    FileReferenceSource,
    REFERENCE_CLIPBOARD_LIMIT,
    Reference,
    ReferenceRange,
    newReferenceId,
    referenceClipboardHtml,
    referenceClipboardPlainText,
    referenceClipboardSize,
    referenceLabel,
    truncateQuote
} from '@arkcode/references';
import { MarkdownDocumentModel } from './markdown-document-model';
import { MarkdownEditorWidget } from './markdown-editor-widget';
import { findQuoteRange, positionAtOffset } from './markdown-reference';

export namespace MarkdownReferenceCommands {
    export const COPY_REFERENCE: Command = {
        id: 'arkcode.markdown.copyReference',
        label: 'Copy Reference'
    };
    export const COPY_LINK: Command = {
        id: 'arkcode.markdown.copyLink',
        label: 'Copy Link'
    };
    export const COPY: Command = {
        id: 'arkcode.markdown.copy',
        label: 'Copy'
    };
}

export const MARKDOWN_CONTEXT_MENU_PATH = ['arkcode_markdown_context_menu'];

export interface MarkdownReferenceSelection {
    quote: string;
    anchorBlockId: string;
    focusBlockId: string;
}

export interface MarkdownReferenceCandidate {
    widget: MarkdownEditorWidget;
    reference: Reference;
}

export function buildMarkdownReference(
    model: MarkdownDocumentModel,
    uri: URI,
    selection: MarkdownReferenceSelection,
    displayPath: string | undefined
): Reference {
    const { quote, truncated } = truncateQuote(selection.quote.trim());
    const anchorBlock = model.blocks.find(block => block.id === selection.anchorBlockId)
        ?? model.blocks[0]
        ?? {
            id: selection.anchorBlockId,
            type: 'block',
            from: 0,
            to: model.source.length,
            source: model.source
        };
    const focusBlock = model.blocks.find(block => block.id === selection.focusBlockId) ?? anchorBlock;
    const startRange = findQuoteRange(model.source, anchorBlock, quote) ?? { from: anchorBlock.from, to: anchorBlock.to };
    let endRange = startRange;
    if (focusBlock.id !== anchorBlock.id) {
        const lastLine = quote
            .split(/\r?\n/)
            .map(line => line.trim())
            .filter(line => line.length > 0)
            .pop() ?? quote;
        endRange = findQuoteRange(model.source, focusBlock, lastLine) ?? { from: focusBlock.from, to: focusBlock.to };
    }
    const range: ReferenceRange = {
        start: positionAtOffset(model.source, startRange.from),
        end: positionAtOffset(model.source, Math.max(startRange.to, endRange.to))
    };
    const source: FileReferenceSource = {
        kind: 'file',
        path: uri.path.fsPath(),
        ...(displayPath ? { displayPath } : {}),
        range,
        blockId: anchorBlock.id
    };
    return {
        id: newReferenceId(),
        source,
        label: referenceLabel(source, quote),
        quote,
        truncated,
        createdAt: Date.now()
    };
}

@injectable()
export class MarkdownReferenceService {
    @inject(WorkspaceService)
    protected readonly workspaceService: WorkspaceService;

    protected candidate: MarkdownReferenceCandidate | undefined;

    protected link: string | undefined;

    set(candidate: MarkdownReferenceCandidate | undefined): void {
        this.candidate = candidate;
    }

    take(): MarkdownReferenceCandidate | undefined {
        const candidate = this.candidate;
        this.candidate = undefined;
        return candidate;
    }

    peek(): MarkdownReferenceCandidate | undefined {
        return this.candidate;
    }

    setLink(link: string | undefined): void {
        this.link = link;
    }

    peekLink(): string | undefined {
        return this.link;
    }

    takeLink(): string | undefined {
        const link = this.link;
        this.link = undefined;
        return link;
    }

    captureFromSelection(widget: MarkdownEditorWidget, selection: MarkdownReferenceSelection): MarkdownReferenceCandidate {
        const path = widget.uri.path.fsPath();
        const reference = buildMarkdownReference(widget.model, widget.uri, selection, this.workspaceRelativePath(path));
        const candidate: MarkdownReferenceCandidate = { widget, reference };
        this.set(candidate);
        return candidate;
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

@injectable()
export class MarkdownReferenceContribution implements CommandContribution, MenuContribution {
    @inject(MarkdownReferenceService)
    protected readonly referenceService: MarkdownReferenceService;

    @inject(FileRevealService)
    protected readonly fileRevealService: FileRevealService;

    @inject(MessageService)
    protected readonly messageService: MessageService;

    @postConstruct()
    protected initialize(): void {
        this.fileRevealService.register(this.createRevealHandler());
    }

    protected createRevealHandler(): FileRevealHandler {
        return {
            canReveal: widget => widget instanceof MarkdownEditorWidget,
            reveal: (widget, target: FileRevealTarget) => widget instanceof MarkdownEditorWidget
                ? widget.revealReference(target)
                : false
        };
    }

    registerCommands(commands: CommandRegistry): void {
        commands.registerCommand(MarkdownReferenceCommands.COPY_REFERENCE, {
            isEnabled: () => this.referenceService.peek() !== undefined,
            isVisible: () => this.referenceService.peek() !== undefined,
            execute: () => this.copyReference()
        });
        commands.registerCommand(MarkdownReferenceCommands.COPY_LINK, {
            isEnabled: () => this.referenceService.peekLink() !== undefined,
            isVisible: () => this.referenceService.peekLink() !== undefined,
            execute: () => this.copyLink()
        });
        commands.registerCommand(MarkdownReferenceCommands.COPY, {
            isEnabled: () => this.referenceService.peek() !== undefined,
            isVisible: () => this.referenceService.peek() !== undefined,
            execute: () => this.copyText()
        });
    }

    registerMenus(menus: MenuModelRegistry): void {
        menus.registerMenuAction(MARKDOWN_CONTEXT_MENU_PATH, {
            commandId: MarkdownReferenceCommands.COPY.id,
            order: '1'
        });
        menus.registerMenuAction(MARKDOWN_CONTEXT_MENU_PATH, {
            commandId: MarkdownReferenceCommands.COPY_LINK.id,
            order: '2'
        });
        menus.registerMenuAction(MARKDOWN_CONTEXT_MENU_PATH, {
            commandId: MarkdownReferenceCommands.COPY_REFERENCE.id,
            order: '3'
        });
    }

    protected async copyReference(): Promise<void> {
        const candidate = this.referenceService.take();
        if (!candidate) {
            return;
        }
        const reference = candidate.reference;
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

    protected async copyLink(): Promise<void> {
        const link = this.referenceService.takeLink();
        if (!link) {
            return;
        }
        const copied = await writeRichClipboard({ text: link });
        if (!copied) {
            await this.messageService.warn('Cannot copy the link to the clipboard.');
        }
    }

    protected async copyText(): Promise<void> {
        const candidate = this.referenceService.take();
        if (!candidate) {
            return;
        }
        const copied = await writeRichClipboard({ text: candidate.reference.quote });
        if (!copied) {
            await this.messageService.warn('Cannot copy the reference to the clipboard.');
        }
    }
}
