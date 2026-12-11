import { spawn } from 'node:child_process';

/**
 * Opens an http or https URL with the platform browser.
 *
 * This is the copy of the former host launcher. The IDE backend must not import the old
 * `src/node` runtime, which is removed together with the host bridge.
 */
export async function openExternalUrl(url: string): Promise<void> {
    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch {
        throw new Error('External link must be an absolute URL');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('External link must use http or https');
    }
    const target = parsed.toString();
    const command = process.platform === 'win32' ? process.env.ComSpec || 'cmd.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
    const quoted = target.replace(/"/g, '%22');
    const args = process.platform === 'win32' ? ['/d', '/s', '/c', `start "" "${quoted}"`] : [target];
    await new Promise<void>((resolvePromise, reject) => {
        const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: process.platform === 'win32' });
        child.once('error', reject);
        child.once('spawn', () => {
            child.unref();
            resolvePromise();
        });
    });
}
