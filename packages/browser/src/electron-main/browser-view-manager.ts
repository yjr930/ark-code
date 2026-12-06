import { BrowserWindow, DownloadItem, Menu, Session, WebContents, WebContentsView, session } from '@theia/electron/shared/electron';
import { ElectronMainApplication, ElectronMainApplicationContribution } from '@theia/core/lib/electron-main/electron-main-application';
import { injectable } from '@theia/core/shared/inversify';
import {
    BrowserClient,
    BrowserDownload,
    BrowserService,
    BrowserState,
    BrowserTab,
    BrowserViewportBounds,
} from '../common/browser-protocol';

interface BrowserTabState {
    model: BrowserTab;
    view: WebContentsView;
}

@injectable()
export class BrowserViewManager implements BrowserService, ElectronMainApplicationContribution {
    protected readonly tabs = new Map<string, BrowserTabState>();
    protected readonly downloads = new Map<string, BrowserDownload>();
    protected activeTabId: string | undefined;
    protected client: BrowserClient | undefined;
    protected parentWindow: BrowserWindow | undefined;
    protected browserSession: Session;
    protected bounds: BrowserViewportBounds = { x: 0, y: 0, width: 0, height: 0 };
    protected visible = false;
    protected nextTabId = 1;
    protected nextDownloadId = 1;

    onStart(_application: ElectronMainApplication): void {
        // The visible menu bar belongs to the renderer; a native menu would show a second, stale copy.
        Menu.setApplicationMenu(null);
        this.browserSession = session.fromPartition('persist:arkcode-browser');
        this.browserSession.on('will-download', (_event, item) => this.trackDownload(item));
    }

    onStop(): void {
        this.destroyTabs();
    }

    setClient(client: BrowserClient | undefined): void {
        this.client = client;
        this.notifyStateChanged();
    }

    async getState(): Promise<BrowserState> {
        return this.snapshot();
    }

    async createTab(url = 'https://www.bing.com/'): Promise<BrowserState> {
        const parentWindow = this.resolveParentWindow();
        const id = `browser-tab-${this.nextTabId++}`;
        const view = new WebContentsView({
            webPreferences: {
                partition: 'persist:arkcode-browser',
                sandbox: true,
                contextIsolation: true,
                nodeIntegration: false,
                webSecurity: true,
            },
        });
        const model: BrowserTab = {
            id,
            title: 'New Tab',
            url,
            isLoading: true,
            canGoBack: false,
            canGoForward: false,
            isAudible: false,
            isMuted: false,
        };
        const tab = { model, view };
        this.tabs.set(id, tab);
        parentWindow.contentView.addChildView(view);
        this.configureTab(tab);
        this.activeTabId = id;
        this.updateVisibility();
        this.applyBounds();
        this.notifyStateChanged();
        await view.webContents.loadURL(url);
        return this.snapshot();
    }

    async closeTab(tabId: string): Promise<BrowserState> {
        const tab = this.tabs.get(tabId);
        if (!tab) {
            return this.snapshot();
        }
        const ids = Array.from(this.tabs.keys());
        const index = ids.indexOf(tabId);
        this.tabs.delete(tabId);
        this.detachAndDestroy(tab.view);
        if (this.activeTabId === tabId) {
            const nextId = ids[index + 1] ?? ids[index - 1];
            this.activeTabId = nextId && this.tabs.has(nextId) ? nextId : undefined;
        }
        if (this.tabs.size === 0 && this.visible) {
            return this.createTab();
        }
        this.updateVisibility();
        this.notifyStateChanged();
        return this.snapshot();
    }

    async activateTab(tabId: string): Promise<BrowserState> {
        if (this.tabs.has(tabId)) {
            this.activeTabId = tabId;
            this.updateVisibility();
            this.notifyStateChanged();
        }
        return this.snapshot();
    }

    async navigate(tabId: string, url: string): Promise<BrowserState> {
        const tab = this.requireTab(tabId);
        await tab.view.webContents.loadURL(url);
        return this.snapshot();
    }

