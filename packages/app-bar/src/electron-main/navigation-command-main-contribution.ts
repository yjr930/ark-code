import { ElectronMainApplication, ElectronMainApplicationContribution } from '@theia/core/lib/electron-main/electron-main-application';
import { TheiaRendererAPI } from '@theia/core/lib/electron-main/electron-api-main';
import type { WindowEvent } from '@theia/core/lib/electron-common/electron-api';
import { injectable } from '@theia/core/shared/inversify';
import { app, BrowserWindow } from '@theia/electron/shared/electron';
import type { Event as ElectronEvent } from '@theia/electron/shared/electron';
import {
    NAVIGATION_BACK_WINDOW_EVENT,
    NAVIGATION_FORWARD_WINDOW_EVENT,
    NavigationDirection
} from '../common/navigation-events';
import { activeWorkspaceContents } from './workspace-electron-window';

/**
 * Forwards the Electron window `app-command` events of Windows and Linux to the renderer.
 *
 * The renderer receives the command through the Theia window-event bridge and runs the unified
 * navigation history. macOS reports the physical side buttons as DOM mouse buttons, so the main
 * process stays out of the way there.
 */
@injectable()
export class NavigationCommandMainContribution implements ElectronMainApplicationContribution {
    protected readonly detachByWindowId = new Map<number, () => void>();
    protected listening = false;

    onStart(_application: ElectronMainApplication): void {
        if (process.platform === 'darwin') {
            return;
        }
        app.on('browser-window-created', this.onBrowserWindowCreated);
        for (const window of BrowserWindow.getAllWindows()) {
            this.attach(window);
        }
        this.listening = true;
    }

    onStop(): void {
        if (!this.listening) {
            return;
        }
        app.removeListener('browser-window-created', this.onBrowserWindowCreated);
        for (const detach of [...this.detachByWindowId.values()]) {
            detach();
        }
        this.detachByWindowId.clear();
        this.listening = false;
    }

    protected readonly onBrowserWindowCreated = (_event: ElectronEvent, window: BrowserWindow): void => {
        this.attach(window);
    };

    protected attach(window: BrowserWindow): void {
        const id = window.webContents.id;
        if (this.detachByWindowId.has(id)) {
            return;
        }
        const onAppCommand = (event: ElectronEvent, command: string): void => {
            if (command !== 'browser-backward' && command !== 'browser-forward') {
                return;
            }
            event.preventDefault();
            const direction: NavigationDirection = command === 'browser-backward' ? 'back' : 'forward';
            const target = BrowserWindow.getFocusedWindow() ?? window;
            if (!target || target.isDestroyed()) {
                return;
            }
            const eventName = direction === 'back' ? NAVIGATION_BACK_WINDOW_EVENT : NAVIGATION_FORWARD_WINDOW_EVENT;
            TheiaRendererAPI.sendWindowEvent(activeWorkspaceContents(target), eventName as unknown as WindowEvent);
        };
        const detach = (): void => {
            window.removeListener('app-command', onAppCommand);
            window.removeListener('closed', onClosed);
            this.detachByWindowId.delete(id);
        };
        const onClosed = (): void => {
            detach();
        };
        window.on('app-command', onAppCommand);
        window.on('closed', onClosed);
        this.detachByWindowId.set(id, detach);
    }
}
