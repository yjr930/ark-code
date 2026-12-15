import { ElectronMainApplication, ElectronMainApplicationContribution } from '@theia/core/lib/electron-main/electron-main-application';
import { CHANNEL_UPDATE_RECENT_WORKSPACES } from '@theia/core/lib/electron-common/electron-api';
import URI from '@theia/core/lib/common/uri';
import { injectable } from '@theia/core/shared/inversify';
import { Menu, MenuItemConstructorOptions, app, ipcMain } from '@theia/electron/shared/electron';
import type { BrowserWindow, IpcMainEvent } from '@theia/electron/shared/electron';
import { statSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { WorkspaceWindowOpener } from './mac-title-bar-main-application';

/** Maximum number of workspaces listed in the dock submenu. */
export const MAX_RECENT_WORKSPACES = 10;
/** Title of the dock submenu when the renderer does not supply a category name. */
export const DEFAULT_CATEGORY_NAME = 'Recent Workspaces';
/** Label of the single disabled item used when the recent workspace list is empty. */
export const EMPTY_LIST_LABEL = 'No Recent Workspaces';

/**
 * Resolves file URIs to existing workspace directories.
 * Keeps the first occurrence of each path in input order up to {@link MAX_RECENT_WORKSPACES}.
 */
export function resolveRecentWorkspacePaths(workspaceUris: readonly string[]): string[] {
    const paths: string[] = [];
    if (!Array.isArray(workspaceUris)) {
        return paths;
    }
    const seen = new Set<string>();
    for (const workspaceUri of workspaceUris) {
        if (paths.length >= MAX_RECENT_WORKSPACES) {
            break;
        }
        const workspacePath = resolveExistingWorkspacePath(workspaceUri);
        if (!workspacePath || seen.has(workspacePath)) {
            continue;
        }
        seen.add(workspacePath);
        paths.push(workspacePath);
    }
    return paths;
}

/**
 * Builds the dock menu template with one submenu holding the recent workspaces.
 *
 * The function only depends on the filesystem, so unit tests can call it without a running
 * Electron application.
 */
export function buildRecentWorkspacesMenuTemplate(
    workspaceUris: readonly string[],
    categoryName: string,
    onSelect: (workspacePath: string) => void
): MenuItemConstructorOptions[] {
    const workspacePaths = resolveRecentWorkspacePaths(workspaceUris);
    const items: MenuItemConstructorOptions[] = workspacePaths.map((workspacePath, index) => ({
        id: `recent-workspace-${index}`,
        label: workspaceLabel(workspacePath),
        click: () => {
            if (isWorkspaceDirectory(workspacePath)) {
                onSelect(workspacePath);
            }
        },
    }));
    if (items.length === 0) {
        items.push({
            id: 'recent-workspace-empty',
            label: EMPTY_LIST_LABEL,
            enabled: false,
        });
    }
    return [{
        id: 'recent-workspaces',
        label: categoryLabel(categoryName),
        submenu: items,
    }];
}

function resolveExistingWorkspacePath(workspaceUri: unknown): string | undefined {
    if (typeof workspaceUri !== 'string' || workspaceUri.length === 0) {
        return undefined;
    }
    let workspacePath: string;
    try {
        const uri = new URI(workspaceUri);
        if (uri.scheme !== 'file') {
            return undefined;
        }
        const path = uri.path.fsPath();
        if (!path) {
            return undefined;
        }
        workspacePath = resolve(path);
    } catch {
        return undefined;
    }
    return isWorkspaceDirectory(workspacePath) ? workspacePath : undefined;
}

function isWorkspaceDirectory(workspacePath: string): boolean {
    try {
        return statSync(workspacePath).isDirectory();
    } catch {
        return false;
    }
}

function categoryLabel(categoryName: unknown): string {
    if (typeof categoryName !== 'string' || categoryName.trim().length === 0) {
        return DEFAULT_CATEGORY_NAME;
    }
    return categoryName;
}

/** Use the full directory path when it has no base name. */
function workspaceLabel(workspacePath: string): string {
    return basename(workspacePath) || workspacePath;
}

function asWorkspaceWindowOpener(application: ElectronMainApplication): WorkspaceWindowOpener | undefined {
    const candidate = application as Partial<WorkspaceWindowOpener>;
    if (typeof candidate.openWorkspaceWindow === 'function') {
        return candidate as WorkspaceWindowOpener;
    }
    return undefined;
}

/**
 * macOS dock menu listing the recent workspaces as a submenu of the dock tile.
 *
 * The renderer sends the list on the `UpdateRecentWorkspaces` channel, which the core main process
 * only handles on Windows for the jump list. This contribution handles the same channel to keep the
 * dock submenu in sync and opens the selected workspace in a new window.
 */
@injectable()
export class RecentWorkspacesDockMenu implements ElectronMainApplicationContribution {
    protected workspaceUris: string[] = [];
    protected categoryName: string = DEFAULT_CATEGORY_NAME;
    protected opener: WorkspaceWindowOpener | undefined;
    protected listening = false;

    onStart(application: ElectronMainApplication): void {
        if (process.platform !== 'darwin') {
            return;
        }
        if (!app.dock) {
            console.warn('[dock-menu] the dock API is unavailable, the recent workspaces menu is skipped');
            return;
        }
        this.opener = asWorkspaceWindowOpener(application);
        if (!this.opener) {
            console.warn('[dock-menu] the application cannot open workspace windows, the recent workspaces menu is skipped');
            return;
        }
        ipcMain.on(CHANNEL_UPDATE_RECENT_WORKSPACES, this.onRecentWorkspacesChanged);
        this.listening = true;
        this.rebuildMenu();
    }

    onStop(): void {
        if (!this.listening) {
            return;
        }
        ipcMain.removeListener(CHANNEL_UPDATE_RECENT_WORKSPACES, this.onRecentWorkspacesChanged);
        this.listening = false;
    }

    protected readonly onRecentWorkspacesChanged = (_event: IpcMainEvent, workspaceUris: unknown, categoryName: unknown): void => {
        this.workspaceUris = Array.isArray(workspaceUris) ? workspaceUris.filter((entry): entry is string => typeof entry === 'string') : [];
        this.categoryName = typeof categoryName === 'string' ? categoryName : DEFAULT_CATEGORY_NAME;
        this.rebuildMenu();
    };

    protected rebuildMenu(): void {
        const dock = app.dock;
        if (!dock) {
            return;
        }
        const template = buildRecentWorkspacesMenuTemplate(this.workspaceUris, this.categoryName, workspacePath => this.openWorkspace(workspacePath));
        dock.setMenu(Menu.buildFromTemplate(template));
        console.info(`[dock-menu] Recent Workspaces: ${resolveRecentWorkspacePaths(this.workspaceUris).length} entries`);
    }

    protected async openWorkspace(workspacePath: string): Promise<void> {
        const opener = this.opener;
        if (!opener) {
            console.warn(`[dock-menu] cannot open the workspace ${workspacePath}: no workspace window opener`);
            return;
        }
        try {
            const window: BrowserWindow = await opener.openWorkspaceWindow(workspacePath);
            app.focus({ steal: true });
            window.focus();
        } catch (error) {
            console.error(`[dock-menu] cannot open the workspace ${workspacePath}: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
}
