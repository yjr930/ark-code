import * as React from '@theia/core/shared/react';
import ReactMarkdown, { defaultUrlTransform, type Components } from 'react-markdown';
import remarkBreaks from 'remark-breaks';
import remarkGfm from 'remark-gfm';
import type { AgentMessage } from '../../common/agents-types';
import { AgentsUiContext } from '../platform';
import { messageMarkdown } from './conversation-format';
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

interface MessageMarkdownCacheEntry {
    content: AgentMessage['content'];
    markdown: string;
}

/** The computed markdown string of one message object; replacing its content invalidates the entry. */
const MESSAGE_MARKDOWN_CACHE = new WeakMap<AgentMessage, MessageMarkdownCacheEntry>();

export function cachedMessageMarkdown(message: AgentMessage): string {
    const cached = MESSAGE_MARKDOWN_CACHE.get(message);
    if (cached && cached.content === message.content) return cached.markdown;
    const markdown = messageMarkdown(message);
    MESSAGE_MARKDOWN_CACHE.set(message, { content: message.content, markdown });
    return markdown;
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

interface MarkdownCacheEntry {
    content: React.ReactNode;
    characters: number;
    components: Components;
}

/** Rendered Markdown nodes are reused when the same source and line-break mode render again. */
const MARKDOWN_CACHE = new Map<string, MarkdownCacheEntry>();
const MARKDOWN_CACHE_MAX_CHARACTERS = 250_000;
const MARKDOWN_CACHE_MAX_ENTRIES = 300;
let markdownCacheCharacters = 0;

function markdownCacheKey(source: string, lineBreaks: boolean): string {
    return `${lineBreaks ? '1' : '0'}\u0000${source}`;
}

function readMarkdownCache(source: string, lineBreaks: boolean, components: Components): React.ReactNode | undefined {
    const key = markdownCacheKey(source, lineBreaks);
    const entry = MARKDOWN_CACHE.get(key);
    if (!entry || entry.components !== components) return undefined;
    // Refresh insertion order so the least recently used entry is evicted first.
    MARKDOWN_CACHE.delete(key);
    MARKDOWN_CACHE.set(key, entry);
    return entry.content;
}

function writeMarkdownCache(source: string, lineBreaks: boolean, components: Components, content: React.ReactNode): void {
    const key = markdownCacheKey(source, lineBreaks);
    const characters = source.length;
    if (characters > MARKDOWN_CACHE_MAX_CHARACTERS / 2) return;
    const previous = MARKDOWN_CACHE.get(key);
    if (previous) {
        markdownCacheCharacters -= previous.characters;
        MARKDOWN_CACHE.delete(key);
    }
    MARKDOWN_CACHE.set(key, { content, characters, components });
    markdownCacheCharacters += characters;
    while (MARKDOWN_CACHE.size > MARKDOWN_CACHE_MAX_ENTRIES || markdownCacheCharacters > MARKDOWN_CACHE_MAX_CHARACTERS) {
        const oldest = MARKDOWN_CACHE.entries().next().value as [string, MarkdownCacheEntry] | undefined;
        if (!oldest) break;
        MARKDOWN_CACHE.delete(oldest[0]);
        markdownCacheCharacters -= oldest[1].characters;
    }
}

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
            return <img
                src={source}
                alt={alt || 'Image'}
                loading="lazy"
                onClick={() => source && onImageOpen?.(source, alt || 'Image')}
            />;
        }
    };
}

const handlerIds = new WeakMap<object, number>();
let nextHandlerId = 0;
const MARKDOWN_COMPONENTS = new Map<string, Components>();

function handlerId(handler: ((...args: never[]) => unknown) | undefined): number {
    if (!handler) return 0;
    let id = handlerIds.get(handler);
    if (id === undefined) {
        nextHandlerId += 1;
        id = nextHandlerId;
        handlerIds.set(handler, id);
    }
    return id;
}

/** One components object per handler set, so rendered Markdown can be reused across blocks. */
function markdownComponentsFor(
    onImageOpen: MarkdownProps['onImageOpen'],
    onFileOpen: MarkdownProps['onFileOpen'],
    onSessionLink: MarkdownProps['onSessionLink']
): Components {
    const key = `${handlerId(onImageOpen)}:${handlerId(onFileOpen)}:${handlerId(onSessionLink)}`;
    const cached = MARKDOWN_COMPONENTS.get(key);
    if (cached) return cached;
    const components = createMarkdownComponents(onImageOpen, onFileOpen, onSessionLink);
    if (MARKDOWN_COMPONENTS.size >= 16) MARKDOWN_COMPONENTS.clear();
    MARKDOWN_COMPONENTS.set(key, components);
    return components;
}

function MarkdownView(props: MarkdownProps): React.ReactElement {
    const { source, className, fileBasePath, onImageOpen, onFileOpen, onSessionLink } = props;
    const streaming = props.streaming === true;
    const lineBreaks = React.useContext(MarkdownLineBreaksContext);
    const platform = React.useContext(AgentsUiContext)?.platform;
    const containerRef = React.useRef<HTMLDivElement>(null);
    const components = React.useMemo(
        () => markdownComponentsFor(onImageOpen, onFileOpen, onSessionLink),
        [onImageOpen, onFileOpen, onSessionLink]
    );
    const renderedSource = React.useMemo(() => streaming ? stabilizeStreamingMarkdown(source) : source, [source, streaming]);
    const content = React.useMemo(() => {
        if (!streaming) {
            const cached = readMarkdownCache(renderedSource, lineBreaks, components);
            if (cached) return cached;
        }
        const rendered = <ReactMarkdown
            remarkPlugins={lineBreaks ? REMARK_PLUGINS : REMARK_PLUGINS_WITHOUT_BREAKS}
            components={components}
            urlTransform={url => /^(?:agent|pi-ark):\/\//.test(url) ? url : defaultUrlTransform(url)}
        >{renderedSource}</ReactMarkdown>;
        if (!streaming) writeMarkdownCache(renderedSource, lineBreaks, components, rendered);
        return rendered;
    }, [renderedSource, streaming, lineBreaks, components]);

    // Bare paths become links after the host confirms them. The container is keyed by the constant
    // streaming key while the message streams, so the React DOM nodes stay mounted across deltas;
    // the source in the key remounts a fresh tree after file-link anchors rewrite the DOM, because a
    // rewritten path splits the Text nodes react-markdown owns.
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

    return <div key={streaming ? 'streaming' : renderedSource} ref={containerRef} className={['arkcode-agents-markdown', className].filter(Boolean).join(' ')}>
        {content}
    </div>;
}

export const Markdown = React.memo(MarkdownView);
