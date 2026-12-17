import * as React from '@theia/core/shared/react';
import { MARKDOWN_WIDTH_LABELS, MARKDOWN_WIDTH_MODES, MarkdownWidthMode } from './markdown-width';

export interface MarkdownViewMenuProps {
    widthMode: MarkdownWidthMode;
    lineBreaks: boolean;
    onSelectWidth(mode: MarkdownWidthMode): void;
    onToggleLineBreaks(enabled: boolean): void;
}

export function MarkdownViewMenu({ widthMode, lineBreaks, onSelectWidth, onToggleLineBreaks }: MarkdownViewMenuProps): React.ReactElement {
    const [open, setOpen] = React.useState(false);
    const triggerRef = React.useRef<HTMLButtonElement>(null);
    const popupRef = React.useRef<HTMLDivElement>(null);

    React.useEffect(() => {
        if (open) {
            popupRef.current?.focus();
        }
    }, [open]);

    const close = React.useCallback((restoreFocus = false) => {
        setOpen(false);
        if (restoreFocus) {
            triggerRef.current?.focus();
        }
    }, []);

    const handleKeyDown = React.useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
        if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            close(true);
        }
    }, [close]);

    return (
        <div className='arkcode-markdown-menu'>
            <button
                ref={triggerRef}
                type='button'
                className={`arkcode-markdown-menu-trigger${open ? ' active' : ''}`}
                title='Reading settings'
                aria-haspopup='menu'
                aria-expanded={open}
                onClick={() => setOpen(value => !value)}
            >
                Reading
                <span className='codicon codicon-chevron-down' aria-hidden='true' />
            </button>
            {open && (
                <>
                    <button
                        type='button'
                        className='arkcode-markdown-menu-scrim'
                        aria-label='Close menu'
                        tabIndex={-1}
                        onClick={() => close()}
                    />
                    <div
                        ref={popupRef}
                        className='arkcode-markdown-menu-popup'
                        role='menu'
                        aria-label='Reading settings'
                        tabIndex={-1}
                        onKeyDown={handleKeyDown}
                    >
                        <div className='arkcode-markdown-menu-heading'>Width</div>
                        {MARKDOWN_WIDTH_MODES.map(mode => {
                            const selected = mode === widthMode;
                            return (
                                <button
                                    key={mode}
                                    type='button'
                                    className='arkcode-markdown-menu-item'
                                    role='menuitemradio'
                                    aria-checked={selected}
                                    onClick={() => {
                                        onSelectWidth(mode);
                                        close();
                                    }}
                                >
                                    <span className='arkcode-markdown-menu-icon' aria-hidden='true'>
                                        {selected && <span className='codicon codicon-check' />}
                                    </span>
                                    <span className='arkcode-markdown-menu-label'>{MARKDOWN_WIDTH_LABELS[mode]}</span>
                                </button>
                            );
                        })}
                        <div className='arkcode-markdown-menu-separator' role='separator' />
                        <button
                            type='button'
                            className='arkcode-markdown-menu-item'
                            role='menuitemcheckbox'
                            aria-checked={lineBreaks}
                            onClick={() => {
                                onToggleLineBreaks(!lineBreaks);
                                close();
                            }}
                        >
                            <span className='arkcode-markdown-menu-icon' aria-hidden='true'>
                                {lineBreaks && <span className='codicon codicon-check' />}
                            </span>
                            <span className='arkcode-markdown-menu-label'>Keep line breaks</span>
                        </button>
                    </div>
                </>
            )}
        </div>
    );
}
