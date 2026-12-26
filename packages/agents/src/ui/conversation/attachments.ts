import type { PromptAttachment } from '../../common/agents-api';
import { bytesToBase64 } from './base64';

const SUPPORTED_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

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
    const added = files.map(file => {
        attachmentSequence += 1;
        const mimeType = file.type || 'application/octet-stream';
        return {
            id: `attachment-${attachmentSequence}`,
            name: file.name || 'attachment',
            mimeType,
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
