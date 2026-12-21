import { Disposable } from '@theia/core/lib/common';
import { ContextMenuRenderer, NodeProps, TreeProps, TreeNode } from '@theia/core/lib/browser';
import { ContextKey, ContextKeyService } from '@theia/core/lib/browser/context-key-service';
import { ClipboardService } from '@theia/core/lib/browser/clipboard-service';
import { FileNavigatorModel, FileNavigatorWidget } from '@theia/navigator/lib/browser';
import { WorkspaceNode, WorkspaceRootNode } from '@theia/navigator/lib/browser/navigator-tree';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { DirNode, FileStatNode } from '@theia/filesystem/lib/browser/file-tree/file-tree';
import URI from '@theia/core/lib/common/uri';
import { inject, injectable } from '@theia/core/shared/inversify';
import * as React from '@theia/core/shared/react';
import { ExplorerInlineEditService } from './explorer-inline-edit';

/**
 * Explorer tree widget that renders the active inline edit input in place of the node caption.
 */
@injectable()
export class ArkFileNavigatorWidget extends FileNavigatorWidget {
    protected inlineEditor: ExplorerInlineEditService | undefined;
    protected inlineInput: HTMLInputElement | undefined;
    protected inlineInputKeyDownCleanup: (() => void) | undefined;
    protected finishingInlineEdit = false;
    protected handlingContextMenu = false;
    protected explorerIsRootKey: ContextKey<boolean>;
    protected copiedUris: URI[] = [];
    protected clipboardCut = false;

    constructor(
        @inject(TreeProps) props: TreeProps,
        @inject(FileNavigatorModel) model: FileNavigatorModel,
        @inject(ContextMenuRenderer) contextMenuRenderer: ContextMenuRenderer,
        @inject(ClipboardService) protected readonly clipboardService: ClipboardService,
        @inject(FileService) protected readonly fileService: FileService,
        @inject(ContextKeyService) protected readonly arkContextKeyService: ContextKeyService
    ) {
        super(props, model, contextMenuRenderer);
        this.explorerIsRootKey = this.arkContextKeyService.createKey('arkcodeExplorerIsRoot', false);
    }

    protected init(): void {
        super.init();
        this.toDispose.push(this.model.onChanged(() => this.updateSelectionContextKeys()));
    }

    attachInlineEditor(service: ExplorerInlineEditService): void {
        this.inlineEditor = service;
        this.toDispose.push(service.onDidChange(() => this.update()));
        this.toDispose.push(Disposable.create(() => service.detachWidget(this)));
        service.attachWidget(this);
    }

    protected handleContextMenuEvent(node: TreeNode | undefined, event: React.MouseEvent<HTMLElement>): void {
        this.handlingContextMenu = true;
        try {
            super.handleContextMenuEvent(node, event);
            if (this.model.selectedNodes.length > 0) {
                this.updateGlobalSelection();
            }
        } finally {
            this.handlingContextMenu = false;
        }
    }

    protected shouldUpdateGlobalSelection(): boolean {
        return this.handlingContextMenu || super.shouldUpdateGlobalSelection();
    }

    protected updateSelectionContextKeys(): void {
        super.updateSelectionContextKeys();
        this.updateExplorerRootContextKey();
    }

    protected updateExplorerRootContextKey(): void {
        const root = this.model.root;
        const selected = this.model.selectedNodes;
        let isRoot = false;
        if (!root || selected.length === 0) {
            isRoot = true;
        } else if (selected.length === 1) {
            const node = selected[0];
            isRoot = WorkspaceNode.is(node)
                || WorkspaceRootNode.is(node)
                || (FileStatNode.is(node) && this.isWorkspaceRootUri(node.uri));
        }
        this.explorerIsRootKey.set(isRoot);
    }

    canCutSelection(): boolean {
        return this.getClipboardSelectionUris().length > 0;
    }

    canCopySelection(): boolean {
        return this.getClipboardSelectionUris().length > 0;
    }

    canPasteSelection(): boolean {
        return !!this.model && this.resolvePasteTargetNode() !== undefined;
    }

