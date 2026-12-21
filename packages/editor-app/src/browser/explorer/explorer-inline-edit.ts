import { Emitter, Event, MessageService } from '@theia/core/lib/common';
import URI from '@theia/core/lib/common/uri';
import { DirNode, FileStatNode } from '@theia/filesystem/lib/browser/file-tree/file-tree';
import { FileNavigatorModel } from '@theia/navigator/lib/browser';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { open, OpenerService } from '@theia/core/lib/browser';
import { TreeNode } from '@theia/core/lib/browser';
import { FileStat } from '@theia/filesystem/lib/common/files';
import { FileSystemUtils } from '@theia/filesystem/lib/common/filesystem-utils';
import { inject, injectable } from '@theia/core/shared/inversify';
import { WorkspaceService } from '@theia/workspace/lib/browser';
import { ArkFileNavigatorWidget } from './ark-file-navigator-widget';

export type ExplorerInlineEditKind = 'rename' | 'create-file' | 'create-folder';

export interface ExplorerInlineEditState {
    readonly kind: ExplorerInlineEditKind;
    readonly uri: URI;
    readonly parentUri: URI;
    readonly initialName: string;
    readonly selectionEnd: number;
    readonly createdPlaceholder: boolean;
}

/**
 * Holds the single active inline edit in the Explorer tree and applies the file system operations for it.
 */
@injectable()
export class ExplorerInlineEditService {
    @inject(FileService)
    protected readonly fileService: FileService;

    @inject(OpenerService)
    protected readonly openerService: OpenerService;

    @inject(WorkspaceService)
    protected readonly workspaceService: WorkspaceService;

    @inject(MessageService)
    protected readonly messageService: MessageService;

    protected currentState: ExplorerInlineEditState | undefined;
    protected widget: ArkFileNavigatorWidget | undefined;

    protected readonly onDidChangeEmitter = new Emitter<void>();
    readonly onDidChange: Event<void> = this.onDidChangeEmitter.event;

    get state(): ExplorerInlineEditState | undefined {
        return this.currentState;
    }

    get navigatorWidget(): ArkFileNavigatorWidget | undefined {
        return this.widget;
    }

    attachWidget(widget: ArkFileNavigatorWidget): void {
        this.widget = widget;
    }

    detachWidget(widget: ArkFileNavigatorWidget): void {
        if (this.widget === widget) {
            this.widget = undefined;
        }
    }

    canEditInline(): boolean {
        return !!this.widget;
    }

    async beginRename(uri: URI): Promise<void> {
        await this.cancel();
        const model = this.widget?.model;
        if (model) {
            let node = this.findNode(model, uri);
            if (!node || !TreeNode.isVisible(node)) {
                await model.revealFile(uri).catch(() => undefined);
                node = this.findNode(model, uri);
            }
        }
        this.setState({
            kind: 'rename',
            uri,
            parentUri: uri.parent,
            initialName: uri.path.base,
            selectionEnd: uri.path.name.length,
            createdPlaceholder: false
        });
    }

    async beginCreateFile(candidateUri: URI): Promise<void> {
        await this.beginCreateInCandidateDirectory(candidateUri, false);
    }

    async beginCreateFolder(candidateUri: URI): Promise<void> {
        await this.beginCreateInCandidateDirectory(candidateUri, true);
    }

    async beginCreateSiblingFolder(folderUri: URI): Promise<void> {
        if (this.isWorkspaceRoot(folderUri)) {
            return;
        }
        await this.cancel();
        const parentUri = folderUri.parent;
        const parentStat = await this.resolveDirectory(parentUri);
        if (!parentStat) {
            return;
        }
        await this.createPlaceholder(parentUri, parentStat, true);
    }

    async commit(value: string): Promise<string | undefined> {
        const state = this.currentState;
        if (!state) {
            return undefined;
        }
        const validationError = await this.validateName(value, state);
        if (validationError) {
            return validationError;
        }
        const unchangedName = value === state.initialName;
        if (unchangedName) {
            this.setState(undefined);
            if (state.kind === 'create-file') {
                await this.openFile(state.uri);
            }
            return undefined;
        }
        const targetUri = state.parentUri.resolve(value);
        try {
            await this.fileService.move(state.uri, targetUri);
        } catch (error) {
            return this.errorMessage(error);
        }
        this.setState(undefined);
        if (state.kind === 'create-file') {
            await this.openFile(targetUri);
        }
        return undefined;
    }

    async cancel(): Promise<void> {
        const state = this.currentState;
        if (!state) {
            return;
        }
        this.setState(undefined);
        if (state.createdPlaceholder) {
            try {
                await this.fileService.delete(state.uri, { recursive: state.kind === 'create-folder', useTrash: false });
            } catch {
                // Ignore cleanup errors for placeholders that already disappeared.
            }
        }
    }

    protected async beginCreateInCandidateDirectory(candidateUri: URI, isDirectory: boolean): Promise<void> {
        await this.cancel();
        const parentStat = await this.resolveParentDirectory(candidateUri);
        if (!parentStat) {
            return;
        }
        await this.createPlaceholder(parentStat.resource, parentStat, isDirectory);
    }

