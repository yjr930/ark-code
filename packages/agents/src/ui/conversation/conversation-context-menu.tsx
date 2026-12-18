import * as React from 'react';

export interface ConversationContextMenuItem {
    id: 'copy' | 'copyLink' | 'copyReference';
    label: string;
}

export interface ConversationContextMenuProps {
    left: number;
    top: number;
    anchorTop: number;
    items: readonly ConversationContextMenuItem[];
    index: number;
    onSelect(item: ConversationContextMenuItem): void;
    onHover(index: number): void;
    onClose(): void;
}

/**
 * Right-click menu of a transcript selection. It keeps itself inside the viewport, flipping above
 * the anchor when the space below is too small, and closes on Escape, an outside pointer, scroll
 * and window blur.
 */
export function ConversationContextMenu(props: ConversationContextMenuProps): React.ReactElement {
    const menuRef = React.useRef<HTMLDivElement>(null);
    const [position, setPosition] = React.useState({ left: props.left, top: props.top });

    React.useEffect(() => {
        setPosition({ left: props.left, top: props.top });
    }, [props.left, props.top]);

    React.useEffect(() => {
        const onKeyDown = (event: KeyboardEvent): void => {
            if (event.key === 'Escape') {
                event.preventDefault();
                props.onClose();
            }
        };
        const onPointerDown = (event: Event): void => {
            if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
                props.onClose();
            }
        };
        const onScroll = (): void => props.onClose();
        const onBlur = (): void => props.onClose();
        window.addEventListener('keydown', onKeyDown, true);
        window.addEventListener('pointerdown', onPointerDown, true);
        window.addEventListener('scroll', onScroll, true);
        window.addEventListener('blur', onBlur);
        return () => {
            window.removeEventListener('keydown', onKeyDown, true);
            window.removeEventListener('pointerdown', onPointerDown, true);
            window.removeEventListener('scroll', onScroll, true);
            window.removeEventListener('blur', onBlur);
        };
    }, [props.onClose]);

    React.useLayoutEffect(() => {
        const menu = menuRef.current;
        if (!menu) return;
        const rect = menu.getBoundingClientRect();
        const margin = 8;
        const maxLeft = Math.max(margin, window.innerWidth - rect.width - margin);
        const left = Math.max(margin, Math.min(props.left, maxLeft));
        const below = props.top;
        const top = below + rect.height > window.innerHeight - margin
            ? Math.max(margin, props.anchorTop - rect.height - 4)
            : Math.max(margin, below);
        if (Math.abs(left - position.left) > 0.5 || Math.abs(top - position.top) > 0.5) {
            setPosition({ left, top });
        }
    }, [props.left, props.top, props.anchorTop, position.left, position.top]);

    return <div
        ref={menuRef}
        className="arkcode-agents-context-menu"
        role="menu"
        aria-label="Selection actions"
        tabIndex={-1}
        style={{ left: position.left, top: position.top }}
        onContextMenu={event => event.preventDefault()}
        onKeyDown={event => {
            if (props.items.length === 0) return;
            if (event.key === 'ArrowDown') {
                event.preventDefault();
                props.onHover((props.index + 1) % props.items.length);
                return;
            }
            if (event.key === 'ArrowUp') {
                event.preventDefault();
                props.onHover((props.index - 1 + props.items.length) % props.items.length);
                return;
            }
            if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                const item = props.items[props.index];
                if (item) props.onSelect(item);
            }
        }}
    >
        {props.items.map((item, index) => <button
            type="button"
            role="menuitem"
            key={item.id}
            className={index === props.index ? 'arkcode-agents-context-menu-item active' : 'arkcode-agents-context-menu-item'}
            onMouseEnter={() => props.onHover(index)}
            onClick={() => props.onSelect(item)}
        >{item.label}</button>)}
    </div>;
}
