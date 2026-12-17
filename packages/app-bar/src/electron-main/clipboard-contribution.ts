import type { ElectronMainApplicationContribution } from '@theia/core/lib/electron-main/electron-main-application';
import { injectable } from '@theia/core/shared/inversify';
import { clipboard, ipcMain } from '@theia/electron/shared/electron';
import { CLIPBOARD_WRITE_CHANNEL } from '../common/clipboard';
import type { ClipboardWriteRequest } from '../common/clipboard';

const MAX_CLIPBOARD_TEXT_LENGTH = 1024 * 1024;

function readRequest(value: unknown): ClipboardWriteRequest | undefined {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return undefined;
    }
    const { text, html } = value as Partial<ClipboardWriteRequest>;
    if (typeof text !== 'string' || text.length === 0 || text.length > MAX_CLIPBOARD_TEXT_LENGTH) {
        return undefined;
    }
    if (html !== undefined && (typeof html !== 'string' || html.length > MAX_CLIPBOARD_TEXT_LENGTH)) {
        return undefined;
    }
    return html === undefined ? { text } : { text, html };
}

/**
 * Writes text and optional HTML into the system clipboard on behalf of the renderer.
 */
@injectable()
export class ClipboardContribution implements ElectronMainApplicationContribution {
    protected listening = false;

    onStart(): void {
        ipcMain.handle(CLIPBOARD_WRITE_CHANNEL, (_event, request: unknown) => this.write(request));
        this.listening = true;
    }

    onStop(): void {
        if (!this.listening) {
            return;
        }
        ipcMain.removeHandler(CLIPBOARD_WRITE_CHANNEL);
        this.listening = false;
    }

    protected write(value: unknown): boolean {
        const request = readRequest(value);
        if (!request) {
            return false;
        }
        try {
            clipboard.write({
                text: request.text,
                ...(request.html ? { html: request.html } : {})
            });
            return true;
        } catch {
            return false;
        }
    }
}