    canPasteIntoRoot(): boolean {
        return !!this.model && this.getFirstWorkspaceRootNode() !== undefined;
    }

    async copySelection(): Promise<void> {
        await this.writeClipboardSelection(false);
    }

    async cutSelection(): Promise<void> {
        await this.writeClipboardSelection(true);
    }

    clearClipboard(): void {
        this.copiedUris = [];
        this.clipboardCut = false;
        this.fileClipboard.set('');
    }

    async pasteSelection(): Promise<void> {
        const targetNode = this.resolvePasteTargetNode();
        if (!targetNode) {
            return;
        }
        await this.pasteSelectionAt(targetNode);
    }

    async pasteIntoRoot(): Promise<void> {
        const targetNode = this.getFirstWorkspaceRootNode();
        if (!targetNode) {
            return;
        }
        await this.pasteSelectionAt(targetNode);
    }

    protected async pasteSelectionAt(targetNode: DirNode): Promise<void> {
        let sources: URI[];
        let cut = false;
        if (this.copiedUris.length > 0) {
            sources = [...this.copiedUris];
            cut = this.clipboardCut;
        } else {
            let raw: string;
            try {
                raw = await this.clipboardService.readText();
            } catch (error) {
                void this.messageService.error(this.errorMessage(error));
                return;
            }
            const text = raw || this.fileClipboard.get() || '';
            sources = this.parsePastedUris(text);
        }
        const pasteSources = sources.filter(source => !this.isWorkspaceRootUri(source));
        if (pasteSources.length === 0) {
            void this.messageService.info('The clipboard does not contain workspace files that can be pasted here.');
            return;
        }
        if (cut) {
            try {
                await this.moveSources(pasteSources, targetNode);
            } finally {
                this.clearClipboard();
            }
        } else {
            await this.copySources(pasteSources, targetNode);
        }
    }

    protected async writeClipboardSelection(cut: boolean): Promise<void> {
        const uris = this.getClipboardSelectionUris();
        if (uris.length === 0) {
            return;
        }
        const content = uris.map(uri => uri.toString()).join('\n');
        this.copiedUris = uris;
        this.clipboardCut = cut;
        try {
            await this.clipboardService.writeText(content);
        } catch (error) {
            void this.messageService.error(this.errorMessage(error));
        }
        // NavigatorFileClipboard clears itself on ClipboardService writes, so populate it afterwards.
        this.fileClipboard.set(content);
    }

    protected getClipboardSelectionUris(): URI[] {
        return this.model.selectedFileStatNodes
            .map(node => node.uri)
            .filter(uri => !this.isWorkspaceRootUri(uri));
    }

    protected resolvePasteTargetNode(): DirNode | undefined {
        const first = this.model.selectedFileStatNodes[0];
        if (first) {
            if (DirNode.is(first)) {
                return first;
            }
            if (DirNode.is(first.parent)) {
                return first.parent;
            }
        }
        return this.getFirstWorkspaceRootNode();
    }

    protected getFirstWorkspaceRootNode(): DirNode | undefined {
        const root = this.model.root;
        if (!root) {
            return undefined;
        }
        if (WorkspaceNode.is(root)) {
            for (const child of root.children) {
                if (DirNode.is(child)) {
                    return child;
                }
            }
            return undefined;
        }
        if (DirNode.is(root)) {
            return root;
        }
        return undefined;
    }

    protected async moveSources(sources: URI[], targetNode: DirNode): Promise<void> {
        for (const source of sources) {
            if (this.isWorkspaceRootUri(source)) {
                continue;
            }
            if (source.isEqualOrParent(targetNode.uri)) {
                continue;
            }
            const destination = targetNode.uri.resolve(source.path.base);
            if (source.isEqual(destination)) {
                continue;
            }
            const sourceNode = this.findSourceNode(source);
            if (sourceNode) {
                await this.model.move(sourceNode, targetNode);
                continue;
            }
            try {
                await this.fileService.move(source, destination);
            } catch (error) {
                void this.messageService.error(this.errorMessage(error));
            }
        }
    }

