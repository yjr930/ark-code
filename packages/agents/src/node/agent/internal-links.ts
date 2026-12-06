export interface AgentLinkTarget {
    workspaceId?: string;
    sessionId?: string;
    messageId?: string;
    leafEntryId?: string;
}

export const AGENT_LINK_SCHEME = 'agent';

export function validMessageTarget(value: string | null): string | undefined {
    const target = value?.trim();
    return target && (/^m[0-9a-z]{6}$/.test(target) || /^[1-9]\d*$/.test(target)) ? target : undefined;
}

export function validLeafEntryId(value: string | null | undefined): string | undefined {
    return value && /^[a-zA-Z0-9_-]{1,128}$/.test(value) ? value : undefined;
}

export function workspaceLink(workspaceId: string): string {
    return `${AGENT_LINK_SCHEME}://workspace/${encodeURIComponent(workspaceId)}`;
}

export function sessionLink(workspaceId: string, sessionId: string): string {
    return `${workspaceLink(workspaceId)}/session/${encodeURIComponent(sessionId)}`;
}

export function messageLink(workspaceId: string, sessionId: string, messageId: string): string {
    return `${sessionLink(workspaceId, sessionId)}/message/${encodeURIComponent(messageId)}`;
}

export function pinnedLink(link: string, leafEntryId?: string): string {
    return leafEntryId ? `${link.split('?', 1)[0]}?leafEntryId=${encodeURIComponent(leafEntryId)}` : link;
}

function decodeSegment(segment: string | undefined): string | undefined {
    if (segment === undefined) {
        return undefined;
    }
    try {
        const decoded = decodeURIComponent(segment);
        if (!decoded.trim() || /[/\\\u0000]/.test(decoded) || decoded === '.' || decoded === '..') {
            return undefined;
        }
        return decoded;
    } catch {
        return undefined;
    }
}

/**
 * Parses `agent://workspace/<id>/session/<id>/message/<id>` and the workspace-less
 * `agent://session/<id>/message/<id>` form. The optional `leafEntryId` query pins a history branch.
 */
export function parseAgentLink(value: string): AgentLinkTarget | undefined {
    const trimmed = value.trim();
    const [path, query, extra] = trimmed.split('?');
    if (extra !== undefined) {
        return undefined;
    }
    const params = new URLSearchParams(query);
    if ([...params.keys()].some((key) => key !== 'leafEntryId') || params.getAll('leafEntryId').length > 1) {
        return undefined;
    }
    const leafEntryId = validLeafEntryId(params.get('leafEntryId'));
    if (query !== undefined && !leafEntryId) {
        return undefined;
    }
    const withWorkspace = new RegExp(
        `^${AGENT_LINK_SCHEME}:\\/\\/workspace\\/([^/?#]+)(?:\\/session\\/([^/?#]+)(?:\\/message\\/([^/?#]+))?)?$`
    ).exec(path);
    const withoutWorkspace = new RegExp(
        `^${AGENT_LINK_SCHEME}:\\/\\/session\\/([^/?#]+)(?:\\/message\\/([^/?#]+))?$`
    ).exec(path);
    const raw = withWorkspace ?? withoutWorkspace;
    if (!raw) {
        return undefined;
    }
    const workspaceId = withWorkspace ? decodeSegment(raw[1]) : undefined;
    const sessionSegment = withWorkspace ? raw[2] : raw[1];
    const messageSegment = withWorkspace ? raw[3] : raw[2];
    const sessionId = decodeSegment(sessionSegment);
    if (sessionSegment !== undefined && !sessionId) {
        return undefined;
    }
    const messageId = validMessageTarget(messageSegment ?? null);
    if (messageSegment !== undefined && !messageId) {
        return undefined;
    }
    if (leafEntryId && !sessionId) {
        return undefined;
    }
    return {
        ...(workspaceId ? { workspaceId } : {}),
        ...(sessionId ? { sessionId, messageId, ...(leafEntryId ? { leafEntryId } : {}) } : {})
    };
}
