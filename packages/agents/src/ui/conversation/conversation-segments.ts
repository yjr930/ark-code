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

/** Tool part of an `mcp__<server>__<tool>` name; the Web UI shortens the same names. */
function mcpToolName(name: string): string | undefined {
    return /^mcp__[\w]+?__([\w]+)$/.exec(name)?.[1];
}

/** Tool names that a codemode script recorded in its own result. */
function recordedToolNames(record: unknown): string[] {
    if (!record || typeof record !== 'object' || !('calls' in record)) return [];
    const calls = (record as { calls?: unknown }).calls;
    if (!Array.isArray(calls)) return [];
    return calls.flatMap(call => {
        const name = call && typeof call === 'object' ? (call as { name?: unknown }).name : undefined;
        return typeof name === 'string' && name ? [name] : [];
    });
}

/**
 * Display label of one tool call, ported from the Web conversation so both UIs name a tool the same
 * way: `mcp__<server>__<tool>` becomes `mcp - <tool>`, and a codemode script lists the tools it called
 * instead of the raw script name. The raw name stays available for titles and the detail area.
 */
export function toolCallLabel(call?: ContentBlock, result?: AgentMessage, liveNestedTools: readonly string[] = []): string {
    const name = call?.name || result?.toolName || 'Tool';
    const direct = mcpToolName(name);
    if (direct) return `mcp - ${direct}`;
    if (name !== 'codemode') return name;
    // The script and the session can each record the same calls. Prefer the script's own ordered list.
    const record = result as unknown as { details?: unknown; nestedCalls?: unknown } | undefined;
    const scriptTools = recordedToolNames(record?.details);
    const sessionTools = scriptTools.length ? scriptTools : recordedToolNames(record?.nestedCalls);
    const tools = sessionTools.length ? sessionTools : liveNestedTools;
    return ['[codemode]', tools.map(tool => {
        const nested = mcpToolName(tool);
        return nested ? `mcp@${nested}` : tool;
    }).join(' | ')].filter(Boolean).join(' ');
}

function hasToolActivity(message: AgentMessage): boolean {
    if (message.role === 'toolResult') return message.toolName !== 'question_background';
    return contentBlocks(message.content).some(block => block.type === 'toolCall' && block.name !== 'question_background');
}

function hasAssistantOutput(message: AgentMessage): boolean {
    return message.role === 'assistant' && contentBlocks(message.content).some(block =>
        block.type === 'text' ? Boolean(block.text?.trim()) : block.type === 'thinking' ? Boolean(block.thinking?.trim()) : block.type === 'image');
}

function isSteeringUser(message: AgentMessage): boolean {
    return message.role === 'user' && message.steering === true;
}

function isInstructionsMessage(message: AgentMessage): boolean {
    return message.instructions === true;
}

/** A result ends its call regardless of success or the status of earlier calls. */
export function collapsedToolCalls(calls: ContentBlock[], resultByCall: ReadonlyMap<ContentBlock, AgentMessage>): ContentBlock[] {
    return calls.filter(call => resultByCall.has(call));
}

/**
 * First tool call of a mixed message that carries visible prose or an image. The tool-sequence toggle
 * renders directly before this call so the button follows the prose of the message that owns it.
 */
export function toolSequenceToggleAnchor(messages: AgentMessage[], calls: ContentBlock[]): ContentBlock | undefined {
    for (const message of messages) {
        const blocks = contentBlocks(message.content);
        const mixed = blocks.some(block =>
            block.type === 'text' ? Boolean(block.text?.trim()) :
            block.type === 'image' ? Boolean(block.data && block.mimeType) : false);
        if (!mixed) continue;
        const anchor = blocks.find(block => block.type === 'toolCall' && calls.includes(block));
        if (anchor) return anchor;
    }
    return undefined;
}

