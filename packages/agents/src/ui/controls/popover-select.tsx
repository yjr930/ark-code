import * as React from 'react';
import { AgentsIcon } from '../icons';

/** One row of a `PopoverSelect` menu; `description` renders as a second muted line. */
export interface PopoverSelectOption {
    value: string;
    label: string;
    description?: string;
    /**
     * Renders the row muted and inert. A click on the row leaves `onChange` uncalled and the menu
     * open, and the keyboard highlight steps over the row. A caller uses this for a placeholder row
     * such as `Select a retention…`.
     */
    disabled?: boolean;
}

/** A labelled block of rows, the `PopoverSelect` form of a native `<optgroup>`. */
export interface PopoverSelectGroup {
    /** Drawn as an uppercase micro label above the rows of this group. */
    label: string;
    options: PopoverSelectOption[];
}

export interface PopoverSelectProps {
    /** `aria-label` of the trigger and of the opened listbox. */
    ariaLabel: string;
    value: string;
    /**
     * Flat row list. The menu reads `options` when the array holds at least one entry, so a caller
     * supplies `options` or `groups` and the menu renders one of the two forms for the whole menu.
     */
    options?: PopoverSelectOption[];
    /**
     * Grouped rows. The menu reads `groups` only when `options` holds no entry. The menu renders no
     * group when the groups hold no row at all, and the `emptyText` entry takes the menu in that case.
     */
    groups?: PopoverSelectGroup[];
    onChange: (value: string) => void;
    /** Extra class on the root, so a caller can size the trigger without touching the shared rules. */
    className?: string;
    disabled?: boolean;
    title?: string;
    /** The composer toolbar sits at the bottom edge, so its menu opens above the trigger. */
    direction?: 'up' | 'down';
    /** Shown in the menu when the menu holds no row, for `options` and for `groups`. */
    emptyText?: string;
    /** Shown on the trigger when no option matches `value`. */
    placeholder?: string;
    /** Draws the accent check icon on the selected row. */
    showCheck?: boolean;
    /**
     * Menu width against the trigger width. `content` (default) keeps the menu at least as wide as
     * the trigger and lets the menu grow with its rows, which is the composer and the rail behaviour.
     * `trigger` holds the menu at the trigger width, so a narrow row keeps the menu inside its box
     * and the rows truncate. `auto` lets the menu shrink below the trigger width to the row width,
     * so a wide field with short labels shows a short menu.
     */
    menuWidth?: 'trigger' | 'content' | 'auto';
}

/**
 * A select control drawn as a button plus a floating list, so the open state follows the agent
 * surface tokens instead of the browser native list. The trigger keeps the box and the chevron of
 * the session model trigger, and the caller sizes it through `className`.
 *
 * Keyboard: `ArrowDown` and `ArrowUp` open the menu and move the highlight, wrapping at both ends,
 * `Enter` takes the highlighted row, and `Escape` closes the menu and returns focus to the trigger.
 * The highlight steps over a disabled row. Focus stays on the trigger, so the menu holds no focus
 * trap and a Tab press leaves the control.
 */
