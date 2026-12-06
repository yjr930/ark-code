import type { AgentMessage, ContentBlock } from '../../common/agents-types';

/**
 * Turn segmentation ported from pi-ark `apps/web/src/conversation.ts`.
 * Input and output are plain data so both shells render identical turns.
 */
export type ConversationSegment =
    | { type: 'message'; message: AgentMessage; key: string; aiStart?: boolean }
    | { type: 'collapsed'; messages: AgentMessage[]; finalMessage: AgentMessage; key: string; toolMessages: number; duration: string; active: boolean; aiStart?: boolean }
    | { type: 'warning'; key: string; title: string; detail?: string };

export type ToolCallGroup = { type: 'message'; message: AgentMessage } | { type: 'tools'; messages: AgentMessage[]; calls: ContentBlock[] };

export function contentBlocks(content: AgentMessage['content']): ContentBlock[] {
    return typeof content === 'string' ? [{ type: 'text', text: content }] : content || [];
}

function hasToolActivity(message: AgentMessage): boolean {
    return message.role === 'toolResult' || contentBlocks(message.content).some(block => block.type === 'toolCall');
}

function hasAssistantOutput(message: AgentMessage): boolean {
    return message.role === 'assistant' && contentBlocks(message.content).some(block =>
        block.type === 'text' ? Boolean(block.text?.trim()) : block.type === 'thinking' ? Boolean(block.thinking?.trim()) : block.type === 'image');
}

export function buildToolCallGroups(messages: AgentMessage[], pairedResults: ReadonlySet<AgentMessage>, hideReasoning = false): ToolCallGroup[] {
    const groups: ToolCallGroup[] = [];
    let current: Extract<ToolCallGroup, { type: 'tools' }> | undefined;
    for (const message of messages) {
        if (pairedResults.has(message)) continue;
        const content = contentBlocks(message.content);
        const hiddenReasoningOnly = hideReasoning && message.role === 'assistant' && content.some(block => block.type === 'thinking') && content.every(block => block.type === 'thinking' || block.type === 'text' && !block.text?.trim());
        if (hiddenReasoningOnly) {
            if (current) current.messages.push(message);
            else groups.push({ type: 'message', message });
            continue;
        }
        const calls = content.filter(block => block.type === 'toolCall');
        const toolOnly = message.role === 'assistant' && calls.length > 0 && !calls.some(call => call.name === 'subagent') && content.every(block => block.type === 'toolCall' || block.type === 'text' && !block.text?.trim() || block.type === 'thinking' && (hideReasoning || !block.thinking?.trim()));
        if (!toolOnly) {
            current = undefined;
            groups.push({ type: 'message', message });
            continue;
        }
        if (!current) {
            current = { type: 'tools', messages: [], calls: [] };
            groups.push(current);
        }
        current.messages.push(message);
        current.calls.push(...calls);
    }
    return groups;
}

function durationLabel(messages: AgentMessage[], finalMessage: AgentMessage): string {
    const start = messages.find(message => message.timestamp)?.timestamp;
    const end = finalMessage.timestamp;
    if (!start || !end || end <= start) return 'Took <1s';
    const seconds = Math.max(1, Math.round((end - start) / 1000));
    if (seconds < 60) return `Took ${seconds}s`;
    const minutes = Math.floor(seconds / 60);
    return `Took ${minutes}m ${seconds % 60}s`;
}

export function buildConversationSegments(messages: AgentMessage[], active: boolean): ConversationSegment[] {
    const segments: ConversationSegment[] = [];
    let index = 0;
    while (index < messages.length) {
        const turnStart = index;
        if (messages[index].role === 'user') {
            segments.push({ type: 'message', message: messages[index], key: `user-${index}` });
            index += 1;
        }
        const responseStart = index;
        let responseEnd = responseStart;
        while (responseEnd < messages.length && messages[responseEnd].role !== 'user') responseEnd += 1;
        const response = messages.slice(responseStart, responseEnd);
        const responseSegments: ConversationSegment[] = [];
        const currentTurn = active && responseEnd === messages.length;
        const lastTool = response.reduce((found, item, itemIndex) => hasToolActivity(item) ? itemIndex : found, -1);
        let finalOutput = -1;
        for (let itemIndex = response.length - 1; itemIndex > lastTool; itemIndex -= 1) {
            if (hasAssistantOutput(response[itemIndex])) {
                finalOutput = itemIndex;
                break;
            }
        }
        if (currentTurn && lastTool >= 0) {
            const collapsed = response.slice(0, lastTool + 1);
            const lastMessage = collapsed[collapsed.length - 1];
            responseSegments.push({ type: 'collapsed', messages: collapsed, finalMessage: lastMessage, key: `run-${turnStart}`, toolMessages: collapsed.filter(hasToolActivity).length, duration: durationLabel(collapsed, lastMessage), active: true });
            response.slice(lastTool + 1).forEach((item, itemIndex) => responseSegments.push({ type: 'message', message: item, key: `final-${turnStart}-${itemIndex}` }));
        } else if (!currentTurn && lastTool >= 0 && finalOutput > 0) {
            const collapsed = response.slice(0, finalOutput);
            responseSegments.push({ type: 'collapsed', messages: collapsed, finalMessage: response[finalOutput], key: `run-${turnStart}`, toolMessages: collapsed.filter(hasToolActivity).length, duration: durationLabel(collapsed, response[finalOutput]), active: false });
            response.slice(finalOutput).forEach((item, itemIndex) => responseSegments.push({ type: 'message', message: item, key: `final-${turnStart}-${itemIndex}` }));
        } else if (!currentTurn && lastTool >= 0 && response.length > 0) {
            const lastMessage = response[response.length - 1];
            const failure = [...response].reverse().find(message => message.role === 'assistant' && message.stopReason === 'error' && message.errorMessage);
            responseSegments.push({ type: 'collapsed', messages: response, finalMessage: lastMessage, key: `run-${turnStart}`, toolMessages: response.filter(hasToolActivity).length, duration: durationLabel(response, lastMessage), active: false });
            responseSegments.push({ type: 'warning', key: `warning-${turnStart}`, title: 'Response interrupted', ...(failure?.errorMessage ? { detail: failure.errorMessage } : {}) });
        } else {
            response.forEach((item, itemIndex) => responseSegments.push({ type: 'message', message: item, key: `response-${turnStart}-${itemIndex}` }));
        }
        const firstResponseSegment = responseSegments.find(segment => segment.type !== 'warning');
        if (firstResponseSegment) firstResponseSegment.aiStart = true;
        segments.push(...responseSegments);
        index = responseEnd;
    }
    return segments;
}
