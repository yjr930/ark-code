export interface RichClipboardContent {
    text: string;
    html?: string;
}

/**
 * Writes text and optional HTML to the system clipboard, using the Electron bridge when available.
 */
export async function writeRichClipboard(content: RichClipboardContent): Promise<boolean> {
    if (window.arkClipboard) {
        try {
            return (await window.arkClipboard.write(content)) === true;
        } catch {
            return false;
        }
    }
    if (content.html !== undefined) {
        return false;
    }
    try {
        await navigator.clipboard.writeText(content.text);
        return true;
    } catch {
        return false;
    }
}
