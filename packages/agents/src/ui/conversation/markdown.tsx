import * as React from '@theia/core/shared/react';
import ReactMarkdown, { defaultUrlTransform, type Components } from 'react-markdown';
import remarkBreaks from 'remark-breaks';
import remarkGfm from 'remark-gfm';
import { PreviewImage } from './preview-image';
import { AgentsUiContext } from '../platform';
import { stabilizeStreamingMarkdown } from './markdown-streaming';
import {
    enhanceFileLinks,
    FILE_LINK_ATTRIBUTE,
    FILE_LINK_ICON_CLASS,
    FILE_LINK_ICON_PATH,
    FILE_LINK_PATH_ATTRIBUTE,
    isFilePathCandidate,
    localFileHref,
    setFileLinkTransport,
    type FileLinkResolution
} from './file-links';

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
export function sessionLinkFrom(link: ParsedSessionLink): string {
    return sessionLinkFor(link.workspaceId, link.sessionId, link.message, link.leafEntryId);
}

/**
 * Build a session link. Every provided part lands in the link: `message` names one message and
 * `leafEntryId` names the historical branch the message belongs to, so a copied link reopens the
 * branch the reader saw instead of the current one.
 */
export function sessionLinkFor(workspaceId: string | undefined, sessionId: string, message?: string, leafEntryId?: string): string {
    const target = workspaceId
        ? `agent://workspace/${encodeURIComponent(workspaceId)}/session/${encodeURIComponent(sessionId)}`
        : `agent://session/${encodeURIComponent(sessionId)}`;
    const query: string[] = [];
    if (message) query.push(`message=${encodeURIComponent(message)}`);
    if (leafEntryId) query.push(`leafEntryId=${encodeURIComponent(leafEntryId)}`);
    return query.length > 0 ? `${target}?${query.join('&')}` : target;
}

/** A conservative path test for inline code; clicking resolves the link through the host. */
export function looksLikeFilePath(value: string): boolean {
    return isFilePathCandidate(value, true);
}

/** The trailing marker of a file link; the link title carries the tooltip. */
function FileLinkIcon(): React.ReactElement {
    return <svg
        className={FILE_LINK_ICON_CLASS}
        viewBox="0 0 12 12"
        width={11}
        height={11}
        fill="none"
        stroke="currentColor"
        strokeWidth={1.4}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        focusable="false"
    >
        <path d={FILE_LINK_ICON_PATH} />
    </svg>;
}

export interface MarkdownProps {
    source: string;
    className?: string;
    /**
     * Directory that relative file links resolve against: a Workspace-relative directory, or an
     * absolute directory inside the Workspace.
     */
    fileBasePath?: string;
    onImageOpen?: (source: string, alt: string) => void;
    onFileOpen?: (path: string, resolved?: FileLinkResolution) => void;
    onSessionLink?: (link: ParsedSessionLink) => void;
    /** Renders a message that is still streaming: the DOM stays mounted and file links wait for the final text. */
    streaming?: boolean;
}

const REMARK_PLUGINS = [remarkGfm, remarkBreaks];
const REMARK_PLUGINS_WITHOUT_BREAKS = [remarkGfm];

// A React element can keep its owner fiber, link handlers and the conversation alive.
// Memoize only within a mounted block. Neither the source nor a tree outlives its view.
let nextMarkdownKey = 0;

function createMarkdownComponents(
    onImageOpen: MarkdownProps['onImageOpen'],
    onFileOpen: MarkdownProps['onFileOpen'],
    onSessionLink: MarkdownProps['onSessionLink']
): Components {
    return {
        a({ node: _node, href, children, ...rest }) {
            const sessionLink = href ? parseSessionLink(href) : undefined;
            if (sessionLink) {
                return <a {...rest} href={href} className="arkcode-agents-markdown-link" onClick={event => {
                    event.preventDefault();
                    onSessionLink?.(sessionLink);
                }}>{children}</a>;
            }
            // A relative or absolute path behind a Markdown link names a file in the Workspace, so it
            // opens through the host instead of leaving the application.
            const input = href ? localFileHref(href) : undefined;
            if (input && onFileOpen) {
                const open = () => onFileOpen(input);
                return <a
                    {...rest}
                    {...{ [FILE_LINK_ATTRIBUTE]: 'true', [FILE_LINK_PATH_ATTRIBUTE]: input }}
                    className="arkcode-agents-file-link arkcode-agents-markdown-link"
                    role="link"
                    tabIndex={0}
                    title={input}
                    onClick={event => {
                        event.preventDefault();
                        open();
                    }}
                    onKeyDown={event => {
                        if (event.key !== 'Enter' && event.key !== ' ') return;
                        event.preventDefault();
                        open();
                    }}
                >{children}<FileLinkIcon /></a>;
            }
            return <a {...rest} href={href} target="_blank" rel="noreferrer noopener">{children}</a>;
        },
        code({ node: _node, className: codeClassName, children, ...rest }) {
            // Inline code stays plain here; the link scanner rewrites it after the host confirms the file.
            return <code {...rest} className={codeClassName}>{children}</code>;
        },
        img({ node: _node, src, alt }) {
            const source = typeof src === 'string' ? src : undefined;
            return <PreviewImage
                source={source}
                alt={alt || 'Image'}
                onClick={() => source && onImageOpen?.(source, alt || 'Image')}
            />;
        }
    };
}

function MarkdownView(props: MarkdownProps): React.ReactElement {
    const { source, className, fileBasePath, onImageOpen, onFileOpen, onSessionLink } = props;
    const streaming = props.streaming === true;
    const lineBreaks = React.useContext(MarkdownLineBreaksContext);
    const platform = React.useContext(AgentsUiContext)?.platform;
    const containerRef = React.useRef<HTMLDivElement>(null);
    const components = React.useMemo(
        () => createMarkdownComponents(onImageOpen, onFileOpen, onSessionLink),
        [onImageOpen, onFileOpen, onSessionLink]
    );
    const renderedSource = React.useMemo(() => streaming ? stabilizeStreamingMarkdown(source) : source, [source, streaming]);
    const content = React.useMemo(() => <ReactMarkdown
        remarkPlugins={lineBreaks ? REMARK_PLUGINS : REMARK_PLUGINS_WITHOUT_BREAKS}
        components={components}
        urlTransform={url => /^(?:agent|pi-ark):\/\//.test(url) ? url : defaultUrlTransform(url)}
    >{renderedSource}</ReactMarkdown>, [renderedSource, lineBreaks, components]);

    // Bare paths become links after the host confirms them. The container is keyed by the constant
    // streaming key while the message streams, so the React DOM nodes stay mounted across deltas;
    // a short revision key remounts a fresh tree after file-link anchors rewrite the DOM, because a
    // rewritten path splits the Text nodes react-markdown owns.
    const revision = React.useMemo(() => ++nextMarkdownKey, [streaming ? undefined : renderedSource]);
    React.useEffect(() => {
        if (streaming) return;
        const container = containerRef.current;
        if (!container || !platform || !onFileOpen) return;
        setFileLinkTransport((paths, basePath) => platform.resolveFileLinks([...paths], basePath));
        return enhanceFileLinks(container, {
            ...(fileBasePath ? { basePath: fileBasePath } : {}),
            onOpen: resolution => onFileOpen(resolution.path, resolution)
        });
    }, [fileBasePath, onFileOpen, platform, renderedSource, streaming]);

    return <div key={streaming ? 'streaming' : revision} ref={containerRef} className={['arkcode-agents-markdown', className].filter(Boolean).join(' ')}>
        {content}
    </div>;
}

export const Markdown = React.memo(MarkdownView);
