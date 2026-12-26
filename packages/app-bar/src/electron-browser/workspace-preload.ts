import { CLIPBOARD_WRITE_CHANNEL } from '../common/clipboard';
import type { ClipboardWriteRequest } from '../common/clipboard';
import { LIGHT_REMOTE_CHANNEL } from '../common/light-remote';
import { IDE_METRICS_CHANNEL } from '../common/ide-metrics';
import { WORKSPACE_CHANNEL, WORKSPACE_DORMANT, WORKSPACE_UPDATE, WorkspacePages, WorkspaceRequest, WorkspaceUpdate } from '../common/workspace-pages';

function isDirectories(value: unknown): value is string[] {
    return Array.isArray(value) && value.every(directory => typeof directory === 'string');
}

function readUpdate(value: unknown): WorkspaceUpdate | undefined {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return undefined;
    }
    const { directories, active, refreshIcons } = value as Partial<WorkspaceUpdate>;
    if (!isDirectories(directories) || typeof active !== 'boolean'
        || (refreshIcons !== undefined && typeof refreshIcons !== 'boolean')) {
        return undefined;
    }
    return refreshIcons === undefined ? { directories, active } : { directories, active, refreshIcons };
}

export function preload(): void {
    if (process.isMainFrame) {
        const { contextBridge, ipcRenderer }: typeof import('electron') = require('electron');
        contextBridge.exposeInMainWorld('arkIdeMetrics', {
            read: async () => {
                try {
                    return await ipcRenderer.invoke(IDE_METRICS_CHANNEL);
                } catch {
                    return undefined;
                }
            }
        });
        contextBridge.exposeInMainWorld('arkClipboard', {
            write: async (request: ClipboardWriteRequest) => {
                try {
                    return (await ipcRenderer.invoke(CLIPBOARD_WRITE_CHANNEL, request)) === true;
                } catch {
                    return false;
                }
            }
        });
    }

    const url = new URL(window.location.href);
    const port = url.searchParams.get('port');
    if (!process.isMainFrame || url.protocol !== 'file:' || url.host || !url.pathname.endsWith('/index.html')
        || !port || !/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
        return;
    }

    const { contextBridge, ipcRenderer, webFrame }: typeof import('electron') = require('electron');
    if (!url.searchParams.has('localPort')) {
        contextBridge.exposeInMainWorld('arkLightRemote', {
            open: async (alias: string) => (await ipcRenderer.invoke(LIGHT_REMOTE_CHANNEL, alias)) === true
        });
    }
    // Main-frame only. Keep this signal private to the bridge, separate from the page API.
    ipcRenderer.on(WORKSPACE_DORMANT, () => {
        if (!document.hasFocus()) {
            webFrame.clearCache();
        }
    });
    const invoke = (request: WorkspaceRequest): Promise<unknown> => ipcRenderer.invoke(WORKSPACE_CHANNEL, request);
    const api: WorkspacePages = {
        async join(directory, remoteDirectories) {
            const directories = await invoke({ type: 'join', directory, remoteDirectories });
            if (!isDirectories(directories)) {
                throw new TypeError('Invalid workspace directory list');
            }
            return directories;
        },
        open: async directory => (await invoke({ type: 'open', directory })) === true,
        close: async (directory, next) => (await invoke({ type: 'close', directory, next })) === true,
        move: async (directory, before) => (await invoke({ type: 'move', directory, before })) === true,
        icons: async () => (await invoke({ type: 'icons' })) === true,
        onUpdate(handler) {
            const listener = (_event: Electron.IpcRendererEvent, value: unknown): void => {
                const update = readUpdate(value);
                if (update) {
                    handler(update);
                }
            };
            ipcRenderer.on(WORKSPACE_UPDATE, listener);
            return () => {
                ipcRenderer.removeListener(WORKSPACE_UPDATE, listener);
            };
        }
    };
    contextBridge.exposeInMainWorld('arkWorkspacePages', api);
}
