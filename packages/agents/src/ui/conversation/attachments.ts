import type { PromptAttachment } from '../../common/agents-api';
import { bytesToBase64 } from './base64';

export const MAX_ATTACHMENTS = 8;
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const MAX_TOTAL_ATTACHMENT_BYTES = 20 * 1024 * 1024;
export const SUPPORTED_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

export interface PendingAttachment {
    id: string;
    name: string;
    mimeType: string;
    size: number;
    file: File;
}

let attachmentSequence = 0;

export function isSupportedImage(mimeType: string): boolean {
    return SUPPORTED_IMAGE_TYPES.includes(mimeType);
}

export interface AttachmentsResult {
    attachments: PendingAttachment[];
    error?: string;
}

/** Validate and append files; rejected batches return the previous list plus a message. */
export function appendAttachments(current: readonly PendingAttachment[], files: readonly File[]): AttachmentsResult {
    if (files.length === 0) return { attachments: [...current] };
    if (current.length + files.length > MAX_ATTACHMENTS) {
        return { attachments: [...current], error: `Attach no more than ${MAX_ATTACHMENTS} files at once.` };
    }
    if (files.some(file => file.size > MAX_ATTACHMENT_BYTES)) {
        return { attachments: [...current], error: 'Each attachment must be 10 MB or smaller.' };
    }
    const total = [...current.map(attachment => attachment.size), ...files.map(file => file.size)].reduce((sum, size) => sum + size, 0);
    if (total > MAX_TOTAL_ATTACHMENT_BYTES) {
        return { attachments: [...current], error: 'Attachments exceed the 20 MB message limit.' };
    }
    if (files.some(file => file.type.startsWith('image/') && !isSupportedImage(file.type))) {
        return { attachments: [...current], error: 'Use PNG, JPEG, GIF, or WebP images.' };
    }
    const added = files.map(file => {
        attachmentSequence += 1;
        return {
            id: `attachment-${attachmentSequence}`,
            name: file.name || 'attachment',
            mimeType: file.type || 'application/octet-stream',
            size: file.size,
            file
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
