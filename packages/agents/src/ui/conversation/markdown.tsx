import * as React from 'react';
import ReactMarkdown, { defaultUrlTransform, type Components } from 'react-markdown';
import remarkBreaks from 'remark-breaks';
import remarkGfm from 'remark-gfm';

export const MarkdownLineBreaksContext = React.createContext(true);

export function MarkdownLineBreaksProvider(props: { lineBreaks: boolean; children?: React.ReactNode }): React.ReactElement {
    return <MarkdownLineBreaksContext.Provider value={props.lineBreaks}>{props.children}</MarkdownLineBreaksContext.Provider>;
}

export interface ParsedSessionLink {
    workspaceId?: string;
    sessionId: string;
    message?: string;
    leafEntryId?: string;
}

/**
 * Parse the session links agents write into messages.
 * Supported forms: `agent://session/<id>`, `agent://workspace/<ws>/session/<id>`
 * and the pi-ark spelling `pi-ark://workspace/<ws>/session/<id>`.
 */
function decode(value: string): string {
    try {
        return decodeURIComponent(value);
    } catch {
        return value;
    }
}

export function parseSessionLink(href: string): ParsedSessionLink | undefined {
    const value = href.trim();
    if (!value) return undefined;
    if (!value.includes('://')) {
        return /^[^/?#\s]+$/.test(value) ? { sessionId: decode(value) } : undefined;
    }
    const [target, query = ''] = value.split('?', 2);
    const segments = target.split('://');
    if (segments.length !== 2) return undefined;
    const [scheme, path] = segments;
    if (scheme !== 'agent' && scheme !== 'arkcode' && scheme !== 'pi-ark') return undefined;
    const parts = path.split('/').filter(Boolean);
    const sessionIndex = parts.indexOf('session');
    if (sessionIndex < 0 || sessionIndex + 1 >= parts.length) return undefined;
    const sessionId = decode(parts[sessionIndex + 1]);
    if (!sessionId) return undefined;
    const workspaceIndex = parts.indexOf('workspace');
    const workspaceId = workspaceIndex >= 0 && workspaceIndex + 1 < sessionIndex ? decode(parts[workspaceIndex + 1]) : undefined;
    const params = new Map<string, string>();
    for (const pair of query.split('&')) {
        if (!pair) continue;
        const [key, value = ''] = pair.split('=', 2);
        params.set(decode(key), decode(value));
    }
    const pathMessage = parts[sessionIndex + 2] === 'message' ? decode(parts[sessionIndex + 3] ?? '') : undefined;
    const message = params.get('message') || pathMessage || undefined;
    const leafEntryId = params.get('leafEntryId') || params.get('leaf') || undefined;
    return { ...(workspaceId ? { workspaceId } : {}), sessionId, ...(message ? { message } : {}), ...(leafEntryId ? { leafEntryId } : {}) };
}

/** Build a link that identifies the workspace as well as the session. */
export function sessionLinkFor(workspaceId: string | undefined, sessionId: string): string {
    return workspaceId
        ? `agent://workspace/${encodeURIComponent(workspaceId)}/session/${encodeURIComponent(sessionId)}`
        : `agent://session/${encodeURIComponent(sessionId)}`;
}

const codeExtension = /\.(?:[cm]?[jt]sx?|json|md|css|scss|html|py|go|rs|java|kt|ya?ml|toml|sh|ps1|txt|log|png|jpe?g|gif|webp|svg)$/i;

/** A conservative path test for inline code; clicking resolves the link through the host. */
export function looksLikeFilePath(value: string): boolean {
    const text = value.trim();
    if (!text || text.length > 400 || /\s/.test(text)) return false;
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) return false;
    if (!text.includes('/') && !text.includes('\\')) return false;
    return codeExtension.test(text) || /^\.{0,2}\//.test(text) || /^[A-Za-z]:[\\/]/.test(text);
}

export interface MarkdownProps {
    source: string;
    className?: string;
    onImageOpen?: (source: string, alt: string) => void;
    onFileOpen?: (path: string) => void;
    onSessionLink?: (link: ParsedSessionLink) => void;
}

export function Markdown(props: MarkdownProps): React.ReactElement {
    const { source, className, onImageOpen, onFileOpen, onSessionLink } = props;
    const lineBreaks = React.useContext(MarkdownLineBreaksContext);
    const components = React.useMemo<Components>(() => ({
        a({ node: _node, href, children, ...rest }) {
            const sessionLink = href ? parseSessionLink(href) : undefined;
            if (sessionLink) {
                return <a {...rest} href={href} className="arkcode-agents-markdown-link" onClick={event => {
                    event.preventDefault();
                    onSessionLink?.(sessionLink);
                }}>{children}</a>;
            }
            return <a {...rest} href={href} target="_blank" rel="noreferrer noopener">{children}</a>;
        },
        code({ node: _node, className: codeClassName, children, ...rest }) {
            const text = typeof children === 'string' ? children : Array.isArray(children) ? children.join('') : '';
            const block = /language-/.test(codeClassName || '');
            if (!block && onFileOpen && looksLikeFilePath(text)) {
                return <code
                    {...rest}
                    className={[codeClassName, 'arkcode-agents-file-link'].filter(Boolean).join(' ')}
                    role="link"
                    tabIndex={0}
                    title={`Open ${text}`}
                    onClick={() => onFileOpen(text)}
                    onKeyDown={event => {
                        if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault();
                            onFileOpen(text);
                        }
                    }}
                >{children}</code>;
            }
            return <code {...rest} className={codeClassName}>{children}</code>;
        },
        img({ node: _node, src, alt }) {
            const source = typeof src === 'string' ? src : undefined;
            return <img
                src={source}
                alt={alt || 'Image'}
                loading="lazy"
                onClick={() => source && onImageOpen?.(source, alt || 'Image')}
            />;
        }
    }), [onFileOpen, onImageOpen, onSessionLink]);

    return <div className={['arkcode-agents-markdown', className].filter(Boolean).join(' ')}>
        <ReactMarkdown
            remarkPlugins={lineBreaks ? [remarkGfm, remarkBreaks] : [remarkGfm]}
            components={components}
            urlTransform={url => /^(?:agent|pi-ark):\/\//.test(url) ? url : defaultUrlTransform(url)}
        >{source}</ReactMarkdown>
    </div>;
}
