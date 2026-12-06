import * as React from 'react';
import { AgentsIcon, type AgentsIconName } from './icons';

export interface AgentsDialogProps {
    title: string;
    description?: string;
    icon?: AgentsIconName;
    danger?: boolean;
    onClose: () => void;
    children?: React.ReactNode;
    actions: React.ReactNode;
    labelledBy?: string;
    /** Focus the dialog container when the content has no autofocused child. */
    initialFocus?: 'container';
    /** Wider layout for settings forms. */
    wide?: boolean;
}

export function AgentsDialog(props: AgentsDialogProps): React.ReactElement {
    const generatedId = React.useId();
    const titleId = props.labelledBy || generatedId;
    const dialogRef = React.useRef<HTMLDivElement>(null);
    React.useEffect(() => {
        if (props.initialFocus === 'container') dialogRef.current?.focus();
    }, [props.initialFocus]);
    return <div className="arkcode-agents-dialog-backdrop" role="presentation" onMouseDown={event => {
        if (event.target === event.currentTarget) props.onClose();
    }}>
        <div ref={dialogRef} tabIndex={-1} className={`arkcode-agents-dialog ${props.wide ? 'wide' : ''}`} role="dialog" aria-modal="true" aria-labelledby={titleId} onKeyDown={event => {
            if (event.key === 'Escape') props.onClose();
        }}>
            <div className="arkcode-agents-dialog-header">
                {props.icon && <div className={`arkcode-agents-dialog-icon ${props.danger ? 'danger' : ''}`}><AgentsIcon name={props.icon} size={18} /></div>}
                <div>
                    <h2 id={titleId}>{props.title}</h2>
                    {props.description && <p>{props.description}</p>}
                </div>
            </div>
            {props.children}
            <div className="arkcode-agents-dialog-actions">{props.actions}</div>
        </div>
    </div>;
}

export interface AgentsNameDialogProps {
    title: string;
    description: string;
    label: string;
    initialValue: string;
    submitLabel: string;
    icon?: AgentsIconName;
    onClose: () => void;
    onSubmit: (value: string) => Promise<void> | void;
}

/** Small single-field dialog used for rename and create actions. */
export function AgentsNameDialog(props: AgentsNameDialogProps): React.ReactElement {
    const [value, setValue] = React.useState(props.initialValue);
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState<string>();
    const formId = React.useId();
    const submit = async (event: React.FormEvent) => {
        event.preventDefault();
        const next = value.trim();
        if (!next || busy) return;
        setBusy(true);
        setError(undefined);
        try {
            await props.onSubmit(next);
        } catch (reason) {
            setError(reason instanceof Error && reason.message ? reason.message : 'Cannot save the name.');
            setBusy(false);
        }
    };
    return <AgentsDialog
        title={props.title}
        description={props.description}
        icon={props.icon}
        onClose={props.onClose}
        actions={<>
            <button type="button" className="arkcode-agents-secondary-button" onClick={props.onClose}>Cancel</button>
            <button type="submit" className="arkcode-agents-primary-button" form={formId} disabled={busy || !value.trim()}>{busy ? 'Saving' : props.submitLabel}</button>
        </>}
    >
        <form id={formId} className="arkcode-agents-name-form" onSubmit={event => void submit(event)}>
            <label>{props.label}
                <input autoFocus value={value} onChange={event => setValue(event.target.value)} />
            </label>
            {error && <div className="arkcode-agents-dialog-error" role="status">{error}</div>}
        </form>
    </AgentsDialog>;
}
