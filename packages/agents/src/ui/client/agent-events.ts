import type { AgentMessage, AgentSnapshot } from '../../common/agents-types';

/**
 * Streaming events arrive as `event` frames with the pi SDK payload.
 * Only the fields the interface needs are read; everything else is ignored.
 */
export interface AgentsStreamEvent {
    type: string;
    message?: AgentMessage;
    toolName?: string;
    name?: string;
    attempt?: number;
    maxAttempts?: number;
    errorMessage?: string;
    finalError?: string;
    success?: boolean;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
    return typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined;
}

function asString(value: unknown): string | undefined {
    return typeof value === 'string' ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function asMessage(value: unknown): AgentMessage | undefined {
    const record = asRecord(value);
    if (!record || typeof record.role !== 'string') return undefined;
    const content = record.content;
    if (typeof content !== 'string' && !Array.isArray(content)) return undefined;
    return record as unknown as AgentMessage;
}

export function readStreamEvent(value: unknown): AgentsStreamEvent | undefined {
    const record = asRecord(value);
    if (!record) return undefined;
    const type = asString(record.type);
    if (!type) return undefined;
    return {
        type,
        message: asMessage(record.message),
        toolName: asString(record.toolName),
        name: asString(record.name),
        attempt: asNumber(record.attempt),
        maxAttempts: asNumber(record.maxAttempts),
        errorMessage: asString(record.errorMessage),
        finalError: asString(record.finalError),
        success: typeof record.success === 'boolean' ? record.success : undefined
    };
}

/** Message events replace the streaming tail exactly like the pi-ark conversation view. */
export function mergeStreamingMessage(snapshot: AgentSnapshot, incoming: AgentMessage, phase: 'start' | 'update' | 'end'): AgentSnapshot {
    const messages = [...snapshot.messages];
    const last = messages.at(-1);
    const replaceLast = phase !== 'start' && last?.role === incoming.role;
    if (replaceLast) messages[messages.length - 1] = incoming;
    else if (last?.timestamp !== incoming.timestamp || last?.role !== incoming.role) messages.push(incoming);
    return {
        ...snapshot,
        messages,
        totalDisplayMessages: snapshot.totalDisplayMessages + Math.max(0, messages.length - snapshot.messages.length),
        isStreaming: true,
        isIdle: false
    };
}

/**
 * Compare the parts of a streaming message that remain visible when reasoning is hidden.
 * Two messages with the same visible content only differ in thinking blocks, usage or other
 * data that the transcript does not show while reasoning stays collapsed.
 */
export function sameVisibleMessage(left: AgentMessage, right: AgentMessage): boolean {
    if (left === right) return true;
    if (left.role !== right.role || left.timestamp !== right.timestamp) return false;
    if (left.stopReason !== right.stopReason || left.errorMessage !== right.errorMessage) return false;
    if (left.model !== right.model || left.responseModel !== right.responseModel) return false;
    const leftBlocks = visibleContentBlocks(left.content);
    const rightBlocks = visibleContentBlocks(right.content);
    if (leftBlocks.length !== rightBlocks.length) return false;
    for (let index = 0; index < leftBlocks.length; index += 1) {
        const before = leftBlocks[index] as Record<string, unknown>;
        const after = rightBlocks[index] as Record<string, unknown>;
        if (before.type !== after.type) return false;
        if (before.type === 'text') {
            if (before.text !== after.text) return false;
        } else if (before.type === 'image') {
            if (before.data !== after.data || before.mimeType !== after.mimeType) return false;
        } else if (before.type === 'toolCall') {
            if (before.id !== after.id || before.name !== after.name) return false;
            if (JSON.stringify(before.arguments ?? null) !== JSON.stringify(after.arguments ?? null)) return false;
        } else if (JSON.stringify(before) !== JSON.stringify(after)) {
            return false;
        }
    }
    return true;
}

function visibleContentBlocks(content: AgentMessage['content']): readonly Record<string, unknown>[] {
    const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content || [];
    return blocks.filter(block => block?.type !== 'thinking') as unknown as readonly Record<string, unknown>[];
}

/** Apply one streaming event; returns the same object when the event has no visible effect. */
export function applyStreamingEvent(snapshot: AgentSnapshot, event: AgentsStreamEvent): AgentSnapshot {
    if ((event.type === 'message_start' || event.type === 'message_update' || event.type === 'message_end') && event.message) {
        const phase = event.type === 'message_start' ? 'start' : event.type === 'message_end' ? 'end' : 'update';
        return mergeStreamingMessage(snapshot, event.message, phase);
    }
    if (event.type === 'agent_start' || event.type === 'tool_execution_start' || event.type === 'auto_retry_start') {
        return snapshot.isStreaming && !snapshot.isIdle ? snapshot : { ...snapshot, isStreaming: true, isIdle: false };
    }
    if (event.type === 'agent_settled') {
        return !snapshot.isStreaming && snapshot.isIdle ? snapshot : { ...snapshot, isStreaming: false, isIdle: true };
    }
    if (event.type === 'session_info_changed' && event.name !== undefined) {
        return snapshot.name === event.name ? snapshot : { ...snapshot, name: event.name };
    }
    return snapshot;
}
