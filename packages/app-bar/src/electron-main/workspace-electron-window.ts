import { DisposableCollection, disposableTimeout } from '@theia/core/lib/common/disposable';
import { FileUri } from '@theia/core/lib/common/file-uri';
import { StopReason } from '@theia/core/lib/common/frontend-application-state';
import { Deferred } from '@theia/core/lib/common/promise-util';
import URI from '@theia/core/lib/common/uri';
import { DEFAULT_WINDOW_HASH } from '@theia/core/lib/common/window';
import { TheiaRendererAPI } from '@theia/core/lib/electron-main/electron-api-main';
import { createDisposableListener } from '@theia/core/lib/electron-main/event-utils';
import { TheiaElectronWindow } from '@theia/core/lib/electron-main/theia-electron-window';
import { injectable } from '@theia/core/shared/inversify';
import { BrowserWindow, WebContents, WebContentsView } from '@theia/electron/shared/electron';
import { statSync } from 'node:fs';
import { WORKSPACE_CHANNEL, WORKSPACE_UPDATE, WorkspaceRequest, WorkspaceUpdate } from '../common/workspace-pages';
import { readWindowSession, writeWindowSession } from './workspace-session-store';

// Windows uses the native window title as the taskbar button label.
const useApplicationTitle = process.platform === 'win32';
const foreground = new WeakMap<BrowserWindow, WebContents>();
const afterPaint = 'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))';

export function activeWorkspaceContents(win: BrowserWindow): WebContents {
    return foreground.get(win) ?? win.webContents;
}

interface Page {
    wc: WebContents;
    view?: WebContentsView;
    directory?: string;
    joinedAt?: URL;
    ready: boolean;
    listeners: DisposableCollection;
    lost: Deferred<void>;
}

interface StartingPage {
    page: Page;
    url: URL;
    closing?: string;
    ready: Deferred<void>;
    cancel(reason?: 'join' | 'crash' | 'load' | 'timeout' | 'paint-timeout'): void;
}

function sameBackend(a: URL, b: URL): boolean {
    return a.searchParams.get('port') === b.searchParams.get('port')
        && a.searchParams.get('localPort') === b.searchParams.get('localPort');
}