export function buildToolCallGroups(messages: AgentMessage[], pairedResults: ReadonlySet<AgentMessage>, resultByCall?: ReadonlyMap<ContentBlock, AgentMessage>): ToolCallGroup[] {
    const isPinnedCall = (call: ContentBlock): boolean => {
        const name = call.name;
        const toolName = resultByCall?.get(call)?.toolName;
        return name === 'subagent' || name === 'question' || name === 'question_background'
            || toolName === 'subagent' || toolName === 'question' || toolName === 'question_background';
    };
    const groups: ToolCallGroup[] = [];
    let current: Extract<ToolCallGroup, { type: 'tools' }> | undefined;
    // Only associate standalone reasoning with a sequence once the next call arrives.
    const reasoning: AgentMessage[] = [];
    const flushReasoning = () => {
        for (const message of reasoning) groups.push({ type: 'message', message });
        reasoning.length = 0;
    };
    for (const message of messages) {
        if (pairedResults.has(message)) continue;
        const content = contentBlocks(message.content);
        const assistant = message.role === 'assistant' && !isInstructionsMessage(message);
        if (assistant && content.some(block => block.type === 'thinking') &&
            content.every(block => block.type === 'thinking' || block.type === 'text' && !block.text?.trim())) {
            reasoning.push(message);
            continue;
        }
        // Background questions keep their own UI even when another call shares their message.
        const calls = assistant ? content.filter(block => block.type === 'toolCall' && block.name !== 'question_background') : [];
        if (!calls.length) {
            flushReasoning();
            current = undefined;
            groups.push({ type: 'message', message });
            continue;
        }
        // A subagent or question call owns a group so the runs before and after it stay separate.
        if (calls.some(isPinnedCall)) {
            groups.push({ type: 'tools', messages: [...reasoning, message], calls });
            reasoning.length = 0;
            current = undefined;
            continue;
        }
        const mixed = content.some(block => block.type === 'image' || block.type === 'text' && block.text?.trim());
        if (!current || mixed) {
            current = { type: 'tools', messages: [], calls: [] };
            groups.push(current);
        }
        current.messages.push(...reasoning, message);
        reasoning.length = 0;
        current.calls.push(...calls);
        if (mixed) current = undefined;
    }
    flushReasoning();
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
        if (isInstructionsMessage(messages[index])) {
            segments.push({ type: 'message', message: messages[index], key: `instructions-${index}` });
            index += 1;
            continue;
        }
        const turnStart = index;
        while (index < messages.length && messages[index].role === 'user' && !isSteeringUser(messages[index])) {
            segments.push({ type: 'message', message: messages[index], key: `user-${index}` });
            index += 1;
        }
        const responseStart = index;
        let responseEnd = responseStart;
        // A steering message joins the reply it interrupted; only a plain user message starts a new turn.
        while (responseEnd < messages.length && !(messages[responseEnd].role === 'user' && !isSteeringUser(messages[responseEnd]))) responseEnd += 1;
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
            let collapseEnd = lastTool + 1;
            while (collapseEnd < response.length && isSteeringUser(response[collapseEnd])) collapseEnd += 1;
            const collapsed = response.slice(0, collapseEnd);
            const lastMessage = collapsed[collapsed.length - 1];
            responseSegments.push({ type: 'collapsed', messages: collapsed, finalMessage: lastMessage, key: `run-${turnStart}`, toolMessages: collapsed.filter(hasToolActivity).length, duration: durationLabel(collapsed, lastMessage), active: true });
            response.slice(collapseEnd).forEach((item, itemIndex) => responseSegments.push({ type: 'message', message: item, key: `final-${turnStart}-${itemIndex}` }));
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
        const firstResponseSegment = responseSegments.find((segment): segment is Extract<ConversationSegment, { type: 'message' | 'collapsed' }> =>
            segment.type !== 'warning' && !(segment.type === 'message' && segment.message.role === 'user'));
        if (firstResponseSegment) firstResponseSegment.aiStart = true;
        segments.push(...responseSegments);
        index = responseEnd;
    }
    return segments;
}
