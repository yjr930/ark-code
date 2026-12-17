import { ElectronMainApplication, ElectronMainApplicationContribution } from '@theia/core/lib/electron-main/electron-main-application';
import { CHANNEL_UPDATE_RECENT_WORKSPACES } from '@theia/core/lib/electron-common/electron-api';
import { injectable } from '@theia/core/shared/inversify';
import { app, ipcMain } from '@theia/electron/shared/electron';
import type { IpcMainEvent, JumpListCategory, JumpListItem } from '@theia/electron/shared/electron';
import { basename } from 'node:path';
import { NEW_WINDOW_ARGUMENT } from './ark-main-application';
import { DEFAULT_CATEGORY_NAME, resolveRecentWorkspacePaths } from './recent-workspaces-dock-menu';
import { getWindowsTaskbarIdentity } from './windows-taskbar';

/** Title of the task that opens an empty window. */
export const NEW_WINDOW_TITLE = 'New Window';
/** Maximum length of the title and description attributes of a jump list task. */
export const MAX_JUMP_LIST_ATTRIBUTE_LENGTH = 255;

/** Launch and icon settings for jump list tasks. */
export interface WindowsJumpListLaunchOptions {
    /** Whether the application runs from an installed package. */
    isPackaged: boolean;
    /** Application directory reported by `app.getAppPath()`. */
    appPath: string;
    iconPath?: string;
}

/** Quotes a path so that Windows keeps spaces in one argument. */
function quotePath(path: string): string {
    return `"${path}"`;
}

/**
 * Builds the arguments of the task that opens an empty window.
 *
 * The new window argument makes the launch open an empty window. A launch without arguments takes the
 * start path that restores the recent workspace instead.
 */
export function buildNewWindowArgs(options: WindowsJumpListLaunchOptions): string {
    return options.isPackaged ? NEW_WINDOW_ARGUMENT : `${quotePath(options.appPath)} ${NEW_WINDOW_ARGUMENT}`;
}

/** Builds the arguments of the task that opens the given workspace directory. */
export function buildWorkspaceArgs(workspacePath: string, options: WindowsJumpListLaunchOptions): string {
    const quotedWorkspace = quotePath(workspacePath);
    return options.isPackaged ? quotedWorkspace : `${quotePath(options.appPath)} ${quotedWorkspace}`;
}

function categoryLabel(categoryName: unknown): string {
    if (typeof categoryName !== 'string' || categoryName.trim().length === 0) {
        return DEFAULT_CATEGORY_NAME;
    }
    return categoryName;
}

/** Uses the full directory path when it has no base name. */
function workspaceTitle(workspacePath: string): string {
    return basename(workspacePath) || workspacePath;
}

function buildTask(workspacePath: string | undefined, options: WindowsJumpListLaunchOptions): JumpListItem {
    const title = workspacePath ? workspaceTitle(workspacePath) : NEW_WINDOW_TITLE;
    const args = workspacePath ? buildWorkspaceArgs(workspacePath, options) : buildNewWindowArgs(options);
    const item: JumpListItem = {
        type: 'task',
        title: title.substring(0, MAX_JUMP_LIST_ATTRIBUTE_LENGTH),
        program: process.execPath,
        iconPath: options.iconPath ?? process.execPath,
        iconIndex: 0,
    };
    if (workspacePath) {
        item.description = workspacePath.substring(0, MAX_JUMP_LIST_ATTRIBUTE_LENGTH);
    }
    if (args.length > 0) {
        item.args = args;
    }
    return item;
}

/**
 * Builds the Windows jump list with the new window task and the recent workspaces category.
 *
 * The function only depends on the filesystem, so unit tests can call it without a running
 * Electron application.
 */
export function buildWindowsJumpList(
    workspaceUris: readonly string[],
    categoryName: string,
    options: WindowsJumpListLaunchOptions,
    removedItems: readonly JumpListItem[] = []
): JumpListCategory[] {
    const workspacePaths = resolveRecentWorkspacePaths(workspaceUris);
    const removedArgs = new Set(removedItems.map(item => item.args).filter((args): args is string => typeof args === 'string'));
    const recentItems: JumpListItem[] = [];
    for (const workspacePath of workspacePaths) {
        const item = buildTask(workspacePath, options);
        // Windows hides a custom category entirely when one of its items was removed by the user.
        if (item.args !== undefined && removedArgs.has(item.args)) {
            continue;
        }
        recentItems.push(item);
    }
    const categories: JumpListCategory[] = [{ type: 'tasks', items: [buildTask(undefined, options)] }];
    if (recentItems.length > 0) {
        categories.push({ type: 'custom', name: categoryLabel(categoryName), items: recentItems });
    }
    return categories;
}

function trySetJumpList(categories: JumpListCategory[]): boolean {
    try {
        const result = app.setJumpList(categories);
        if (result === 'ok') {
            return true;
        }
        console.warn('[jump-list] cannot set the Windows jump list:', result);
    } catch (error) {
        console.warn('[jump-list] cannot set the Windows jump list:', error);
    }
    return false;
}

/**
 * Windows jump list listing the recent workspaces and a task for a new window.
 *
 * The renderer sends the list on the `UpdateRecentWorkspaces` channel. The core Theia main process
 * also listens to this channel on Windows and overwrites the jump list, so this contribution removes
 * the existing listeners before adding its own. The contribution applies the jump list in a deferred
 * callback, so its call is the final one when contributions start in a different order.
 */
@injectable()
export class WindowsJumpListContribution implements ElectronMainApplicationContribution {
    protected workspaceUris: string[] = [];
    protected categoryName: string = DEFAULT_CATEGORY_NAME;
    protected listening = false;

    onStart(_application: ElectronMainApplication): void {
        if (process.platform !== 'win32') {
            return;
        }
        ipcMain.removeAllListeners(CHANNEL_UPDATE_RECENT_WORKSPACES);
        ipcMain.on(CHANNEL_UPDATE_RECENT_WORKSPACES, this.onRecentWorkspacesChanged);
        this.listening = true;
        this.applyJumpList();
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
        this.applyJumpList();
    };

    protected applyJumpList(): void {
        setImmediate(() => {
            if (!this.listening) {
                return;
            }
            const options: WindowsJumpListLaunchOptions = {
                isPackaged: app.isPackaged,
                appPath: app.getAppPath(),
                iconPath: getWindowsTaskbarIdentity().iconPath,
            };
            let removedItems: JumpListItem[] | undefined;
            try {
                removedItems = app.getJumpListSettings().removedItems;
            } catch (error) {
                console.warn('[jump-list] cannot read removed items, skipping recent workspaces:', error);
            }
            const categories = buildWindowsJumpList(removedItems ? this.workspaceUris : [], this.categoryName, options, removedItems);
            // Windows privacy settings can block custom categories while still allowing tasks.
            if (!trySetJumpList(categories) && categories.length > 1) {
                trySetJumpList(categories.filter(category => category.type === 'tasks'));
            }
        });
    }
}
