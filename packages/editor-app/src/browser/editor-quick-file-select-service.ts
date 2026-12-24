import { CancellationToken, QuickPicks } from '@theia/core/lib/common';
import { OS } from '@theia/core/lib/common/os';
import URI from '@theia/core/lib/common/uri';
import { inject, injectable } from '@theia/core/shared/inversify';
import { FileQuickPickItem, QuickFileSelectOptions, QuickFileSelectService } from '@theia/file-search/lib/browser/quick-file-select-service';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { FileStat } from '@theia/filesystem/lib/common/files';
import { hostPathToFileUri, normalizeRelativeHostPath, parseAbsoluteHostPath } from './absolute-path';
import { expandHomePath } from './home-path';
import { HomeDirectoryService } from './home-directory';

/**
 * Extends the file palette with absolute host paths, home-directory expansion and workspace-relative create entries.
 * Existing absolute files produce an open item, missing paths produce a create item and existing directories are skipped.
 */
@injectable()
export class EditorQuickFileSelectService extends QuickFileSelectService {
    @inject(FileService)
    protected readonly fileService: FileService;

    @inject(HomeDirectoryService)
    protected readonly homeDirectory: HomeDirectoryService;

    async getPicks(
        fileFilter = '',
        token = CancellationToken.None,
        options: QuickFileSelectOptions = { hideIgnoredFiles: true }
    ): Promise<QuickPicks> {
        const { filter } = this.splitFilterAndRange(fileFilter);
        const isWindows = OS.backend.isWindows;
        const expanded = expandHomePath(filter, await this.homeDirectory.path(), isWindows);
        if (!parseAbsoluteHostPath(expanded, isWindows)) {
            const picks = await super.getPicks(fileFilter, token, options);
            return this.appendWorkspaceCreateItem(picks, filter, token, options, isWindows);
        }
        const uri = hostPathToFileUri(expanded, isWindows);
        let stat: FileStat | undefined;
        try {
            if (await this.fileService.exists(uri)) {
                stat = await this.fileService.resolve(uri);
            }
        } catch (error) {
            this.messageService.error(`Unable to open '${filter}': ${this.errorMessage(error)}`);
            return [];
        }
        if (token.isCancellationRequested) {
            return [];
        }
        if (stat) {
            if (stat.isDirectory) {
                return [];
            }
            return [this.createOpenItem(uri, expanded, options)];
        }
        return [this.createCreateItem(uri, expanded, options)];
    }

    protected async appendWorkspaceCreateItem(
        picks: QuickPicks,
        filter: string,
        token: CancellationToken,
        options: QuickFileSelectOptions,
        isWindows: boolean
    ): Promise<QuickPicks> {
        const relativePath = normalizeRelativeHostPath(filter, isWindows);
        if (!relativePath) {
            return picks;
        }
        const root = this.workspaceService.tryGetRoots()[0];
        if (!root) {
            return picks;
        }
        if (token.isCancellationRequested) {
            return picks;
        }
        const rootResource = root.resource;
        const normalizedRoot = rootResource.normalizePath();
        const targetUri = rootResource.resolve(relativePath).normalizePath();
        if (normalizedRoot.path.toString() === targetUri.path.toString() || !normalizedRoot.path.isEqualOrParent(targetUri.path)) {
            return picks;
        }
        let stat: FileStat | undefined;
        try {
            if (await this.fileService.exists(targetUri)) {
                stat = await this.fileService.resolve(targetUri);
            }
        } catch (error) {
            this.messageService.error(`Unable to open '${filter}': ${this.errorMessage(error)}`);
            return picks;
        }
        if (token.isCancellationRequested) {
            return picks;
        }
        if (stat) {
            return picks;
        }
        const createItem = this.createCreateItem(targetUri, targetUri.path.fsPath(), options);
        if (filter.includes('/') || filter.includes('\\')) {
            return [createItem, ...picks];
        }
        return [...picks, createItem];
    }

    protected createOpenItem(uri: URI, absolutePath: string, options: QuickFileSelectOptions): FileQuickPickItem {
        const item: FileQuickPickItem = {
            label: this.fileName(uri, absolutePath),
            description: absolutePath,
            iconClasses: this.iconClasses(uri),
            uri
        };
        item.execute = () => this.selectItem(item, options);
        return item;
    }

    protected createCreateItem(uri: URI, absolutePath: string, options: QuickFileSelectOptions): FileQuickPickItem {
        const item: FileQuickPickItem = {
            label: `Create and open ${this.fileName(uri, absolutePath)}`,
            description: absolutePath,
            iconClasses: this.iconClasses(uri),
            uri
        };
        item.execute = () => {
            void this.createAndSelect(item, options);
        };
        return item;
    }

    protected async createAndSelect(item: FileQuickPickItem, options: QuickFileSelectOptions): Promise<void> {
        try {
            await this.fileService.createFile(item.uri);
        } catch (error) {
            let exists = false;
            try {
                exists = await this.fileService.exists(item.uri);
            } catch {
                exists = false;
            }
            if (!exists) {
                this.messageService.error(`Unable to create '${item.uri.path.fsPath()}': ${this.errorMessage(error)}`);
                return;
            }
            try {
                const stat = await this.fileService.resolve(item.uri);
                if (stat.isDirectory) {
                    this.messageService.error(`Unable to open '${item.uri.path.fsPath()}': the path is a directory.`);
                    return;
                }
            } catch (resolveError) {
                this.messageService.error(`Unable to open '${item.uri.path.fsPath()}': ${this.errorMessage(resolveError)}`);
                return;
            }
        }
        this.selectItem(item, options);
    }

    protected selectItem(item: FileQuickPickItem, options: QuickFileSelectOptions): void {
        if (!options.onSelect) {
            void this.openWithoutSelector(item.uri);
            return;
        }
        try {
            options.onSelect(item);
        } catch (error) {
            this.messageService.error(`Unable to open '${item.uri.path.fsPath()}': ${this.errorMessage(error)}`);
        }
    }

    protected async openWithoutSelector(uri: URI): Promise<void> {
        try {
            const opener = await this.openerService.getOpener(uri);
            await opener.open(uri);
        } catch (error) {
            this.messageService.error(`Unable to open '${uri.path.fsPath()}': ${this.errorMessage(error)}`);
        }
    }

    protected fileName(uri: URI, fallback: string): string {
        return this.labelProvider.getName(uri) || uri.path.base || fallback;
    }

    protected iconClasses(uri: URI): string[] {
        const icon = this.labelProvider.getIcon(uri).split(' ').filter(value => value.length > 0);
        if (icon.length > 0) {
            icon.push('file-icon');
        }
        return icon;
    }

    protected errorMessage(error: unknown): string {
        return error instanceof Error ? error.message : String(error);
    }
}
