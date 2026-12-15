import * as React from 'react';
import { AgentsIcon } from '../icons';

export interface TerminalFindBarProps {
    query: string;
    /** Changes when the find action is requested again, so the input takes focus. */
    focusToken: number;
    onQueryChange(query: string): void;
    onFind(backward: boolean): void;
    onClose(): void;
}

/** Find bar of the active terminal; keyboard input stays in its field until it closes. */
export function TerminalFindBar(props: TerminalFindBarProps): React.ReactElement {
    const inputRef = React.useRef<HTMLInputElement>(null);

    React.useEffect(() => {
        const input = inputRef.current;
        if (!input) {
            return;
        }
        input.focus();
        input.select();
    }, [props.focusToken]);

    return <div className="arkcode-terminal-find" role="search" aria-label="Find in terminal">
        <input
            ref={inputRef}
            type="text"
            className="arkcode-terminal-find-input"
            aria-label="Find in terminal"
            placeholder="Find in terminal"
            spellCheck={false}
            autoComplete="off"
            value={props.query}
            onChange={event => props.onQueryChange(event.target.value)}
            onKeyDown={event => {
                if (event.key === 'Escape') {
                    event.preventDefault();
                    event.stopPropagation();
                    props.onClose();
                    return;
                }
                if (event.key === 'Enter') {
                    event.preventDefault();
                    event.stopPropagation();
                    props.onFind(event.shiftKey);
                }
            }}
        />
        <button
            type="button"
            className="arkcode-terminal-find-button"
            aria-label="Previous match"
            title="Previous match (Shift+Enter)"
            onClick={() => props.onFind(true)}
        ><AgentsIcon name="chevron-up" size={14} /></button>
        <button
            type="button"
            className="arkcode-terminal-find-button"
            aria-label="Next match"
            title="Next match (Enter)"
            onClick={() => props.onFind(false)}
        ><AgentsIcon name="chevron-down" size={14} /></button>
        <button
            type="button"
            className="arkcode-terminal-find-button"
            aria-label="Close find"
            title="Close find (Escape)"
            onClick={props.onClose}
        ><AgentsIcon name="x" size={14} /></button>
    </div>;
}