export function PopoverSelect(props: PopoverSelectProps): React.ReactElement {
    const [open, setOpen] = React.useState(false);
    const [highlight, setHighlight] = React.useState(-1);
    const rootRef = React.useRef<HTMLDivElement>(null);
    const triggerRef = React.useRef<HTMLButtonElement>(null);
    const rowRefs = React.useRef<Array<HTMLButtonElement | null>>([]);
    const listId = React.useId();
    const direction = props.direction ?? 'down';
    const menuWidth = props.menuWidth ?? 'content';

    const flatList = props.options ?? [];
    const groups = props.groups ?? [];
    const groupForm = flatList.length === 0 && groups.length > 0;

    // The rows of the menu in render order, so the highlight index and the trigger label share one list.
    const rows = React.useMemo<PopoverSelectOption[]>(() => {
        if (flatList.length > 0) return flatList;
        const collected: PopoverSelectOption[] = [];
        for (const group of groups) collected.push(...group.options);
        return collected;
    }, [flatList, groups]);

    const selected = rows.find(option => option.value === props.value);
    const hasRows = rows.length > 0;
    const enabledIndexes = rows.map((option, index) => option.disabled ? -1 : index).filter(index => index >= 0);

    // The opening effect reads the latest rows and value without re-running on every caller render.
    const rowsRef = React.useRef(rows);
    rowsRef.current = rows;
    const valueRef = React.useRef(props.value);
    valueRef.current = props.value;

    React.useEffect(() => {
        if (!open) {
            setHighlight(-1);
            return;
        }
        const current = rowsRef.current;
        const selectedIndex = current.findIndex(option => option.value === valueRef.current && !option.disabled);
        setHighlight(selectedIndex >= 0 ? selectedIndex : current.findIndex(option => !option.disabled));
    }, [open]);

    React.useEffect(() => {
        if (!open || highlight < 0) return;
        rowRefs.current[highlight]?.scrollIntoView({ block: 'nearest' });
    }, [open, highlight]);

    React.useEffect(() => {
        if (!open) return;
        const onMouseDown = (event: MouseEvent): void => {
            if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
        };
        const onKeyDown = (event: KeyboardEvent): void => {
            if (event.key !== 'Escape') return;
            setOpen(false);
            triggerRef.current?.focus();
        };
        window.addEventListener('mousedown', onMouseDown);
        window.addEventListener('keydown', onKeyDown);
        return () => {
            window.removeEventListener('mousedown', onMouseDown);
            window.removeEventListener('keydown', onKeyDown);
        };
    }, [open]);

    // A control that turns read only while the menu is open cannot accept a choice, so the menu closes.
    React.useEffect(() => {
        if (props.disabled) setOpen(false);
    }, [props.disabled]);

    const choose = (option: PopoverSelectOption): void => {
        if (option.disabled) return;
        setOpen(false);
        props.onChange(option.value);
        triggerRef.current?.focus();
    };

    const moveHighlight = (step: 1 | -1): void => {
        if (enabledIndexes.length === 0) return;
        const position = enabledIndexes.indexOf(highlight);
        const next = position < 0
            ? (step > 0 ? 0 : enabledIndexes.length - 1)
            : (position + step + enabledIndexes.length) % enabledIndexes.length;
        setHighlight(enabledIndexes[next]);
    };

    const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
        if (props.disabled) return;
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            if (!open) {
                setOpen(true);
                return;
            }
            moveHighlight(event.key === 'ArrowDown' ? 1 : -1);
            return;
        }
        if (!open || event.key !== 'Enter') return;
        const option = rows[highlight];
        if (!option || option.disabled) return;
        event.preventDefault();
        choose(option);
    };

    const renderRow = (option: PopoverSelectOption, index: number): React.ReactElement => {
        const active = option.value === props.value;
        const className = [
            'arkcode-agents-popover-select-option',
            active ? 'active' : '',
            index === highlight ? 'highlight' : '',
            option.disabled ? 'disabled' : ''
        ].filter(part => part.length > 0).join(' ');
        return <button
            type="button"
            role="option"
            aria-selected={active}
            aria-disabled={option.disabled ? true : undefined}
            className={className}
            key={option.value}
            ref={node => { rowRefs.current[index] = node; }}
            onClick={() => choose(option)}
            onMouseEnter={() => { if (!option.disabled) setHighlight(index); }}
        >
            <span className="arkcode-agents-popover-select-copy">
                <span>{option.label}</span>
                {option.description && <small>{option.description}</small>}
            </span>
            {active && props.showCheck && <AgentsIcon name="check" size={12} className="arkcode-agents-popover-select-check" />}
        </button>;
    };

    const renderGroups = (): React.ReactElement[] => {
        const blocks: React.ReactElement[] = [];
        let cursor = 0;
        groups.forEach((group, groupIndex) => {
            const start = cursor;
            cursor += group.options.length;
            blocks.push(<div
                className="arkcode-agents-popover-select-group"
                role="group"
                aria-label={group.label}
                key={`${groupIndex}:${group.label}`}
            >
                <div className="arkcode-agents-popover-select-group-label" role="presentation">{group.label}</div>
                {group.options.map((option, offset) => renderRow(option, start + offset))}
            </div>);
        });
        return blocks;
    };

    const rootClassName = ['arkcode-agents-popover-select', open ? 'open' : '', props.className ?? '']
        .filter(part => part.length > 0)
        .join(' ');
    return <div className={rootClassName} ref={rootRef} onKeyDown={onKeyDown}>
        <button
            ref={triggerRef}
            type="button"
            className="arkcode-agents-popover-select-trigger"
            aria-label={props.ariaLabel}
            aria-haspopup="listbox"
            aria-expanded={open}
            aria-controls={open ? listId : undefined}
            title={props.title ?? selected?.label ?? props.placeholder}
            disabled={props.disabled}
            onClick={() => setOpen(current => !current)}
        >
            <span>{selected?.label || props.placeholder || props.ariaLabel}</span>
            <AgentsIcon name="chevron-down" size={12} />
        </button>
        {open && <div className={`arkcode-agents-popover-select-menu ${direction} menu-width-${menuWidth}`} id={listId} role="listbox" aria-label={props.ariaLabel}>
            {hasRows && (groupForm ? renderGroups() : rows.map((option, index) => renderRow(option, index)))}
            {!hasRows && <div className="arkcode-agents-popover-select-empty" role="presentation">{props.emptyText || 'No options available'}</div>}
        </div>}
    </div>;
}
