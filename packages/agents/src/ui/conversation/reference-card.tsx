import * as React from 'react';
import type { UserMessagePart } from './user-message-text';

const PREVIEW_MAX_LINES = 6;
const PREVIEW_MAX_CHARS = 400;

function lineCount(quote: string): number {
    return quote.split(/\r\n|\r|\n/).length;
}

function previewQuote(quote: string): string {
    const lines = quote.split(/\r\n|\r|\n/).slice(0, PREVIEW_MAX_LINES).join('\n');
    return lines.length > PREVIEW_MAX_CHARS ? lines.slice(0, PREVIEW_MAX_CHARS) : lines;
}

export interface ReferenceCardProps {
    part: Extract<UserMessagePart, { kind: 'reference' }>;
    onOpen(locator: string, quote: string): void;
}

/**
 * A reference part of a user message. The header opens the source, and a long quote starts as a
 * short preview that the toggle expands in place.
 */
export function ReferenceCard(props: ReferenceCardProps): React.ReactElement {
    const { part } = props;
    const [expanded, setExpanded] = React.useState(false);
    const truncatable = part.quote.length > PREVIEW_MAX_CHARS || lineCount(part.quote) > PREVIEW_MAX_LINES;
    const shownQuote = expanded || !truncatable ? part.quote : previewQuote(part.quote);
    return <div className="arkcode-agents-reference-card" data-reference-number={String(part.number)}>
        <button
            type="button"
            className="arkcode-agents-reference-card-header"
            title={part.locator}
            onClick={() => props.onOpen(part.locator, part.quote)}
        >
            <span className="arkcode-agents-reference-card-glyph" aria-hidden="true">❝</span>
            <span className="arkcode-agents-reference-card-label">{part.label}</span>
            <span className="arkcode-agents-reference-card-locator">{part.locator}</span>
        </button>
        <pre className="arkcode-agents-reference-card-quote">{shownQuote}</pre>
        {truncatable && <button
            type="button"
            className="arkcode-agents-reference-card-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded(value => !value)}
        >{expanded ? 'Show less' : 'Show more'}</button>}
    </div>;
}
