import * as React from 'react';
import type { ToolApprovalRequest } from '../../common/agents-types';
import { AgentsIcon } from '../icons';

export interface ApprovalCardProps {
    request: ToolApprovalRequest;
    /** A decision for this request is already being sent. */
    busy: boolean;
    /** Title of the Session the reader sees; another title marks a delegated request. */
    currentSessionTitle?: string;
    onApprove: (request: ToolApprovalRequest) => void;
    onDeny: (request: ToolApprovalRequest) => void;
}

/** Age of the request in whole seconds, so the card shows how long the Run has been paused. */
function waitingLabel(requestedAt: number, now: number): string {
    if (!Number.isFinite(requestedAt) || requestedAt <= 0) return 'Waiting';
    const seconds = Math.max(0, Math.round((now - requestedAt) / 1000));
    if (seconds < 60) return `Waiting ${seconds}s`;
    if (seconds < 3600) return `Waiting ${Math.floor(seconds / 60)}m ${seconds % 60}s`;
    return `Waiting ${Math.floor(seconds / 3600)}h ${Math.floor(seconds % 3600 / 60)}m`;
}

/**
 * Inline decision for a bash command that deletes files. The card sits in the Session that
 * owns the decision, so a delegated command names the SubAgent Session that requested it.
 */
export function ApprovalCard(props: ApprovalCardProps): React.ReactElement {
    const { request, busy } = props;
    const [now, setNow] = React.useState(() => Date.now());

    React.useEffect(() => {
        const timer = window.setInterval(() => setNow(Date.now()), 1000);
        return () => window.clearInterval(timer);
    }, []);

    const delegatedTitle = request.sessionTitle && request.sessionTitle !== props.currentSessionTitle
        ? request.sessionTitle
        : undefined;
    return <article
        className="arkcode-agents-approval-card"
        data-approval-id={request.approvalId}
        aria-label="Delete command waiting for approval"
    >
        <header className="arkcode-agents-approval-header">
            <span className="arkcode-agents-approval-icon"><AgentsIcon name="warning" size={16} /></span>
            <div className="arkcode-agents-approval-title">
                <strong>Delete command needs approval</strong>
                <span>{request.toolName} · {waitingLabel(request.requestedAt, now)}</span>
            </div>
            <span className="arkcode-agents-approval-state">Waiting</span>
        </header>
        <pre className="arkcode-agents-approval-command">{request.command || 'No command recorded'}</pre>
        <div className="arkcode-agents-approval-meta">
            <span>Detected <code>{request.matched}</code></span>
            {delegatedTitle && <span className="arkcode-agents-approval-session">Requested by {delegatedTitle}</span>}
        </div>
        <div className="arkcode-agents-approval-actions">
            <button type="button" className="arkcode-agents-secondary-button" disabled={busy} onClick={() => props.onDeny(request)}>
                <AgentsIcon name="x" size={14} />Deny
            </button>
            <button type="button" className="arkcode-agents-primary-button" disabled={busy} onClick={() => props.onApprove(request)}>
                <AgentsIcon name="check" size={14} />Approve
            </button>
        </div>
    </article>;
}
