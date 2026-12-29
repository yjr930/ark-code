export interface OutboxMessage {
    clientId: string;
    text: string;
    /** Encoded attachments kept so a failed prompt can be resent without re-picking files. */
    attachments?: Array<{ name: string; mimeType: string; data: string }>;
    createdAt: number;
    /** scheduling: waiting for the service acknowledgement. failed: transient transport or timeout failure, eligible for automatic resend. rejected: the service rejected the prompt, manual resend only. */
    status: 'scheduling' | 'failed' | 'rejected';
    error?: string;
    /** Automatic sends already performed for this record. */
    attempts: number;
}
/** Time without an acknowledgement before the client resends automatically. */
export const OUTBOX_ACK_TIMEOUT_MS = 15000;
/** Automatic sends allowed for one record before it stays failed until the user resends. */
export const OUTBOX_MAX_AUTO_ATTEMPTS = 4;