    protected async resolveParentDirectory(candidate: URI): Promise<FileStat | undefined> {
        let stat: FileStat | undefined;
        try {
            stat = await this.fileService.resolve(candidate);
        } catch {
            stat = undefined;
        }
        if (stat && stat.isDirectory) {
            return stat;
        }
        if (stat && stat.isFile) {
            const parent = await this.resolveDirectory(candidate.parent);
            if (parent) {
                return parent;
            }
        }
        return this.resolveFirstWorkspaceRoot();
    }

    protected async resolveDirectory(uri: URI): Promise<FileStat | undefined> {
        try {
            const stat = await this.fileService.resolve(uri);
            return stat.isDirectory ? stat : undefined;
        } catch {
            return undefined;
        }
    }

    protected async resolveFirstWorkspaceRoot(): Promise<FileStat | undefined> {
        const root = this.workspaceService.tryGetRoots()[0];
        if (!root) {
            return undefined;
        }
        const resolved = await this.resolveDirectory(root.resource);
        return resolved ?? (root.isDirectory ? root : undefined);
    }

    protected async createPlaceholder(parentUri: URI, parentStat: FileStat, isDirectory: boolean): Promise<void> {
        const baseUri = parentUri.resolve(isDirectory ? 'Untitled' : 'Untitled.txt');
        const newUri = FileSystemUtils.generateUniqueResourceURI(parentStat, baseUri, isDirectory);
        try {
            if (isDirectory) {
                await this.fileService.createFolder(newUri);
            } else {
                await this.fileService.create(newUri);
            }
        } catch (error) {
            this.messageService.error(this.errorMessage(error));
            return;
        }
        const model = this.widget?.model;
        if (model) {
            let parentNode = this.findDirNode(model, parentUri);
            if (!parentNode || !TreeNode.isVisible(parentNode)) {
                await model.revealFile(parentUri).catch(() => undefined);
                parentNode = this.findDirNode(model, parentUri) ?? parentNode;
            }
            if (parentNode) {
                if (!parentNode.expanded) {
                    await model.expandNode(parentNode);
                    parentNode = this.findDirNode(model, parentUri) ?? parentNode;
                }
                if (!this.findNode(model, newUri)) {
                    await model.refresh(parentNode);
                }
            }
            await this.waitForNode(model, newUri);
        }
        this.setState({
            kind: isDirectory ? 'create-folder' : 'create-file',
            uri: newUri,
            parentUri,
            initialName: newUri.path.base,
            selectionEnd: newUri.path.name.length,
            createdPlaceholder: true
        });
    }

    protected async waitForNode(model: FileNavigatorModel, uri: URI): Promise<TreeNode | undefined> {
        let node = this.findNode(model, uri);
        if (node) {
            return node;
        }
        const deadline = Date.now() + 3000;
        while (Date.now() < deadline) {
            await new Promise<void>(resolve => setTimeout(resolve, 50));
            node = this.findNode(model, uri);
            if (node) {
                return node;
            }
        }
        return undefined;
    }

    protected findNode(model: FileNavigatorModel, uri: URI): TreeNode | undefined {
        for (const node of model.getNodesByUri(uri)) {
            if (FileStatNode.is(node) && node.uri.isEqual(uri)) {
                return node;
            }
        }
        return undefined;
    }

    protected findDirNode(model: FileNavigatorModel, uri: URI): DirNode | undefined {
        for (const node of model.getNodesByUri(uri)) {
            if (DirNode.is(node) && node.uri.isEqual(uri)) {
                return node;
            }
        }
        return undefined;
    }

    protected async validateName(value: string, state: ExplorerInlineEditState): Promise<string | undefined> {
        if (!value || value === '.' || value === '..') {
            return 'Please provide a valid file or folder name.';
        }
        if (value.includes('/') || value.includes('\\') || value.includes('\0')) {
            return 'The name cannot contain path separators or null characters.';
        }
        if (value.trim() !== value) {
            return 'The name cannot start or end with whitespace.';
        }
        const targetUri = state.parentUri.resolve(value);
        if (!targetUri.isEqual(state.uri)) {
            try {
                if (await this.fileService.exists(targetUri)) {
                    return `A file or folder named '${value}' already exists at this location.`;
                }
            } catch (error) {
                return this.errorMessage(error);
            }
        }
        return undefined;
    }

    protected isWorkspaceRoot(uri: URI): boolean {
        return this.workspaceService.tryGetRoots().some(root => root.resource.isEqual(uri));
    }

    protected async openFile(uri: URI): Promise<void> {
        try {
            await open(this.openerService, uri);
        } catch (error) {
            this.messageService.error(this.errorMessage(error));
        }
    }

    protected setState(state: ExplorerInlineEditState | undefined): void {
        this.currentState = state;
        this.onDidChangeEmitter.fire();
    }

    protected errorMessage(error: unknown): string {
        return error instanceof Error ? error.message : String(error);
    }
}
