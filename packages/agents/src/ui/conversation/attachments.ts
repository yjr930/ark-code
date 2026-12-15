import type { PromptAttachment } from '../../common/agents-api';
import { bytesToBase64 } from './base64';

const SUPPORTED_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

export interface PendingAttachment {
    id: string;
    name: string;
    mimeType: string;
    size: number;
    file: File;
    /** Object URL of an image attachment, used for the thumbnail in the attachment row. */
    preview?: string;
}

let attachmentSequence = 0;

export function isSupportedImage(mimeType: string): boolean {
    return SUPPORTED_IMAGE_TYPES.includes(mimeType);
}

/** Object URLs come from the browser shell; the guard keeps the module usable without one. */
function createPreview(file: File, mimeType: string): string | undefined {
    if (!isSupportedImage(mimeType)) return undefined;
    if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return undefined;
    try {
        return URL.createObjectURL(file);
    } catch {
        return undefined;
    }
}

/** Releases one thumbnail URL; the file itself stays available for the send. */
export function revokeAttachmentPreview(preview: string | undefined): void {
    if (!preview) return;
    if (typeof URL === 'undefined' || typeof URL.revokeObjectURL !== 'function') return;
    URL.revokeObjectURL(preview);
}

export interface AttachmentsResult {
    attachments: PendingAttachment[];
    error?: string;
}

/** Validate and append files; rejected batches return the previous list plus a message. */
export function appendAttachments(current: readonly PendingAttachment[], files: readonly File[]): AttachmentsResult {
    if (files.length === 0) return { attachments: [...current] };
    const added = files.map(file => {
        attachmentSequence += 1;
        const mimeType = file.type || 'application/octet-stream';
        const preview = createPreview(file, mimeType);
        return {
            id: `attachment-${attachmentSequence}`,
            name: file.name || 'attachment',
            mimeType,
            size: file.size,
            file,
            ...(preview ? { preview } : {})
        };
    });
    return { attachments: [...current, ...added] };
}

export async function encodeAttachment(attachment: PendingAttachment): Promise<PromptAttachment> {
    const buffer = await attachment.file.arrayBuffer();
    return {
        name: attachment.name,
        mimeType: attachment.mimeType,
        data: bytesToBase64(new Uint8Array(buffer))
    };
}

export function attachmentSizeLabel(size: number): string {
    if (size < 1024) return `${size} B`;
    if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
    return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}
