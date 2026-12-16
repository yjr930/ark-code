import {
    Command,
    CommandContribution,
    CommandRegistry,
    MenuContribution,
    MenuModelRegistry,
    MessageService
} from '@theia/core/lib/common';
import URI from '@theia/core/lib/common/uri';
import { UriAwareCommandHandler } from '@theia/core/lib/common/uri-command-handler';
import { SelectionService } from '@theia/core/lib/common/selection-service';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { FileStat } from '@theia/filesystem/lib/common/files';
import { NavigatorContextMenu } from '@theia/navigator/lib/browser/navigator-contribution';
import { inject, injectable } from '@theia/core/shared/inversify';
import {
    WorkspaceCommands,
    WorkspaceRootUriAwareCommandHandler,
    WorkspaceService
} from '@theia/workspace/lib/browser';
import { WorkspaceDeleteHandler } from '@theia/workspace/lib/browser/workspace-delete-handler';
import { ExplorerInlineEditService } from './explorer-inline-edit';

export const ARK_NEW_SIBLING_FOLDER: Command = {
    id: 'arkcode.explorer.newSiblingFolder',
    label: 'New Folder (Same Level)',
    category: 'Explorer'
};

export const ARK_DELETE_FOLDER_CONTENTS: Command = {
    id: 'arkcode.explorer.deleteFolderContents',
    label: 'Delete All Files in Folder',
    category: 'Explorer'
};

/**
 * Routes Explorer create and rename actions to inline tree editing and adds folder-specific actions.
 */
@injectable()
export class ArkExplorerCommandContribution implements CommandContribution, MenuContribution {
    @inject(ExplorerInlineEditService)
    protected readonly inlineEditor: ExplorerInlineEditService;

    @inject(WorkspaceService)
    protected readonly workspaceService: WorkspaceService;

    @inject(SelectionService)
    protected readonly selectionService: SelectionService;

    @inject(FileService)
    protected readonly fileService: FileService;

    @inject(MessageService)
    protected readonly messageService: MessageService;

    @inject(WorkspaceDeleteHandler)
    protected readonly workspaceDeleteHandler: WorkspaceDeleteHandler;

    registerCommands(registry: CommandRegistry): void {
        const inlineAvailable = () => this.inlineEditor.canEditInline();
        registry.registerHandler(
            WorkspaceCommands.NEW_FILE.id,
            new WorkspaceRootUriAwareCommandHandler(this.workspaceService, this.selectionService, {
                execute: uri => this.inlineEditor.beginCreateFile(uri),
                isEnabled: inlineAvailable,
                isVisible: inlineAvailable
            })
        );
        registry.registerHandler(
            WorkspaceCommands.NEW_FOLDER.id,
            new WorkspaceRootUriAwareCommandHandler(this.workspaceService, this.selectionService, {
                execute: uri => this.inlineEditor.beginCreateFolder(uri),
                isEnabled: inlineAvailable,
                isVisible: inlineAvailable
            })
        );
        registry.registerHandler(
            WorkspaceCommands.FILE_RENAME.id,
            UriAwareCommandHandler.MultiSelect(this.selectionService, {
                execute: uris => this.inlineEditor.beginRename(uris[0]),
                isEnabled: uris => this.canRename(uris),
                isVisible: uris => this.canRename(uris)
            })
        );
        registry.registerCommand(ARK_NEW_SIBLING_FOLDER, UriAwareCommandHandler.MonoSelect(this.selectionService, {
            execute: uri => this.inlineEditor.beginCreateSiblingFolder(uri),
            isEnabled: uri => !this.isWorkspaceRoot(uri) && this.inlineEditor.canEditInline(),
            isVisible: uri => !this.isWorkspaceRoot(uri) && this.inlineEditor.canEditInline()
        }));
        registry.registerCommand(ARK_DELETE_FOLDER_CONTENTS, UriAwareCommandHandler.MonoSelect(this.selectionService, {
            execute: uri => this.deleteFolderContents(uri),
            isEnabled: uri => !this.isWorkspaceRoot(uri),
            isVisible: uri => !this.isWorkspaceRoot(uri)
        }));
        // Ark Code removes the built-in Explorer Duplicate action.
        registry.unregisterCommand(WorkspaceCommands.FILE_DUPLICATE.id);
    }

    registerMenus(menus: MenuModelRegistry): void {
        menus.registerMenuAction(NavigatorContextMenu.NAVIGATION, {
            commandId: ARK_NEW_SIBLING_FOLDER.id,
            when: 'explorerResourceIsFolder'
        });
        menus.registerMenuAction(NavigatorContextMenu.MODIFICATION, {
            commandId: ARK_DELETE_FOLDER_CONTENTS.id,
            when: 'explorerResourceIsFolder'
        });
        // Ark Code removes the built-in Explorer Duplicate action.
        menus.unregisterMenuAction(WorkspaceCommands.FILE_DUPLICATE.id, NavigatorContextMenu.MODIFICATION);
    }

    protected canRename(uris: URI[]): boolean {
        return uris.length === 1 && !this.isWorkspaceRoot(uris[0]) && this.inlineEditor.canEditInline();
    }

    protected isWorkspaceRoot(uri: URI): boolean {
        return this.workspaceService.tryGetRoots().some(root => root.resource.isEqual(uri));
    }

    protected async deleteFolderContents(uri: URI): Promise<void> {
        if (this.isWorkspaceRoot(uri)) {
            return;
        }
        let stat: FileStat;
        try {
            stat = await this.fileService.resolve(uri);
        } catch (error) {
            void this.messageService.error(this.errorMessage(error));
            return;
        }
        if (!stat.isDirectory) {
            return;
        }
        const children = stat.children ?? [];
        if (children.length === 0) {
            void this.messageService.info('Folder is empty.');
            return;
        }
        await this.workspaceDeleteHandler.execute(children.map(child => child.resource));
    }

    protected errorMessage(error: unknown): string {
        return error instanceof Error ? error.message : String(error);
    }
}