    protected findSourceNode(source: URI): FileStatNode | undefined {
        for (const node of this.model.getNodesByUri(source)) {
            if (FileStatNode.is(node)) {
                return node;
            }
        }
        return undefined;
    }

    protected async copySources(sources: URI[], targetNode: DirNode): Promise<void> {
        for (const source of sources) {
            if (this.isWorkspaceRootUri(source)) {
                continue;
            }
            try {
                await this.model.copy(source, targetNode);
            } catch (error) {
                void this.messageService.error(this.errorMessage(error));
            }
        }
    }

    protected isWorkspaceRootUri(uri: URI): boolean {
        return this.workspaceService.tryGetRoots().some(root => root.resource.isEqual(uri));
    }

    protected errorMessage(error: unknown): string {
        return error instanceof Error ? error.message : String(error);
    }

    protected renderCaption(node: TreeNode, props: NodeProps): React.ReactNode {
        const state = this.inlineEditor?.state;
        if (state && FileStatNode.is(node) && node.uri.isEqual(state.uri)) {
            const attributes = this.getCaptionAttributes(node, props);
            const input = React.createElement('input', {
                key: `${state.kind}:${state.uri.toString()}`,
                className: 'arkcode-explorer-inline-input',
                defaultValue: state.initialName,
                ref: this.setInlineInput,
                onClick: (event: React.MouseEvent<HTMLInputElement>) => event.stopPropagation(),
                onDoubleClick: (event: React.MouseEvent<HTMLInputElement>) => event.stopPropagation(),
                onKeyUp: (event: React.KeyboardEvent<HTMLInputElement>) => event.stopPropagation(),
                onBlur: (event: React.FocusEvent<HTMLInputElement>) => {
                    void this.handleInlineBlur(event);
                }
            });
            return React.createElement('div', attributes, input);
        }
        return super.renderCaption(node, props);
    }

    protected readonly setInlineInput = (input: HTMLInputElement | null): void => {
        if (!input) {
            this.inlineInputKeyDownCleanup?.();
            this.inlineInputKeyDownCleanup = undefined;
            if (this.inlineInput) {
                this.inlineInput = undefined;
            }
            return;
        }
        if (this.inlineInput === input) {
            return;
        }
        this.inlineInputKeyDownCleanup?.();
        this.inlineInput = input;
        const listener = (event: KeyboardEvent) => this.handleInlineKeyDown(event, input);
        input.addEventListener('keydown', listener, true);
        this.inlineInputKeyDownCleanup = () => input.removeEventListener('keydown', listener, true);
        const state = this.inlineEditor?.state;
        input.focus();
        if (state && state.selectionEnd > 0) {
            input.setSelectionRange(0, state.selectionEnd);
        } else {
            input.select();
        }
    };

    protected handleInlineKeyDown(event: KeyboardEvent, input: HTMLInputElement): void {
        event.stopPropagation();
        if (event.isComposing || event.keyCode === 229) {
            return;
        }
        if (event.key === 'Enter') {
            event.preventDefault();
            void this.finishInlineEdit('commit', input);
        } else if (event.key === 'Escape') {
            event.preventDefault();
            void this.finishInlineEdit('cancel');
        }
    }

    protected async handleInlineBlur(event: React.FocusEvent<HTMLInputElement>): Promise<void> {
        if (this.finishingInlineEdit) {
            return;
        }
        const state = this.inlineEditor?.state;
        if (!state) {
            return;
        }
        await this.finishInlineEdit('commit', event.currentTarget);
    }

    protected async finishInlineEdit(action: 'commit' | 'cancel', input?: HTMLInputElement): Promise<void> {
        if (this.finishingInlineEdit) {
            return;
        }
        const service = this.inlineEditor;
        const state = service?.state;
        if (!service || !state) {
            return;
        }
        this.finishingInlineEdit = true;
        try {
            if (action === 'cancel') {
                await service.cancel();
            } else {
                const value = input ? input.value : state.initialName;
                const error = await service.commit(value);
                if (error) {
                    void this.messageService.warn(error);
                    if (service.state) {
                        this.inlineInput?.focus();
                    }
                }
            }
        } finally {
            this.finishingInlineEdit = false;
        }
    }
}
