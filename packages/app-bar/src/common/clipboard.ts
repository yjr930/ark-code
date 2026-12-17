export const CLIPBOARD_WRITE_CHANNEL = 'arkcode:clipboard-write';

export interface ClipboardWriteRequest {
    text: string;
    html?: string;
}

export interface ArkClipboardApi {
    write(request: ClipboardWriteRequest): Promise<boolean>;
}

declare global {
    interface Window {
        readonly arkClipboard?: ArkClipboardApi;
    }
}
