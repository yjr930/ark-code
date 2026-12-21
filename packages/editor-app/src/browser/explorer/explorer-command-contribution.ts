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
import { ApplicationShell, CommonCommands, FrontendApplicationContribution } from '@theia/core/lib/browser';
import { ClipboardService } from '@theia/core/lib/browser/clipboard-service';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { FileStat } from '@theia/filesystem/lib/common/files';
import { FileNavigatorCommands } from '@theia/navigator/lib/browser/file-navigator-commands';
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

export const ARK_EXPLORER_CUT: Command = {
    id: 'arkcode.explorer.cut',
    label: 'Cut',
    category: 'Explorer'
};

export const ARK_EXPLORER_COPY: Command = {
    id: 'arkcode.explorer.copy',
    label: 'Copy',
    category: 'Explorer'
};

export const ARK_EXPLORER_PASTE: Command = {
    id: 'arkcode.explorer.paste',
    label: 'Paste',
    category: 'Explorer'
};

export const ARK_ROOT_NEW_FILE: Command = {
    id: 'arkcode.explorer.root.newFile',
    label: 'New File...',
    category: 'Explorer'
};

export const ARK_ROOT_NEW_FOLDER: Command = {
    id: 'arkcode.explorer.root.newFolder',
    label: 'New Folder...',
    category: 'Explorer'
};

export const ARK_ROOT_PASTE: Command = {
    id: 'arkcode.explorer.root.paste',
    label: 'Paste',
    category: 'Explorer'
};

export const ARK_ROOT_REFRESH: Command = {
    id: 'arkcode.explorer.root.refresh',
    label: 'Refresh',
    category: 'Explorer'
};

export const ARK_ROOT_COPY_PATH: Command = {
    id: 'arkcode.explorer.root.copyPath',
    label: 'Copy Path',
    category: 'Explorer'
};

/**
 * Routes Explorer create and rename actions to inline tree editing and adds folder-specific actions.
 */
@injectable()
export class ArkExplorerCommandContribution implements CommandContribution, MenuContribution, FrontendApplicationContribution {
    @inject(ExplorerInlineEditService)
    protected readonly inlineEditor: ExplorerInlineEditService;

    @inject(CommandRegistry)
    protected readonly commandRegistry: CommandRegistry;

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

    @inject(ApplicationShell)
    protected readonly shell: ApplicationShell;

