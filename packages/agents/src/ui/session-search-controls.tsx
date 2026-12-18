import * as React from '@theia/core/shared/react';
import type { SessionSearchFilters } from '../common/agents-types';
import { AgentsIcon } from './icons';

export const MAX_SESSION_SEARCH_QUERY_LENGTH = 200;

/** Defaults of both the sidebar session search and the in-session find bar. */
export const DEFAULT_SESSION_SEARCH_FILTERS: SessionSearchFilters = {
    includeAssistant: true,
    includeUser: true,
    includeToolCalls: false,
    includeSubagent: false
};

export function sessionSearchFiltersAreDefault(filters: SessionSearchFilters): boolean {
    return filters.includeAssistant === DEFAULT_SESSION_SEARCH_FILTERS.includeAssistant
        && filters.includeUser === DEFAULT_SESSION_SEARCH_FILTERS.includeUser
        && filters.includeToolCalls === DEFAULT_SESSION_SEARCH_FILTERS.includeToolCalls
        && filters.includeSubagent === DEFAULT_SESSION_SEARCH_FILTERS.includeSubagent;
}

export interface SessionSearchFiltersPopoverProps {
    filters: SessionSearchFilters;
    onChange: (filters: SessionSearchFilters) => void;
    /** Side of the trigger the popover aligns to; the sidebar row aligns its popover to the left. */
    align?: 'left' | 'right';
    className?: string;
}

/**
 * Filter toggle and its four checkboxes. The popover closes on an outside pointer press and on
 * Escape, which is handled in the capture phase so the surrounding search bar stays open.
 */
export function SessionSearchFiltersPopover(props: SessionSearchFiltersPopoverProps): React.ReactElement {
    const { filters, onChange, align = 'right' } = props;
    const [open, setOpen] = React.useState(false);
    const rootRef = React.useRef<HTMLDivElement>(null);

    React.useEffect(() => {
        if (!open) {
            return undefined;
        }
        const handlePointer = (event: PointerEvent): void => {
            if (!rootRef.current?.contains(event.target as Node)) {
                setOpen(false);
            }
        };
        const handleKey = (event: KeyboardEvent): void => {
            if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                setOpen(false);
            }
        };
        document.addEventListener('pointerdown', handlePointer, true);
        document.addEventListener('keydown', handleKey, true);
        return () => {
            document.removeEventListener('pointerdown', handlePointer, true);
            document.removeEventListener('keydown', handleKey, true);
        };
    }, [open]);

    const update = (key: keyof SessionSearchFilters) => (event: React.ChangeEvent<HTMLInputElement>): void => {
        onChange({ ...filters, [key]: event.target.checked });
    };
    const filtered = !sessionSearchFiltersAreDefault(filters);

    return <div ref={rootRef} className={['arkcode-agents-search-filters', props.className].filter(Boolean).join(' ')}>
        <button
            type="button"
            className={`arkcode-agents-search-filters-button ${open ? 'active' : ''} ${filtered ? 'filtered' : ''}`}
            title="Search filters"
            aria-label="Search filters"
            aria-haspopup="true"
            aria-expanded={open}
            onClick={() => setOpen(current => !current)}
        >
            <AgentsIcon name="filter" size={14} />
        </button>
        {open && <div className={`arkcode-agents-search-filters-popover align-${align}`} role="group" aria-label="Search filters">
            <label className="arkcode-agents-search-filters-option">
                <input type="checkbox" checked={filters.includeAssistant} onChange={update('includeAssistant')} />
                <span>AI messages</span>
            </label>
            <label className="arkcode-agents-search-filters-option">
                <input type="checkbox" checked={filters.includeUser} onChange={update('includeUser')} />
                <span>User messages</span>
            </label>
            <label className="arkcode-agents-search-filters-option">
                <input type="checkbox" checked={filters.includeToolCalls} onChange={update('includeToolCalls')} />
                <span>Tool calls</span>
            </label>
            <label className="arkcode-agents-search-filters-option">
                <input type="checkbox" checked={filters.includeSubagent} onChange={update('includeSubagent')} />
                <span>Sub-agent</span>
            </label>
        </div>}
    </div>;
}

export interface SessionSearchInputRowProps {
    query: string;
    filters: SessionSearchFilters;
    onQueryChange(query: string): void;
    onFiltersChange(filters: SessionSearchFilters): void;
    onClose(): void;
}

/** Search input row of the Sessions sidebar; the shell renders it while the row is open. */
export function SessionSearchInputRow(props: SessionSearchInputRowProps): React.ReactElement {
    const inputRef = React.useRef<HTMLInputElement>(null);

    React.useEffect(() => {
        const input = inputRef.current;
        if (input) {
            input.focus();
            input.select();
        }
    }, []);

    return <div
        className="arkcode-agents-session-search-row"
        role="search"
        aria-label="Search sessions"
        onKeyDown={event => {
            if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                props.onClose();
            }
        }}
    >
        <span className="arkcode-agents-session-search-row-icon" aria-hidden="true"><AgentsIcon name="search" size={14} /></span>
        <input
            ref={inputRef}
            className="arkcode-agents-session-search-row-input"
            type="text"
            placeholder="Search sessions"
            aria-label="Search sessions"
            maxLength={MAX_SESSION_SEARCH_QUERY_LENGTH}
            value={props.query}
            onChange={event => props.onQueryChange(event.target.value)}
            onKeyDown={event => {
                if (event.nativeEvent.isComposing) {
                    return;
                }
                if (event.key === 'Escape') {
                    event.preventDefault();
                    event.stopPropagation();
                    props.onClose();
                }
            }}
        />
        <SessionSearchFiltersPopover
            filters={props.filters}
            onChange={props.onFiltersChange}
            className="arkcode-agents-search-filters-row"
        />
        <button
            type="button"
            className="arkcode-agents-session-search-row-close"
            title="Close session search"
            aria-label="Close session search"
            onClick={props.onClose}
        >
            <AgentsIcon name="x" size={14} />
        </button>
    </div>;
}
