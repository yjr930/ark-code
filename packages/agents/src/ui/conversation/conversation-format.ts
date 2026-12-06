import type { AgentMessage, ContentBlock } from '../../common/agents-types';
import { contentBlocks } from './conversation-segments';

const numberFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2, useGrouping: false });

export function formatNumber(value: number): string {
    return numberFormat.format(value);
}

export function formatMessageTime(timestamp: number | undefined): { dateTime: string; label: string } | undefined {
    if (timestamp === undefined) return undefined;
    const date = new Date(timestamp);
    if (!Number.isFinite(date.getTime())) return undefined;
    const pad = (value: number) => String(value).padStart(2, '0');
    return {
        dateTime: date.toISOString(),
        label: `${String(date.getFullYear()).padStart(4, '0')}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
    };
}

export function messageMarkdown(message: AgentMessage): string {
    return contentBlocks(message.content).filter(block => block.type === 'text' && block.text).map(block => block.text).join('\n\n');
}

export function hasTextFeedContent(message: AgentMessage): boolean {
    if (message.role === 'user') return true;
    return contentBlocks(message.content).some(block => block.type === 'text' ? Boolean(block.text?.trim()) : block.type === 'thinking' ? Boolean(block.thinking?.trim()) : block.type === 'image');
}

export function hasAssistantFooterContent(message: AgentMessage): boolean {
    return message.role === 'assistant' && contentBlocks(message.content).some(block => block.type === 'text' ? Boolean(block.text?.trim()) : block.type === 'image');
}

export function toolCallPreview(call: ContentBlock): string {
    const argumentsValue = call.arguments || {};
    for (const key of ['command', 'path', 'filePath', 'file_path', 'query', 'pattern', 'url']) {
        const value = argumentsValue[key];
        if (typeof value === 'string' && value.trim()) return value.trim().replace(/\s+/g, ' ');
    }
    return JSON.stringify(argumentsValue);
}

export function toolResultPreview(message: AgentMessage): string {
    const text = contentBlocks(message.content).find(block => block.type === 'text' && block.text?.trim())?.text;
    if (text) return text.trim().replace(/\s+/g, ' ');
    if (contentBlocks(message.content).some(block => block.type === 'image')) return 'Image result';
    return 'Empty result';
}

export function formatToolArgumentValue(value: unknown, depth = 0): string {
    if (value === null) return 'null';
    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
    const indent = '  '.repeat(depth);
    if (Array.isArray(value)) {
        return value.length
            ? value.map(item => typeof item === 'object' && item !== null ? `${indent}-\n${formatToolArgumentValue(item, depth + 1)}` : `${indent}- ${formatToolArgumentValue(item, 0)}`).join('\n')
            : 'No values';
    }
    if (typeof value === 'object') {
        const entries = Object.entries(value as Record<string, unknown>);
        return entries.length
            ? entries.map(([key, item]) => typeof item === 'object' && item !== null ? `${indent}${key}:\n${formatToolArgumentValue(item, depth + 1)}` : `${indent}${key}: ${formatToolArgumentValue(item, 0)}`).join('\n')
            : 'No values';
    }
    return String(value);
}

export function compactDuration(durationMs: number | undefined): string {
    if (durationMs === undefined) return '—';
    if (durationMs < 60_000) return `${(durationMs / 1000).toFixed(1)}s`;
    return `${Math.floor(durationMs / 60_000)}m ${Math.round(durationMs % 60_000 / 1000)}s`;
}

export function errorText(reason: unknown, fallback: string): string {
    if (reason instanceof Error && reason.message) return reason.message;
    if (typeof reason === 'string' && reason.trim()) return reason;
    return fallback;
}
