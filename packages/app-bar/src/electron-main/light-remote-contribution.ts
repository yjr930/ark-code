import { randomUUID } from 'node:crypto';
import { FileUri } from '@theia/core/lib/common/file-uri';
import URI from '@theia/core/lib/common/uri';
import { ElectronMainApplication, ElectronMainApplicationContribution, ElectronMainApplicationGlobals } from '@theia/core/lib/electron-main/electron-main-application';
import { inject, injectable } from '@theia/core/shared/inversify';
import { app, BrowserWindow, dialog, ipcMain, IpcMainInvokeEvent, Session, session } from '@theia/electron/shared/electron';
import { isSshAlias, LIGHT_REMOTE_CHANNEL } from '../common/light-remote';
import { LightRemoteTunnel } from './light-remote-tunnel';
import { activeWorkspaceContents } from './workspace-electron-window';

/** Only the active local IDE document can initiate a connection. */
function trustedOwner(event: IpcMainInvokeEvent, frontend: string, port: number): BrowserWindow | undefined {
    const owner = BrowserWindow.getFocusedWindow();
    const { sender, senderFrame } = event;
    if (!owner || sender.isDestroyed() || activeWorkspaceContents(owner) !== sender
        || !senderFrame || senderFrame !== sender.mainFrame || senderFrame.url !== sender.getURL()) {
        return;
    }
    const url = new URL(senderFrame.url);
    if (url.protocol === 'file:' && !url.host && !url.searchParams.has('localPort')
        && url.searchParams.getAll('port').length === 1 && url.searchParams.get('port') === String(port)
        && new URI(senderFrame.url).withoutQuery().withoutFragment().toString() === FileUri.create(frontend).toString()) {
        return owner;
    }
}

function privateSession(): Session {
    const partition = session.fromPartition(`arkcode-agents-${randomUUID()}`, { cache: false });
    partition.setPermissionCheckHandler(() => false);
    partition.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    partition.setDevicePermissionHandler(() => false);
    partition.setDisplayMediaRequestHandler((_request, callback) => callback({}));
    partition.on('will-download', event => event.preventDefault());
    partition.webRequest.onBeforeRequest((_details, callback) => callback({ cancel: true }));
    return partition;
}

function allowService(partition: Session, origin: string, certificate: string): void {
    const sockets = origin.replace('https:', 'wss:') + '/ws/';
    partition.setCertificateVerifyProc((request, done) => {
        const match = request.hostname === '127.0.0.1' && request.certificate.data.replace(/\r/g, '').trim() === certificate;
        done(match ? 0 : -2);
    });
    partition.webRequest.onBeforeRequest(({ url, resourceType }, done) => {
        const allowed = resourceType === 'webSocket' ? url.startsWith(sockets)
            : resourceType !== 'subFrame' && url.startsWith(origin + '/');
        done({ cancel: !allowed });
    });
    partition.webRequest.onHeadersReceived(({ resourceType, responseHeaders = {} }, done) => {
        if (resourceType !== 'mainFrame') {
            done({});
            return;
        }
        const csp = Object.keys(responseHeaders).find(name => name.toLowerCase() === 'content-security-policy') ?? 'Content-Security-Policy';
        done({ responseHeaders: {
            ...responseHeaders,
            [csp]: [...(responseHeaders[csp] ?? []), "base-uri 'none'; frame-src 'none'; object-src 'none'; worker-src 'none'; form-action 'self'"],
            'X-DNS-Prefetch-Control': ['off']
        } });
    });
}

