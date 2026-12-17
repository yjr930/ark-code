import * as React from '@theia/core/shared/react';
import { MarkdownOutlineEntry } from './markdown-outline';
import { MarkdownTocSide } from './markdown-toc-side';
import { clampMarkdownTocWidth, MARKDOWN_TOC_WIDTH_MAX, MARKDOWN_TOC_WIDTH_MIN } from './markdown-toc-width';

export interface MarkdownOutlinePanelProps {
    entries: readonly MarkdownOutlineEntry[];
    side: MarkdownTocSide;
    width: number;
    onToggleSide(): void;
    onSelectEntry(entry: MarkdownOutlineEntry): void;
    onWidthPreview(width: number): void;
    onWidthCommit(width: number): void;
}

interface OutlineResizeDrag {
    pointerId: number;
    startX: number;
    startWidth: number;
    currentWidth: number;
}

export function MarkdownOutlinePanel({ entries, side, width, onToggleSide, onSelectEntry, onWidthPreview, onWidthCommit }: MarkdownOutlinePanelProps): React.ReactElement {
    const [dragging, setDragging] = React.useState(false);
    const dragRef = React.useRef<OutlineResizeDrag | undefined>(undefined);
    const minLevel = entries.length > 0 ? entries.reduce((min, entry) => Math.min(min, entry.level), entries[0].level) : 1;
    const moveLabel = side === 'left' ? 'Move contents to the right' : 'Move contents to the left';

    React.useEffect(() => {
        if (!dragging) {
            return;
        }
        const previousCursor = document.body.style.cursor;
        document.body.style.cursor = 'col-resize';
        return () => {
            document.body.style.cursor = previousCursor;
        };
    }, [dragging]);

    const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>): void => {
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        dragRef.current = {
            pointerId: event.pointerId,
            startX: event.clientX,
            startWidth: width,
            currentWidth: width
        };
        setDragging(true);
    };

    const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>): void => {
        const drag = dragRef.current;
        if (!drag || drag.pointerId !== event.pointerId) {
            return;
        }
        const delta = side === 'left' ? event.clientX - drag.startX : drag.startX - event.clientX;
        const next = clampMarkdownTocWidth(drag.startWidth + delta);
        drag.currentWidth = next;
        onWidthPreview(next);
    };

    const finishDrag = (event: React.PointerEvent<HTMLDivElement>): void => {
        const drag = dragRef.current;
        if (!drag || drag.pointerId !== event.pointerId) {
            return;
        }
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
            event.currentTarget.releasePointerCapture(event.pointerId);
        }
        dragRef.current = undefined;
        setDragging(false);
        onWidthCommit(drag.currentWidth);
    };

    const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') {
            return;
        }
        event.preventDefault();
        const step = event.shiftKey ? 32 : 16;
        const direction = event.key === 'ArrowLeft' ? -1 : 1;
        const widthDelta = side === 'left' ? direction * step : -direction * step;
        const next = clampMarkdownTocWidth(width + widthDelta);
        onWidthPreview(next);
        onWidthCommit(next);
    };

    return (
        <aside className='arkcode-markdown-outline' data-side={side} aria-label='Table of contents' style={{ width, flexBasis: width }}>
            <div
                className={`arkcode-markdown-outline-resizer${dragging ? ' active' : ''}`}
                role='separator'
                aria-orientation='vertical'
                aria-label='Resize contents'
                aria-valuemin={MARKDOWN_TOC_WIDTH_MIN}
                aria-valuemax={MARKDOWN_TOC_WIDTH_MAX}
                aria-valuenow={width}
                tabIndex={0}
                onPointerDown={handlePointerDown}
                onPointerMove={handlePointerMove}
                onPointerUp={finishDrag}
                onPointerCancel={finishDrag}
                onKeyDown={handleKeyDown}
            />
            <div className='arkcode-markdown-outline-header'>
                <span className='arkcode-markdown-outline-title'>Contents</span>
                <button
                    type='button'
                    className='arkcode-markdown-outline-side'
                    title={moveLabel}
                    aria-label={moveLabel}
                    onClick={onToggleSide}
                >
                    <span className={`codicon codicon-${side === 'left' ? 'layout-sidebar-right' : 'layout-sidebar-left'}`} />
                </button>
            </div>
            <div className='arkcode-markdown-outline-list'>
                {entries.length === 0 ? (
                    <div className='arkcode-markdown-outline-empty'>No headings</div>
                ) : entries.map(entry => (
                    <button
                        key={entry.offset}
                        type='button'
                        className='arkcode-markdown-outline-item'
                        title={entry.text}
                        style={{ paddingLeft: 10 + (entry.level - minLevel) * 12 }}
                        onClick={() => onSelectEntry(entry)}
                    >
                        {entry.text || 'Untitled'}
                    </button>
                ))}
            </div>
        </aside>
    );
}