// Match DirectoryWorkspaceService's directory keys and WorkspaceService.getWorkspacePath, including UNC paths.
function directoryPath(key: string): string | undefined {
    if (typeof key !== 'string' || !key.startsWith('file://')) {
        return undefined;
    }
    try {
        const uri = new URI(key).withoutQuery().withoutFragment().normalizePath();
        const directory = uri.path.base || uri.parent.path.isRoot ? uri : uri.parent;
        const path = directory.authority ? `//${directory.authority}${directory.path}` : directory.path.toString();
        if (directory.path.isAbsolute && directory.toString() === key && !path.includes('\0')
            && !/[\\/@?#]/.test(directory.authority) && URI.fromFilePath(path).toString() === key) {
            return path;
        }
    } catch {
        return undefined;
    }
}

@injectable()
export class WorkspaceElectronWindow extends TheiaElectronWindow {
    private readonly pages = new Set<Page>();
    private active: Page;
    private starting?: StartingPage;
    private operation?: Promise<boolean>;
    private backend?: URL;
    // Remote entries survive page eviction. Only the first join seeds this order from the renderer.
    private remoteDirectories?: string[];
    private restoredSession = false;
    private sessionRestorePending?: URL;

    protected override trackApplicationState(): void {
        this.active = this.register(this.window.webContents);
        if (useApplicationTitle && this.options.title !== this.config.applicationName) {
            this.window.setTitle(this.config.applicationName);
        }
        createDisposableListener(this.window, 'resize', () => this.layout(), this.toDispose);
        createDisposableListener<Electron.Event>(this.window, 'page-title-updated', event => {
            if (useApplicationTitle || this.active.view) {
                event.preventDefault();
            }
        }, this.toDispose);
        for (const event of ['focus', 'maximize', 'unmaximize'] as const) {
            createDisposableListener(this.window, event, () => {
                // ElectronMainApplication already forwards these events to the base renderer.
                if (this.active.view && !this.active.wc.isDestroyed()) {
                    TheiaRendererAPI.sendWindowEvent(this.active.wc, event);
                }
            }, this.toDispose);
        }
    }

    private frontend(url: string): URL | undefined {
        try {
            const target = new URL(url);
            const ports = target.searchParams.getAll('port');
            const localPorts = target.searchParams.getAll('localPort');
            if (target.protocol === 'file:' && !target.host && ports.length === 1 && localPorts.length <= 1
                && [...ports, ...localPorts].every(port => /^\d+$/.test(port) && Number(port) > 0 && Number(port) <= 65535)
                && new URI(url).withoutQuery().withoutFragment().toString() === FileUri.create(this.globals.THEIA_FRONTEND_HTML_PATH).toString()) {
                return target;
            }
        } catch {
            return undefined;
        }
    }

    private register(wc: WebContents, view?: WebContentsView, directory?: string): Page {
        const listeners = new DisposableCollection();
        const page: Page = { wc, view, directory, listeners, ready: false, lost: new Deferred() };
        this.pages.add(page);
        const ipc = wc.ipc;
        ipc.handle(WORKSPACE_CHANNEL, (event, request: WorkspaceRequest) => {
            if (event.sender !== wc || !event.senderFrame || event.senderFrame !== wc.mainFrame || !this.pages.has(page)) {
                return false;
            }
            const url = this.frontend(wc.getURL());
            if (!url || !request || (this.backend && !sameBackend(this.backend, url))) {
                if (page === this.starting?.page) {
                    this.starting.cancel('join');
                }
                return false;
            }
            return this.request(page, url, request);
        });
        listeners.push({ dispose: () => ipc.removeHandler(WORKSPACE_CHANNEL) });
        listeners.push(TheiaRendererAPI.onApplicationStateChanged(wc, state => {
            page.ready = state === 'ready';
            this.updateState(page);
        }));
        createDisposableListener(wc, 'did-navigate', () => {
            page.ready = false;
            page.joinedAt = undefined;
            if (this.starting?.page !== page) {
                page.directory = undefined;
            }
            this.updateState(page);
        }, listeners);
        for (const event of ['render-process-gone', 'destroyed']) {
            createDisposableListener(wc, event, () => this.crashed(page), listeners);
        }
        if (view) {
            this.attachReloadListener(page);
            if (!useApplicationTitle) {
                createDisposableListener(wc, 'page-title-updated', (_event, title) => {
                    if (this.active === page && typeof title === 'string') {
                        this.window.setTitle(title);
                    }
                }, listeners);
            }
        }
        return page;
    }

    private updateState(page: Page): void {
        if (this.starting?.page === page && page.ready && page.joinedAt) {
            this.starting.ready.resolve();
        }
        // Theia's native close listener consults this flag even after the base renderer retires.
        this.applicationState = [...this.pages].some(p => p.ready || p.joinedAt) ? 'ready' : 'init';
    }

    private request(page: Page, url: URL, request: WorkspaceRequest): string[] | boolean | Promise<boolean> {
        if (request.type === 'join') {
            const key = request.directory;
            const starting = this.starting?.page === page ? this.starting : undefined;
            if ((starting && !sameBackend(starting.url, url))
                || ((starting || page.joinedAt) && page.directory !== key)
                || (key !== undefined && (!directoryPath(key) || this.find(key, page)))) {
                starting?.cancel('join');
                return false;
            }
            this.backend ??= url;
            page.directory = key;
            page.joinedAt = url;
            this.updateState(page);
            if (!starting) {
                if (url.searchParams.has('localPort')) {
                    if (!this.remoteDirectories) {
                        const seed = Array.isArray(request.remoteDirectories) ? request.remoteDirectories : [];
                        this.remoteDirectories = [...new Set(seed.filter(entry => directoryPath(entry)))];
                    }
                    this.addRemoteDirectory(key);
                } else if (!this.restoredSession && key !== undefined && this.pages.size === 1) {
                    // Returning from a remote backend may leave a child view as the only local page.
                    this.restoredSession = true;
                    this.sessionRestorePending = url;
                    setImmediate(() => void this.restoreAfterJoin(page, url));
                }
                this.publish();
            }
            return this.directories(page);
        }
        if (page !== this.active || !page.joinedAt) {
            return false;
        }
        switch (request.type) {
            case 'icons':
                this.publish(true);
                return true;
            case 'open':
                return this.run('open', () => this.openDirectory(url, request.directory));
            case 'close':
                return this.run('close', () => this.closeDirectory(url, request.directory, request.next));
            case 'move':
                return this.moveDirectory(request.directory, request.before);
            default:
                return false;
        }
    }

    private find(key: string, except?: Page): Page | undefined {
        return [...this.pages].find(page => page !== except && page.joinedAt && page.directory === key && key !== undefined);
    }

    private addRemoteDirectory(key?: string): void {
        if (key && this.remoteDirectories && !this.remoteDirectories.includes(key)) {
            this.remoteDirectories.push(key);
        }
    }

    private directories(joining?: Page): string[] {
        if (this.remoteDirectories) {
            // Give the cold renderer its prospective order. Commit it only after successful startup.
            const closing = joining && joining === this.starting?.page ? this.starting.closing : undefined;
            const order = this.remoteDirectories.filter(key => key !== closing);
            if (joining?.directory && !order.includes(joining.directory)) {
                order.push(joining.directory);
            }
            return order;
        }
        return [...this.pages].flatMap(page => page.directory && page.joinedAt && (page !== this.starting?.page || page === joining)
            ? [page.directory] : []);
    }

    // Local directories follow the insertion order of this.pages, so reordering the visible pages reorders
    // the rail. Pages without a visible directory keep their slots and therefore their relative order.
    private moveDirectory(directory: string, before?: string): boolean {
        const directories = this.directories();
        if (!directories.includes(directory)
            || (before !== undefined && (before === directory || !directories.includes(before)))) {
            return false;
        }
        const order = directories.filter(entry => entry !== directory);
        order.splice(before === undefined ? order.length : order.indexOf(before), 0, directory);
        if (order.every((entry, index) => entry === directories[index])) {
            return true;
        }
        if (this.remoteDirectories) {
            this.remoteDirectories = order;
            this.publish();
            return true;
        }
        const visible = new Set<Page>();
        const byDirectory = new Map<string, Page>();
        for (const page of this.pages) {
            if (page.directory && page.joinedAt && page !== this.starting?.page) {
                visible.add(page);
                byDirectory.set(page.directory, page);
            }
        }
        const moved = order.flatMap(entry => {
            const page = byDirectory.get(entry);
            return page ? [page] : [];
        });
        let index = 0;
        const reordered = [...this.pages].map(page => visible.has(page) ? moved[index++] : page);
        this.pages.clear();
        for (const page of reordered) {
            this.pages.add(page);
        }
        this.publish();
        return true;
    }

    private publish(refreshIcons?: boolean): void {
        const directories = this.directories();
        for (const page of this.pages) {
            if (page.joinedAt && page !== this.starting?.page && !page.wc.isDestroyed()) {
                page.wc.send(WORKSPACE_UPDATE, {
                    directories, active: page === this.active, ...(refreshIcons && { refreshIcons })
                } satisfies WorkspaceUpdate);
            }
        }
        this.persistSession();
    }

    private persistSession(): void {
        if (this.sessionRestorePending || this.backend?.searchParams.has('localPort')) {
            return;
        }
        const directories = this.directories();
        if (directories.length === 0) {
            return;
        }
        writeWindowSession({ directories, active: this.active?.directory });
    }

    private async restoreAfterJoin(page: Page, url: URL): Promise<void> {
        // The first local join can precede the completion of the navigation that switched backends.
        await this.operation;
        if (this.sessionRestorePending !== url) {
            return;
        }
        if (this.pages.size === 1 && this.active === page && this.pages.has(page)) {
            await this.run('reload', () => this.restoreSession(page));
        }
        if (this.sessionRestorePending === url) {
            this.sessionRestorePending = undefined;
            if (!this.window.isDestroyed()) {
                this.persistSession();
            }
        }
    }

    /**
     * Restores local background pages when the first joined directory belongs to the stored session.
     */
    private async restoreSession(initialPage: Page): Promise<boolean> {
        const baseUrl = this.frontend(initialPage.wc.getURL());
        if (!baseUrl || baseUrl.searchParams.has('localPort')) {
            return false;
        }
        const session = readWindowSession();
        if (!session || !initialPage.directory || !session.directories.includes(initialPage.directory)) {
            return false;
        }
        for (const key of session.directories) {
            if (key === initialPage.directory || this.find(key)) {
                continue;
            }
            const path = directoryPath(key);
            if (!path || !this.isDirectory(path)) {
                continue;
            }
            if (this.window.isDestroyed()) {
                return false;
            }
            const page = await this.startPage(baseUrl, path, key);
            if (!page) {
                continue;
            }
            if (this.window.isDestroyed()) {
                return false;
            }
        }
        const byDirectory = new Map<string, Page>();
        for (const page of this.pages) {
            if (page.directory && page.joinedAt) {
                byDirectory.set(page.directory, page);
            }
        }
        const placed = new Set<Page>();
        const ordered: Page[] = [];
        for (const entry of session.directories) {
            const page = byDirectory.get(entry);
            if (page && !placed.has(page)) {
                placed.add(page);
                ordered.push(page);
            }
        }
        for (const page of this.pages) {
            if (!placed.has(page)) {
                ordered.push(page);
            }
        }
        this.pages.clear();
        for (const page of ordered) {
            this.pages.add(page);
        }
        if (this.window.isDestroyed()) {
            return false;
        }
        const target = this.pages.has(initialPage) ? initialPage : [...this.pages].find(page => page.joinedAt);
        if (!target) {
            return false;
        }
        if (target !== this.active) {
            this.activate(target);
        }
        this.publish();
        return true;
    }

    private isDirectory(path: string): boolean {
        try {
            return statSync(path).isDirectory();
        } catch {
            return false;
        }
    }

    private run(action: 'open' | 'close' | 'reload' | 'window-close', work: () => Promise<boolean>): Promise<boolean> {
        if (this.operation || this.closeIsConfirmed || this.window.isDestroyed()) {
            return Promise.resolve(false);
        }
        const previous = this.active;
        this.operation = work().catch(() => {
            console.warn(`[workspace-pages] ${action}-failed`);
            return false;
        }).then(success => {
            if (!success && this.active !== previous && this.pages.has(previous)) {
                this.activate(previous);
                this.publish();
            }
            return success;
        }).finally(() => { this.operation = undefined; });
        return this.operation;
    }

    private async openDirectory(url: URL, key: string): Promise<boolean> {
        const started = Date.now();
        const path = directoryPath(key);
        if (!path) {
            return false;
        }
        const previous = this.active;
        const resident = this.find(key);
        if (!resident && !previous.directory && !await this.approve(previous, StopReason.Reload)) {
            return false;
        }
        const page = resident ?? await this.startPage(url, path, key);
        if (!page) {
            return false;
        }
        this.activate(page);
        this.addRemoteDirectory(key);
        if (!previous.directory && previous !== page) {
            await this.retire(previous);
        }
        this.publish();
        console.info(`[workspace-pages] ${resident ? 'warm' : 'cold'} ${Date.now() - started}ms`);
        return true;
    }

    private async startPage(source: URL, path: string, directory?: string, closing?: string): Promise<Page | undefined> {
        const url = new URL(source.href);
        url.searchParams.set('arkcodeReload', '1');
        url.hash = encodeURI(path);
        let view: WebContentsView;
        try {
            view = new WebContentsView({ webPreferences: { ...this.options.webPreferences } });
        } catch {
            console.warn('[workspace-pages] cold-create');
            return undefined;
        }
        const wc = view.webContents;
        const page = this.register(wc, view, directory);
        const cancelled = new Deferred<false>();
        let failure = 'attach';
        const pending: StartingPage = {
            page, url, closing, ready: new Deferred(),
            cancel(reason) {
                failure = reason ?? 'cancelled';
                cancelled.resolve(false);
            }
        };
        this.starting = pending;
        const loading = new DisposableCollection(disposableTimeout(() => pending.cancel('timeout'), 45000));
        let complete = false;
        try {
            createDisposableListener(wc, 'did-fail-load', (_event, _code, _message, _url, main) => {
                if (main !== false) {
                    pending.cancel('load');
                }
            }, loading);
            // Keep the view attached and visible offscreen: hiding it can suspend Theia's animation frames.
            this.layout();
            this.window.contentView.addChildView(view);
            failure = 'load';
            if (!await Promise.race([Promise.all([wc.loadURL(url.href), pending.ready.promise]), cancelled.promise])) {
                return undefined;
            }
            failure = 'paint';
            loading.push(disposableTimeout(() => pending.cancel('paint-timeout'), 3000));
            if (!await Promise.race([wc.executeJavaScript(afterPaint).then(() => true), cancelled.promise])) {
                return undefined;
            }
            failure = 'state';
            const loaded = this.frontend(wc.getURL());
            if (page.ready && page.joinedAt && this.pages.has(page) && loaded && sameBackend(loaded, url)) {
                complete = true;
                return page;
            }
        } catch {
            return undefined;
        } finally {
            loading.dispose();
            this.starting = undefined;
            if (!complete) {
                if (failure !== 'cancelled') {
                    console.warn(`[workspace-pages] cold-${failure}`);
                }
                this.release(page);
            }
        }
    }

    private layout(): void {
        const [width, height] = this.window.getContentSize();
        this.active.view?.setBounds({ x: 0, y: 0, width, height });
        for (const page of this.pages) {
            if (page !== this.active) {
                page.view?.setBounds({ x: width, y: 0, width, height });
            }
        }
    }

    private activate(page: Page): void {
        if (page.view) {
            this.window.contentView.addChildView(page.view);
        }
        this.active = page;
        foreground.set(this.window, page.wc);
        this.layout();
        if (!useApplicationTitle) {
            this.window.setTitle(page.wc.getTitle());
        }
        page.wc.focus();
        if (page.view) {
            TheiaRendererAPI.sendWindowEvent(page.wc, this.window.isMaximized() ? 'maximize' : 'unmaximize');
            TheiaRendererAPI.sendWindowEvent(page.wc, 'focus');
        }
    }

    private async closeDirectory(url: URL, key: string, next?: string): Promise<boolean> {
        const page = this.find(key);
        const order = this.remoteDirectories;
        if (!page) {
            if (!order?.includes(key)) {
                return false;
            }
            this.remoteDirectories = order.filter(entry => entry !== key);
            this.publish();
            return true;
        }
        if (page === this.active && order && next === undefined) {
            const index = order.indexOf(key);
            next = order[index + 1] ?? order[index - 1];
        }
        const target = page !== this.active ? this.active : next === undefined ? undefined : this.find(next, page);
        let path = DEFAULT_WINDOW_HASH;
        if (!target && next !== undefined) {
            const dormant = next !== key && order?.includes(next) && directoryPath(next);
            if (!dormant) {
                return false;
            }
            path = dormant;
        }
        if (!await this.approve(page, StopReason.Reload)) {
            return false;
        }
        const replacement = target ?? await this.startPage(url, path, next, key);
        if (!replacement || !this.pages.has(replacement)) {
            return false;
        }
        if (replacement !== this.active) {
            this.activate(replacement);
        }
        await this.retire(page);
        if (this.remoteDirectories) {
            this.remoteDirectories = this.remoteDirectories.filter(entry => entry !== key);
        }
        this.publish();
        return true;
    }

    private async approve(page: Page, reason: StopReason): Promise<boolean> {
        const approval = Promise.race([TheiaRendererAPI.requestClose(page.wc, reason), page.lost.promise.then(() => false)]);
        if (page === this.active) {
            return approval;
        }
        // Let fast background checks finish without changing focus. Expose a pending dialog after the delay.
        const delay = new Deferred<void>();
        const timer = disposableTimeout(() => delay.resolve(), 100);
        try {
            const decision = await Promise.race([approval, delay.promise]);
            if (typeof decision === 'boolean') {
                return decision;
            }
            if (this.pages.has(page) && !this.window.isDestroyed() && !page.wc.isDestroyed()) {
                this.activate(page);
                this.publish();
            }
            return approval;
        } finally {
            timer.dispose();
        }
    }

    private async notify(page: Page): Promise<void> {
        // After approval, a lost acknowledgement must not strand a hidden window.
        const deadline = disposableTimeout(() => page.lost.resolve(), 3000);
        try {
            await Promise.race([TheiaRendererAPI.sendAboutToClose(page.wc), page.lost.promise]);
        } catch {
            console.warn('[workspace-pages] notify-failed');
        } finally {
            deadline.dispose();
        }
    }

    private async retire(page: Page): Promise<void> {
        await this.notify(page);
        this.release(page);
        if (!page.view && !page.wc.isDestroyed()) {
            // BrowserWindow owns the original contents. Unload its document underneath the new foreground view.
            void page.wc.loadURL('about:blank').catch(() => console.warn('[workspace-pages] retire-failed'));
        }
    }

    private release(page: Page): void {
        if (!this.pages.delete(page)) {
            return;
        }
        page.lost.resolve();
        page.listeners.dispose();
        if (page.view) {
            if (!this.window.isDestroyed()) {
                this.window.contentView.removeChildView(page.view);
            }
            if (!page.wc.isDestroyed()) {
                page.wc.close();
            }
        }
    }

    private crashed(page: Page): void {
        if (page === this.starting?.page) {
            this.starting.cancel('crash');
            return;
        }
        if (this.window.isDestroyed() || this.closeIsConfirmed) {
            page.lost.resolve();
            return;
        }
        if (page === this.active) {
            this.starting?.cancel('crash');
            const fallback = [...this.pages].find(p => p !== page && p !== this.starting?.page && (p.ready || p.joinedAt));
            if (fallback) {
                this.activate(fallback);
            } else if (!page.wc.isDestroyed()) {
                page.lost.resolve();
                page.lost = new Deferred();
                page.ready = false;
                page.joinedAt = undefined;
                page.wc.reload();
                return;
            } else if (page.view && page.joinedAt && !this.window.webContents.isDestroyed()) {
                // Recover the final child in the retired base if Electron destroyed the entire view.
                this.active = this.register(this.window.webContents);
                this.attachReloadListener();
                foreground.delete(this.window);
                void this.active.wc.loadURL(page.joinedAt.href).catch(() => console.warn('[workspace-pages] recovery-failed'));
            }
        }
        this.release(page);
        this.publish();
    }

    protected override attachReloadListener(page = this.active): void {
        const reload = (url?: string) => {
            if (page === this.active) {
                this.reload(url);
            }
        };
        page.wc.removeAllListeners('devtools-reload-page');
        createDisposableListener(page.wc, 'devtools-reload-page', () => reload(), page.listeners);
        page.listeners.push(TheiaRendererAPI.onRequestReload(page.wc, reload));
    }

    protected override reload(newUrl?: string): void {
        const target = newUrl ? this.frontend(newUrl) : undefined;
        if (newUrl && !target) {
            return;
        }
        const current = this.frontend(this.active.wc.getURL());
        const previous = this.backend ?? current;
        const newBackend = target && previous && !sameBackend(previous, target) ? target : undefined;
        if (newBackend && newBackend.hash === current?.hash) {
            // Theia copies the current fragment when a connection has no explicit workspace.
            newBackend.hash = '';
        }
        void this.handleStopRequest(async () => {
            const { wc } = this.active;
            if (target) {
                await wc.loadURL(target.href);
            } else {
                wc.reload();
            }
        }, StopReason.Reload, newBackend);
    }

    /**
     * Opens the directory in this window through the workspace pages open flow.
     *
     * Returns false when the window or its active page is unusable or when the open flow rejects the directory.
     */
    async openWorkspaceDirectory(workspacePath: string): Promise<boolean> {
        const page = this.active;
        if (this.window.isDestroyed() || !page || page.wc.isDestroyed()) {
            return false;
        }
        const url = this.frontend(page.wc.getURL());
        if (!url || url.searchParams.has('localPort') || (this.backend && !sameBackend(this.backend, url))) {
            return false;
        }
        let key: string;
        try {
            key = FileUri.create(workspacePath).toString();
        } catch {
            return false;
        }
        return this.run('open', () => this.openDirectory(url, key));
    }

    override openUrl(url: string): Promise<boolean> {
        return TheiaRendererAPI.openUrl(this.active.wc, url);
    }

    protected override async handleStopRequest(onSafeCallback: () => Promise<unknown>, reason: StopReason, newBackend?: URL): Promise<boolean> {
        const reload = reason === StopReason.Reload;
        if (this.starting && (!reload || newBackend || this.starting.url.searchParams.has('localPort'))) {
            this.starting.cancel();
            await this.operation;
        }
        return this.run(reload ? 'reload' : 'window-close', async () => {
            // Check the original foreground last so its workspace remains the most recently used.
            const active = this.active;
            const siblings = reload && !newBackend ? [] : [...this.pages].filter(page => page !== active);
            const pages = [...siblings, active];
            for (const page of pages) {
                if ((page.ready || page.joinedAt) && this.frontend(page.wc.getURL()) && !await this.approve(page, reason)) {
                    return false;
                }
            }
            if (newBackend) {
                // A slow background approval can temporarily activate a sibling.
                if (this.active !== active) {
                    this.activate(active);
                }
                await Promise.all(siblings.map(page => this.retire(page)));
                this.backend = newBackend;
                this.remoteDirectories = undefined;
                this.sessionRestorePending = undefined;
                this.restoredSession = false;
            }
            await onSafeCallback();
            return true;
        });
    }

    protected override async doCloseWindow(): Promise<void> {
        this.closeIsConfirmed = true;
        this.window.hide();
        await Promise.all([...this.pages].filter(page => (page.ready || page.joinedAt) && this.frontend(page.wc.getURL()))
            .map(page => this.notify(page)));
        this.window.close();
    }

    override dispose(): void {
        this.starting?.cancel();
        for (const page of this.pages) {
            this.release(page);
        }
        foreground.delete(this.window);
        super.dispose();
    }
}
