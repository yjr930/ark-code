import * as React from 'react';
import { AgentsDialog } from '../dialog';
import type { TerminalPasteConfirmation } from './terminal-client';

/** Keeps Tab focus inside the modal dialog so the terminal behind it receives no keys. */
function useDialogTabTrap(anchorRef: React.RefObject<HTMLButtonElement>): void {
    React.useEffect(() => {
        const onKeyDown = (event: KeyboardEvent): void => {
            if (event.key !== 'Tab') {
                return;
            }
            const dialog = anchorRef.current?.closest<HTMLElement>('.arkcode-agents-dialog');
            if (!dialog) {
                return;
            }
            const focusable = Array.from(dialog.querySelectorAll<HTMLElement>(
                'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])'
            )).filter(element => element.getClientRects().length > 0);
            if (focusable.length === 0) {
                event.preventDefault();
                return;
            }
            const first = focusable[0];
            const last = focusable[focusable.length - 1];
            const active = document.activeElement;
            if (event.shiftKey) {
                if (active === first || !(active instanceof Node) || !dialog.contains(active)) {
                    event.preventDefault();
                    last.focus();
                }
            } else if (active === last || !(active instanceof Node) || !dialog.contains(active)) {
                event.preventDefault();
                first.focus();
            }
        };
        document.addEventListener('keydown', onKeyDown, true);
        return () => document.removeEventListener('keydown', onKeyDown, true);
    }, [anchorRef]);
}

export interface TerminalPasteDialogProps {
    /** Current terminal title. */
    title: string;
    request: TerminalPasteConfirmation;
    onCancel(): void;
    onConfirm(): void;
}

/** Confirmation shown before a multi-line paste reaches the terminal. */
export function TerminalPasteDialog(props: TerminalPasteDialogProps): React.ReactElement {
    const cancelRef = React.useRef<HTMLButtonElement>(null);
    useDialogTabTrap(cancelRef);
    React.useEffect(() => {
        cancelRef.current?.focus();
    }, []);
    const lineLabel = props.request.lineCount === 1 ? '1 line' : `${props.request.lineCount} lines`;
    return <AgentsDialog
        title={props.title}
        description={`Paste ${lineLabel} into this terminal?`}
        icon="clipboard"
        onClose={props.onCancel}
        actions={<>
            <button ref={cancelRef} type="button" className="arkcode-agents-secondary-button" autoFocus onClick={props.onCancel}>Cancel</button>
            <button type="button" className="arkcode-agents-primary-button" onClick={props.onConfirm}>Paste</button>
        </>}
    >
        <div className="arkcode-terminal-paste-dialog">
            <span className="arkcode-terminal-dialog-meta">{lineLabel} will be pasted into the terminal.</span>
            <pre className="arkcode-terminal-paste-preview">{props.request.preview.join('\n')}</pre>
            {props.request.lineCount > props.request.preview.length && <span className="arkcode-terminal-dialog-more">
                Showing the first {props.request.preview.length} lines.
            </span>}
        </div>
    </AgentsDialog>;
}

export interface TerminalCloseDialogProps {
    title: string;
    onCancel(): void;
    onConfirm(): void;
}

/** Confirmation shown before closing a terminal whose command is still running. */
export function TerminalCloseDialog(props: TerminalCloseDialogProps): React.ReactElement {
    const cancelRef = React.useRef<HTMLButtonElement>(null);
    useDialogTabTrap(cancelRef);
    React.useEffect(() => {
        cancelRef.current?.focus();
    }, []);
    return <AgentsDialog
        title="Close running terminal?"
        description={`Close "${props.title}"? A command is still running in this terminal.`}
        icon="warning"
        danger
        onClose={props.onCancel}
        actions={<>
            <button ref={cancelRef} type="button" className="arkcode-agents-secondary-button" autoFocus onClick={props.onCancel}>Cancel</button>
            <button type="button" className="arkcode-agents-danger-button" onClick={props.onConfirm}>Close</button>
        </>}
    />;
}