    async goBack(tabId: string): Promise<BrowserState> {
        const contents = this.requireTab(tabId).view.webContents;
        if (contents.navigationHistory.canGoBack()) {
            contents.navigationHistory.goBack();
        }
        return this.snapshot();
    }

    async goForward(tabId: string): Promise<BrowserState> {
        const contents = this.requireTab(tabId).view.webContents;
        if (contents.navigationHistory.canGoForward()) {
            contents.navigationHistory.goForward();
        }
        return this.snapshot();
    }

    async reload(tabId: string): Promise<BrowserState> {
        this.requireTab(tabId).view.webContents.reload();
        return this.snapshot();
    }

    async stop(tabId: string): Promise<BrowserState> {
        this.requireTab(tabId).view.webContents.stop();
        return this.snapshot();
    }

    async setMuted(tabId: string, muted: boolean): Promise<BrowserState> {
        const tab = this.requireTab(tabId);
        tab.view.webContents.setAudioMuted(muted);
        tab.model.isMuted = muted;
        this.notifyStateChanged();
        return this.snapshot();
    }

    async setZoomFactor(tabId: string, factor: number): Promise<void> {
        this.requireTab(tabId).view.webContents.setZoomFactor(factor);
    }

    async openDevTools(tabId: string): Promise<void> {
        this.requireTab(tabId).view.webContents.openDevTools({ mode: 'detach' });
    }

    async setBounds(bounds: BrowserViewportBounds): Promise<void> {
        this.bounds = {
            x: Math.max(0, Math.round(bounds.x)),
            y: Math.max(0, Math.round(bounds.y)),
            width: Math.max(0, Math.round(bounds.width)),
            height: Math.max(0, Math.round(bounds.height)),
        };
        this.applyBounds();
    }

    async setVisible(visible: boolean): Promise<BrowserState> {
        this.visible = visible;
        if (visible && this.tabs.size === 0) {
            return this.createTab();
        }
        this.updateVisibility();
        this.notifyStateChanged();
        return this.snapshot();
    }

    protected resolveParentWindow(): BrowserWindow {
        const window = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows().find(candidate => !candidate.isDestroyed());
        if (!window) {
            throw new Error('Ark Code browser requires an active Electron window.');
        }
        if (this.parentWindow !== window) {
            this.parentWindow = window;
            window.once('closed', () => {
                if (this.parentWindow === window) {
                    this.destroyTabs();
                    this.parentWindow = undefined;
                }
            });
        }
        return window;
    }

    protected configureTab(tab: BrowserTabState): void {
        const contents = tab.view.webContents;
        const refresh = (): void => this.refreshTab(tab);
        contents.on('did-start-loading', () => {
            tab.model.isLoading = true;
            refresh();
        });
        contents.on('did-stop-loading', () => {
            tab.model.isLoading = false;
            refresh();
        });
        contents.on('did-navigate', (_event, url) => {
            tab.model.url = url;
            refresh();
        });
        contents.on('did-navigate-in-page', (_event, url, isMainFrame) => {
            if (isMainFrame) {
                tab.model.url = url;
                refresh();
            }
        });
        contents.on('page-title-updated', (_event, title) => {
            tab.model.title = title;
            refresh();
        });
        contents.on('page-favicon-updated', (_event, favicons) => {
            tab.model.favicon = favicons[0];
            refresh();
        });
        contents.on('media-started-playing', refresh);
        contents.on('media-paused', refresh);
        contents.on('render-process-gone', (_event, details) => {
            tab.model.title = `Page stopped (${details.reason})`;
            tab.model.isLoading = false;
            refresh();
        });
        contents.setWindowOpenHandler(details => {
            void this.createTab(details.url);
            return { action: 'deny' };
        });
        contents.on('context-menu', (_event, params) => this.showContextMenu(tab, params));
    }

