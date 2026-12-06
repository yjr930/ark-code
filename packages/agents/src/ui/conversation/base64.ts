const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/**
 * Base64 encoding for attachment payloads without browser globals.
 * Chunks avoid quadratic string concatenation for multi-megabyte files.
 */
export function bytesToBase64(bytes: Uint8Array): string {
    const chunks: string[] = [];
    let chunk = '';
    for (let index = 0; index < bytes.length; index += 3) {
        const first = bytes[index];
        const second = index + 1 < bytes.length ? bytes[index + 1] : undefined;
        const third = index + 2 < bytes.length ? bytes[index + 2] : undefined;
        chunk += alphabet[first >> 2];
        chunk += alphabet[((first & 3) << 4) | ((second ?? 0) >> 4)];
        chunk += second === undefined ? '=' : alphabet[((second & 15) << 2) | ((third ?? 0) >> 6)];
        chunk += third === undefined ? '=' : alphabet[third & 63];
        if (chunk.length >= 8192) {
            chunks.push(chunk);
            chunk = '';
        }
    }
    if (chunk) chunks.push(chunk);
    return chunks.join('');
}