    @inject(ClipboardService)
    protected readonly clipboardService: ClipboardService;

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
        registry.registerCommand(ARK_EXPLORER_CUT, {
            execute: () => this.inlineEditor.navigatorWidget?.cutSelection(),
            isEnabled: () => {
                const widget = this.inlineEditor.navigatorWidget;
                return !!widget && widget.canCutSelection();
            },
            isVisible: () => !!this.inlineEditor.navigatorWidget
        });
        registry.registerCommand(ARK_EXPLORER_COPY, {
            execute: () => this.inlineEditor.navigatorWidget?.copySelection(),
            isEnabled: () => {
                const widget = this.inlineEditor.navigatorWidget;
                return !!widget && widget.canCopySelection();
            },
            isVisible: () => !!this.inlineEditor.navigatorWidget
        });
        registry.registerCommand(ARK_EXPLORER_PASTE, {
            execute: () => this.inlineEditor.navigatorWidget?.pasteSelection(),
            isEnabled: () => {
                const widget = this.inlineEditor.navigatorWidget;
                return !!widget && widget.canPasteSelection();
            },
            isVisible: () => !!this.inlineEditor.navigatorWidget
        });
        registry.registerCommand(ARK_ROOT_NEW_FILE, {
            execute: () => {
                const uri = this.firstWorkspaceRootUri();
                if (uri) {
                    return this.inlineEditor.beginCreateFile(uri);
                }
                return undefined;
            },
            isEnabled: () => this.firstWorkspaceRootUri() !== undefined && this.inlineEditor.canEditInline(),
            isVisible: () => this.firstWorkspaceRootUri() !== undefined && this.inlineEditor.canEditInline()
        });
        registry.registerCommand(ARK_ROOT_NEW_FOLDER, {
            execute: () => {
                const uri = this.firstWorkspaceRootUri();
                if (uri) {
                    return this.inlineEditor.beginCreateFolder(uri);
                }
                return undefined;
            },
            isEnabled: () => this.firstWorkspaceRootUri() !== undefined && this.inlineEditor.canEditInline(),
            isVisible: () => this.firstWorkspaceRootUri() !== undefined && this.inlineEditor.canEditInline()
        });
        registry.registerCommand(ARK_ROOT_PASTE, {
            execute: () => this.inlineEditor.navigatorWidget?.pasteIntoRoot(),
            isEnabled: () => {
                const widget = this.inlineEditor.navigatorWidget;
                return !!widget && widget.canPasteIntoRoot();
            },
            isVisible: () => {
                const widget = this.inlineEditor.navigatorWidget;
                return !!widget && widget.canPasteIntoRoot();
            }
        });
        registry.registerCommand(ARK_ROOT_REFRESH, {
            execute: () => this.inlineEditor.navigatorWidget?.model.refresh(),
            isEnabled: () => !!this.inlineEditor.navigatorWidget,
            isVisible: () => !!this.inlineEditor.navigatorWidget
        });
        registry.registerCommand(ARK_ROOT_COPY_PATH, {
            execute: () => {
                const uri = this.firstWorkspaceRootUri();
                if (uri) {
                    return this.clipboardService.writeText(uri.path.fsPath());
                }
                return undefined;
            },
            isEnabled: () => this.firstWorkspaceRootUri() !== undefined,
            isVisible: () => this.firstWorkspaceRootUri() !== undefined
        });
        // Ark Code removes the built-in Explorer Duplicate action.
        registry.unregisterCommand(WorkspaceCommands.FILE_DUPLICATE.id);
    }

    onStart(): void {
        // Register after all CommandContribution registrations so these handlers take top priority over NavigatorContribution paste handling.
        this.commandRegistry.registerHandler(CommonCommands.CUT.id, {
            execute: () => this.inlineEditor.navigatorWidget?.cutSelection(),
            isEnabled: () => this.canHandleClipboardCommand('cut')
        });
        this.commandRegistry.registerHandler(CommonCommands.COPY.id, {
            execute: () => this.inlineEditor.navigatorWidget?.copySelection(),
            isEnabled: () => this.canHandleClipboardCommand('copy')
        });
        this.commandRegistry.registerHandler(CommonCommands.PASTE.id, {
            execute: () => this.inlineEditor.navigatorWidget?.pasteSelection(),
            isEnabled: () => this.canHandleClipboardCommand('paste')
        });
    }

    registerMenus(menus: MenuModelRegistry): void {
        menus.unregisterMenuAction(WorkspaceCommands.NEW_FILE.id, NavigatorContextMenu.NAVIGATION);
        menus.unregisterMenuAction(WorkspaceCommands.NEW_FOLDER.id, NavigatorContextMenu.NAVIGATION);
        menus.registerMenuAction(NavigatorContextMenu.NAVIGATION, {
            commandId: WorkspaceCommands.NEW_FILE.id,
            when: 'explorerResourceIsFolder || arkcodeExplorerIsRoot'
        });
        menus.registerMenuAction(NavigatorContextMenu.NAVIGATION, {
            commandId: WorkspaceCommands.NEW_FOLDER.id,
            when: 'explorerResourceIsFolder || arkcodeExplorerIsRoot'
        });
        menus.registerMenuAction(NavigatorContextMenu.NAVIGATION, {
            commandId: FileNavigatorCommands.REFRESH_NAVIGATOR.id,
            label: 'Refresh',
            when: 'explorerResourceIsFolder || arkcodeExplorerIsRoot'
        });
        menus.registerMenuAction(NavigatorContextMenu.NAVIGATION, {
            commandId: ARK_NEW_SIBLING_FOLDER.id,
            when: 'explorerResourceIsFolder'
        });
        menus.unregisterMenuAction(CommonCommands.COPY.id, NavigatorContextMenu.CLIPBOARD);
        menus.unregisterMenuAction(CommonCommands.PASTE.id, NavigatorContextMenu.CLIPBOARD);
        menus.registerMenuAction(NavigatorContextMenu.CLIPBOARD, {
            commandId: ARK_EXPLORER_CUT.id,
            order: '0',
            when: '!arkcodeExplorerIsRoot'
        });
        menus.registerMenuAction(NavigatorContextMenu.CLIPBOARD, {
            commandId: ARK_EXPLORER_COPY.id,
            order: 'a',
            when: '!arkcodeExplorerIsRoot'
        });
        menus.registerMenuAction(NavigatorContextMenu.CLIPBOARD, {
            commandId: ARK_EXPLORER_PASTE.id,
            order: 'b'
        });
        menus.registerMenuAction(NavigatorContextMenu.MODIFICATION, {
            commandId: ARK_DELETE_FOLDER_CONTENTS.id,
            when: 'explorerResourceIsFolder'
        });
        // Ark Code removes the built-in Explorer Duplicate action.
        menus.unregisterMenuAction(WorkspaceCommands.FILE_DUPLICATE.id, NavigatorContextMenu.MODIFICATION);
        const containerRootMenuPath = ['explorer-view-container-context-menu', '0_root'];
        menus.registerMenuAction(containerRootMenuPath, {
            commandId: ARK_ROOT_NEW_FILE.id,
            order: '0'
        });
        menus.registerMenuAction(containerRootMenuPath, {
            commandId: ARK_ROOT_NEW_FOLDER.id,
            order: '1'
        });
        menus.registerMenuAction(containerRootMenuPath, {
            commandId: ARK_ROOT_PASTE.id,
            order: '2'
        });
        menus.registerMenuAction(containerRootMenuPath, {
            commandId: ARK_ROOT_REFRESH.id,
            order: '3'
        });
        menus.registerMenuAction(containerRootMenuPath, {
            commandId: ARK_ROOT_COPY_PATH.id,
            order: '4'
        });
    }

    protected firstWorkspaceRootUri(): URI | undefined {
        return this.workspaceService.tryGetRoots()[0]?.resource;
    }

    protected canHandleClipboardCommand(action: 'cut' | 'copy' | 'paste'): boolean {
        if (this.isTextOrEditorTarget()) {
            return false;
        }
        const widget = this.inlineEditor.navigatorWidget;
        if (!widget) {
            return false;
        }
        const active = document.activeElement;
        const focused = (!!active && widget.node.contains(active)) || this.shell.currentWidget === widget;
        if (!focused) {
            return false;
        }
        if (action === 'cut') {
            return widget.canCutSelection();
        }
        if (action === 'copy') {
            return widget.canCopySelection();
        }
        return widget.canPasteSelection();
    }

    protected isTextOrEditorTarget(): boolean {
        const active = document.activeElement;
        if (!active) {
            return false;
        }
        if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
            return true;
        }
        if (active instanceof HTMLElement && active.isContentEditable) {
            return true;
        }
        return active.closest(
            '[contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"], .monaco-editor, .cm-editor, .xterm'
        ) !== null;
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
