import type { OutboxMessage } from "../../agents/src/common/outbox";

export const OUTBOX_RECORD_LIMIT = 20;
export const OUTBOX_UNCONFIRMED_ERROR = "The message was not confirmed by the agent service.";
export const OUTBOX_CONNECTION_LOST_ERROR = "Connection lost";
export const OUTBOX_CONNECTION_NOT_READY_ERROR = "Connection is not ready";
export const OUTBOX_REJECTED_ERROR = "The agent service rejected the message.";

/** Keeps the newest records and drops the oldest failed or rejected records first. */
export function capOutbox(messages: OutboxMessage[]): OutboxMessage[] {
  if (messages.length <= OUTBOX_RECORD_LIMIT) return messages;
  const next = [...messages];
  while (next.length > OUTBOX_RECORD_LIMIT) {
    let dropIndex = -1;
    for (let index = 0; index < next.length; index += 1) {
      const message = next[index];
      if (message.status !== "failed" && message.status !== "rejected") continue;
      if (dropIndex < 0 || message.createdAt < next[dropIndex].createdAt) dropIndex = index;
    }
    if (dropIndex < 0) {
      dropIndex = 0;
      for (let index = 1; index < next.length; index += 1) if (next[index].createdAt < next[dropIndex].createdAt) dropIndex = index;
    }
    next.splice(dropIndex, 1);
  }
  return next;
}

export function outboxDisplayText(message: OutboxMessage): string {
  const text = message.text.trim();
  if (text) return text;
  const names = (message.attachments || []).map((attachment) => attachment.name).filter(Boolean);
  return names.length ? `Attachments: ${names.join(", ")}` : "";
}

export function decodeBase64Bytes(data: string): Uint8Array<ArrayBuffer> {
  const binary = atob(data);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

export function encodeBase64Bytes(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const chunk = bytes.subarray(offset, offset + chunkSize);
    for (let index = 0; index < chunk.length; index += 1) binary += String.fromCharCode(chunk[index]);
  }
  return btoa(binary);
}

export function base64ToBlob(data: string, mimeType: string): Blob {
  return new Blob([decodeBase64Bytes(data)], { type: mimeType });
}

export async function blobToBase64(blob: Blob): Promise<string> {
  return encodeBase64Bytes(new Uint8Array(await blob.arrayBuffer()));
}

export function outboxAttachmentFiles(message: OutboxMessage): File[] {
  return (message.attachments || []).map((attachment, index) => {
    let bytes: Uint8Array<ArrayBuffer>;
    try { bytes = decodeBase64Bytes(attachment.data); }
    catch { bytes = new Uint8Array(new ArrayBuffer(0)); }
    return new File([bytes], attachment.name || `attachment-${index + 1}`, { type: attachment.mimeType || "application/octet-stream", lastModified: message.createdAt || Date.now() });
  });
}