function createWindow(alias: string, partition: Session): BrowserWindow {
    const win = new BrowserWindow({
        width: 1120, height: 800, title: `Remote Agents — ${alias} — Connecting…`,
        fullscreenable: false, autoHideMenuBar: true,
        webPreferences: {
            session: partition, sandbox: true, contextIsolation: true,
            nodeIntegration: false, nodeIntegrationInSubFrames: false, nodeIntegrationInWorker: false,
            webviewTag: false, webSecurity: true, allowRunningInsecureContent: false,
            devTools: false, disableDialogs: true, spellcheck: false, navigateOnDragDrop: false
        }
    });
    if (process.platform !== 'darwin') {
        win.removeMenu();
    }
    win.on('page-title-updated', event => event.preventDefault());
    const contents = win.webContents;
    contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-attach-webview', event => event.preventDefault());
    contents.on('will-navigate', event => event.preventDefault());
    contents.on('will-frame-navigate', event => event.preventDefault());
    contents.on('will-redirect', event => event.preventDefault());
    contents.on('will-prevent-unload', event => event.preventDefault());
    contents.on('login', (event, _details, _info, callback) => {
        event.preventDefault();
        callback();
    });
    contents.on('select-client-certificate', (event, _url, _list, callback) => {
        event.preventDefault();
        // Electron cancels client authentication when the callback receives no certificate.
        (callback as (certificate?: Electron.Certificate) => void)();
    });
    return win;
}

@injectable()
export class LightRemoteContribution implements ElectronMainApplicationContribution {
    @inject(ElectronMainApplicationGlobals)
    protected readonly globals: ElectronMainApplicationGlobals;

    private readonly connections = new Set<() => void>();

    onStart(application: ElectronMainApplication): void {
        ipcMain.handle(LIGHT_REMOTE_CHANNEL, async (event, alias: unknown) => {
            try {
                if (isSshAlias(alias)) {
                    const owner = trustedOwner(event, this.globals.THEIA_FRONTEND_HTML_PATH, await application.backendPort);
                    if (owner) {
                        return await this.open(owner, alias);
                    }
                }
            } catch {
                // Do not echo transport errors, URLs or server data into IPC.
            }
            return false;
        });
        app.on('before-quit', this.closeAll);
    }

    onStop(): void {
        ipcMain.removeHandler(LIGHT_REMOTE_CHANNEL);
        app.removeListener('before-quit', this.closeAll);
        this.closeAll();
    }

    private readonly closeAll = () => {
        for (const close of this.connections) {
            close();
        }
    };

    private async open(owner: BrowserWindow, alias: string): Promise<boolean> {
        const partition = privateSession();
        const win = createWindow(alias, partition);
        let opened = false;
        const close = () => {
            if (!this.connections.delete(close)) {
                return;
            }
            clearTimeout(deadline);
            owner.removeListener('closed', close);
            partition.webRequest.onBeforeRequest((_details, done) => done({ cancel: true }));
            if (!win.isDestroyed()) {
                win.destroy();
            }
            tunnel.close();
            void partition.closeAllConnections().catch(() => undefined);
            void partition.clearStorageData().catch(() => undefined);
        };
        const failed = () => {
            if (!this.connections.has(close)) {
                return;
            }
            close();
            if (opened && !owner.isDestroyed()) {
                void dialog.showMessageBox(owner, {
                    type: 'error', message: `Remote Agents disconnected from ${alias}. Check SSH and the Agent Service, then reconnect.`
                }).catch(() => undefined);
            }
        };
        const tunnel = new LightRemoteTunnel(alias, failed);
        const deadline = setTimeout(failed, 30_000);
        this.connections.add(close);
        owner.once('closed', close);
        win.once('closed', close);
        win.webContents.once('render-process-gone', failed);
        try {
            const [{ origin, certificate }] = await Promise.all([tunnel.start(), partition.setProxy({ mode: 'direct' })]);
            if (win.isDestroyed()) {
                return false;
            }
            allowService(partition, origin, certificate);
            await win.loadURL(origin + '/');
            if (win.isDestroyed()) {
                return false;
            }
            clearTimeout(deadline);
            win.setTitle(`Remote Agents — ${alias}`);
            opened = true;
            return true;
        } finally {
            if (!opened) {
                close();
            }
        }
    }
}