    protected refreshTab(tab: BrowserTabState): void {
        const contents = tab.view.webContents;
        if (!contents.isDestroyed()) {
            tab.model.url = contents.getURL() || tab.model.url;
            tab.model.canGoBack = contents.navigationHistory.canGoBack();
            tab.model.canGoForward = contents.navigationHistory.canGoForward();
            tab.model.isAudible = contents.isCurrentlyAudible();
            tab.model.isMuted = contents.isAudioMuted();
        }
        this.notifyStateChanged();
    }

    protected showContextMenu(tab: BrowserTabState, params: Electron.ContextMenuParams): void {
        const template: Electron.MenuItemConstructorOptions[] = [];
        if (params.linkURL) {
            template.push({ label: 'Open Link in New Tab', click: () => void this.createTab(params.linkURL) });
            template.push({ type: 'separator' });
        }
        if (params.isEditable) {
            template.push({ role: 'undo' }, { role: 'redo' }, { type: 'separator' });
            template.push({ role: 'cut' }, { role: 'copy' }, { role: 'paste' });
        } else {
            template.push({ role: 'copy', enabled: Boolean(params.selectionText) });
        }
        template.push({ type: 'separator' });
        template.push({ label: 'Back', enabled: tab.model.canGoBack, click: () => void this.goBack(tab.model.id) });
        template.push({ label: 'Forward', enabled: tab.model.canGoForward, click: () => void this.goForward(tab.model.id) });
        template.push({ label: 'Reload', click: () => void this.reload(tab.model.id) });
        template.push({ type: 'separator' });
        template.push({ label: 'Inspect', click: () => tab.view.webContents.inspectElement(params.x, params.y) });
        Menu.buildFromTemplate(template).popup({ window: this.parentWindow });
    }

    protected trackDownload(item: DownloadItem): void {
        const id = `browser-download-${this.nextDownloadId++}`;
        const download: BrowserDownload = {
            id,
            fileName: item.getFilename(),
            receivedBytes: item.getReceivedBytes(),
            totalBytes: item.getTotalBytes(),
            state: 'progressing',
        };
        this.downloads.set(id, download);
        const update = (): void => {
            download.receivedBytes = item.getReceivedBytes();
            download.totalBytes = item.getTotalBytes();
            this.notifyStateChanged();
        };
        item.on('updated', update);
        item.once('done', (_event, state) => {
            download.receivedBytes = item.getReceivedBytes();
            download.totalBytes = item.getTotalBytes();
            download.state = state;
            this.notifyStateChanged();
        });
        this.notifyStateChanged();
    }

    protected updateVisibility(): void {
        for (const [id, tab] of this.tabs) {
            tab.view.setVisible(this.visible && id === this.activeTabId);
        }
    }

    protected applyBounds(): void {
        const active = this.activeTabId ? this.tabs.get(this.activeTabId) : undefined;
        if (active && this.bounds.width > 0 && this.bounds.height > 0) {
            active.view.setBounds(this.bounds);
        }
    }

    protected requireTab(tabId: string): BrowserTabState {
        const tab = this.tabs.get(tabId);
        if (!tab) {
            throw new Error(`Unknown browser tab: ${tabId}`);
        }
        return tab;
    }

    protected detachAndDestroy(view: WebContentsView): void {
        if (this.parentWindow && !this.parentWindow.isDestroyed()) {
            this.parentWindow.contentView.removeChildView(view);
        }
        if (!view.webContents.isDestroyed()) {
            view.webContents.close();
        }
    }

    protected destroyTabs(): void {
        for (const tab of this.tabs.values()) {
            this.detachAndDestroy(tab.view);
        }
        this.tabs.clear();
        this.activeTabId = undefined;
    }

    protected snapshot(): BrowserState {
        return {
            tabs: Array.from(this.tabs.values(), tab => ({ ...tab.model })),
            activeTabId: this.activeTabId,
            downloads: Array.from(this.downloads.values(), download => ({ ...download })),
            visible: this.visible,
        };
    }

    protected notifyStateChanged(): void {
        this.client?.onStateChanged(this.snapshot());
    }
}
