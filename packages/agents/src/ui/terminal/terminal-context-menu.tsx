import * as React from 'react';

export type TerminalContextMenuEntry =
    | {
        kind: 'item';
        id: string;
        label: string;
        shortcut?: string;
        disabled?: boolean;
        danger?: boolean;
        onSelect(): void;
    }
    | {
        kind: 'separator';
        id: string;
    };

export interface TerminalContextMenuProps {
    x: number;
    y: number;
    label: string;
    items: TerminalContextMenuEntry[];
    onClose(): void;
}

/**
 * Terminal context menu rendered above the xterm viewport.
 *
 * The menu keeps the current terminal selection while open and moves focus between enabled
 * menu items with the arrow keys. Escape or a click outside closes the menu through `onClose`,
 * which returns focus to the terminal pane.
 */
export function TerminalContextMenu(props: TerminalContextMenuProps): React.ReactElement {
    const menuRef = React.useRef<HTMLDivElement>(null);
    const closeRef = React.useRef(props.onClose);
    closeRef.current = props.onClose;
    const [position, setPosition] = React.useState({ left: props.x, top: props.y });

    React.useLayoutEffect(() => {
        const menu = menuRef.current;
        if (!menu) {
            return;
        }
        const rect = menu.getBoundingClientRect();
        const margin = 8;
        const left = Math.min(Math.max(margin, props.x), Math.max(margin, window.innerWidth - rect.width - margin));
        const top = Math.min(Math.max(margin, props.y), Math.max(margin, window.innerHeight - rect.height - margin));
        setPosition(current => current.left === left && current.top === top ? current : { left, top });
    }, [props.x, props.y, props.items.length]);

    React.useEffect(() => {
        const menu = menuRef.current;
        if (!menu) {
            return;
        }
        const first = menu.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)');
        (first ?? menu).focus();
    }, []);

    React.useEffect(() => {
        const onOutside = (event: MouseEvent): void => {
            if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
                closeRef.current();
            }
        };
        window.addEventListener('mousedown', onOutside, true);
        window.addEventListener('click', onOutside, true);
        return () => {
            window.removeEventListener('mousedown', onOutside, true);
            window.removeEventListener('click', onOutside, true);
        };
    }, []);

    const focusItem = (step: 1 | -1, edge?: 'first' | 'last'): void => {
        const menu = menuRef.current;
        if (!menu) {
            return;
        }
        const buttons = Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'));
        if (buttons.length === 0) {
            return;
        }
        const active = document.activeElement instanceof HTMLButtonElement ? buttons.indexOf(document.activeElement) : -1;
        let next: number;
        if (edge === 'first') {
            next = 0;
        } else if (edge === 'last') {
            next = buttons.length - 1;
        } else if (active < 0) {
            next = step > 0 ? 0 : buttons.length - 1;
        } else {
            next = (active + step + buttons.length) % buttons.length;
        }
        buttons[next]?.focus();
    };

    const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
        if (event.key === 'ArrowDown') {
            event.preventDefault();
            focusItem(1);
            return;
        }
        if (event.key === 'ArrowUp') {
            event.preventDefault();
            focusItem(-1);
            return;
        }
        if (event.key === 'Home') {
            event.preventDefault();
            focusItem(1, 'first');
            return;
        }
        if (event.key === 'End') {
            event.preventDefault();
            focusItem(-1, 'last');
            return;
        }
        if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            closeRef.current();
            return;
        }
        if (event.key === 'Tab') {
            event.preventDefault();
            closeRef.current();
            return;
        }
        if (event.key === 'Enter' || event.key === ' ') {
            const active = document.activeElement;
            if (active instanceof HTMLButtonElement
                && menuRef.current?.contains(active)
                && active.getAttribute('role') === 'menuitem'
                && !active.disabled) {
                event.preventDefault();
                active.click();
            }
        }
    };

    return <div
        ref={menuRef}
        className="arkcode-terminal-context-menu"
        role="menu"
        aria-label={props.label}
        tabIndex={-1}
        style={{ left: position.left, top: position.top }}
        onKeyDown={onKeyDown}
        onContextMenu={event => event.preventDefault()}
    >
        {props.items.map(entry => {
            if (entry.kind === 'separator') {
                return <div key={entry.id} className="arkcode-terminal-context-menu-separator" role="separator" aria-orientation="horizontal" />;
            }
            const className = ['arkcode-terminal-context-menu-item', entry.danger ? 'danger' : ''].filter(Boolean).join(' ');
            return <button
                key={entry.id}
                type="button"
                role="menuitem"
                tabIndex={-1}
                disabled={entry.disabled}
                className={className}
                onClick={() => {
                    if (!entry.disabled) {
                        entry.onSelect();
                    }
                }}
            >
                <span>{entry.label}</span>
                {entry.shortcut && <span className="arkcode-terminal-context-menu-shortcut">{entry.shortcut}</span>}
            </button>;
        })}
    </div>;
}
