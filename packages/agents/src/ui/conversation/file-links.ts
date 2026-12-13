import type { AgentsFileLink } from '../platform';

/**
 * File paths in rendered Markdown become links only after the host confirms that the file exists.
 * The rules below mirror the Web UI: absolute paths, relative paths that contain a separator, and
 * a known file extension. Everything else stays plain text.
 */

/** Longer spans are prose, logs or pasted dumps; they never become links. */
export const FILE_LINK_MAX_PATH = 400;
/** A confirmed resolution stays usable for a day; the cache lives in memory only. */
export const FILE_LINK_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
/** An unresolved path is retried sooner, so a file created later still becomes a link. */
export const FILE_LINK_MISS_TTL_MS = 60 * 1000;
/** Paths per transport request and requests in flight at once. */
export const FILE_LINK_BATCH_SIZE = 32;
export const FILE_LINK_CONCURRENCY = 2;
/** Upper bound of cached resolutions; the oldest entry leaves the cache first. */
export const FILE_LINK_CACHE_LIMIT = 2048;
/** A single Text node longer than this is not tokenized; no path spans such a node. */
export const FILE_LINK_SCAN_LIMIT = 20_000;
/** Scanner margin around the viewport, matching the Web UI. */
export const FILE_LINK_NEARBY_MARGIN = '200px';

const FILE_EXTENSIONS = new Set([
    'ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs', 'json', 'jsonc', 'json5', 'map',
    'md', 'mdx', 'markdown', 'txt', 'log', 'csv', 'tsv', 'xml', 'yml', 'yaml', 'toml', 'ini',
    'conf', 'cfg', 'env', 'properties', 'lock', 'css', 'scss', 'sass', 'less', 'styl',
    'html', 'htm', 'vue', 'svelte', 'astro', 'py', 'pyi', 'ipynb', 'rb', 'go', 'rs', 'java',
    'kt', 'kts', 'scala', 'swift', 'php', 'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'cs', 'm', 'mm',
    'lua', 'pl', 'r', 'sql', 'sh', 'bash', 'zsh', 'fish', 'ps1', 'psm1', 'bat', 'cmd', 'gradle',
    'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'ico', 'bmp', 'tif', 'tiff', 'avif', 'pdf',
    'zip', 'tar', 'gz', 'tgz', 'rar', '7z', 'woff', 'woff2', 'ttf', 'otf', 'eot', 'wasm',
    'proto', 'graphql', 'gql', 'prisma', 'tmpl', 'hbs', 'ejs', 'pug', 'patch', 'diff'
]);

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;
const SCHEME = /^[a-z][a-z\d+.-]*:/i;
const WINDOWS_ABSOLUTE = /^[a-z]:[\\/]/i;
const DOMAIN = /^(?:www\.|[\w.-]+\.(?:com|org|net|io|dev|edu|gov)(?:\/|$))/i;
/** Token separators of bare prose. Quotes and brackets bound a path instead of belonging to it. */
const DELIMITERS = /[\s<>"'`()[\]{}，。；！？、：“”‘’「」《》,;!?]/u;
const TRAILING_PUNCTUATION = /[.:;,]+$/;

export interface FileLinkToken {
    start: number;
    end: number;
    input: string;
}

export interface FileLinkResolution {
    input: string;
    path: string;
    type: 'file' | 'directory';
}

export type FileLinkTransport = (paths: readonly string[], basePath: string | undefined) => Promise<{ links: readonly AgentsFileLink[] }>;
export type FileLinkListener = (result: FileLinkResolution | undefined) => void;
export type CancelFileLinkLookup = () => void;

/** Drop a `:12`, `:12:3` or `#L12` line reference, which points into a file instead of naming it. */
export function stripFileLineReference(value: string): string {
    return value.replace(/(?:#L\d+(?:-L?\d+)?|:\d+(?::\d+)?)$/, '');
}

/** The path ends in a known file extension. */
export function hasKnownFileExtension(value: string): boolean {
    const match = /\.([a-z][a-z\d]{0,9})$/i.exec(stripFileLineReference(value));
    return Boolean(match && FILE_EXTENSIONS.has(match[1].toLowerCase()));
}

/**
 * A single span is a file path when it is absolute, or relative and contains a separator, and it
 * ends in a known extension. URLs, link fragments, e-mail addresses and over-long spans never pass.
 * Inline code may contain spaces; bare prose may not, because a space ends an unquoted path.
 */
export function isFilePathCandidate(value: string, inlineCode = false): boolean {
    const text = value.trim();
    if (!text || text.length > FILE_LINK_MAX_PATH) return false;
    if (CONTROL_CHARACTERS.test(text) || text.includes('://') || text.startsWith('//')) return false;
    if (DOMAIN.test(text) || text.startsWith('#')) return false;
    if (SCHEME.test(text) && !WINDOWS_ABSOLUTE.test(text)) return false;
    if (text.includes('@')) return false;
    if (/[<>|"]/.test(text)) return false;
    if (!inlineCode && /\s/.test(text)) return false;
    const absolute = WINDOWS_ABSOLUTE.test(text) || /^\\\\/.test(text) || text.startsWith('/') || text.startsWith('\\');
    const separated = text.includes('/') || text.includes('\\');
    if (!absolute && !separated) return false;
    return hasKnownFileExtension(text);
}

/** Tokenize one Text node. Inline code first tries the whole span, then the prose rules. */
export function fileLinkTokens(text: string, inlineCode = false): FileLinkToken[] {
    if (!text || text.length > FILE_LINK_SCAN_LIMIT) return [];
    if (inlineCode) {
        const value = text.trim();
        if (isFilePathCandidate(value, true)) {
            const start = text.indexOf(value);
            return [{ start, end: start + value.length, input: stripFileLineReference(value) }];
        }
    }
    const tokens: FileLinkToken[] = [];
    let start = -1;
    for (let index = 0; index <= text.length; index += 1) {
        const character = index < text.length ? text[index] : ' ';
        if (!DELIMITERS.test(character)) {
            if (start < 0) start = index;
            continue;
        }
        if (start >= 0) {
            pushToken(tokens, text, start, index);
            start = -1;
        }
    }
    return tokens;
}

function pushToken(tokens: FileLinkToken[], text: string, from: number, to: number): void {
    // A sentence continues after the path, so trailing punctuation belongs to the prose.
    const value = text.slice(from, to).replace(TRAILING_PUNCTUATION, '');
    if (!value || !isFilePathCandidate(value)) return;
    tokens.push({ start: from, end: from + value.length, input: stripFileLineReference(value) });
}

interface PendingLookup {
    key: string;
    input: string;
    basePath: string | undefined;
    listeners: Set<FileLinkListener>;
}

interface CacheEntry {
    expires: number;
    result: FileLinkResolution | undefined;
}

/**
 * Batches path lookups through one transport, deduplicates concurrent requests for the same path
 * and keeps confirmed resolutions for a day. The cache is keyed by base path, because a relative
 * path resolves against it and two sessions can share a path with different targets.
 */
export class FileLinkResolver {
    private transport: FileLinkTransport | undefined;
    private readonly cache = new Map<string, CacheEntry>();
    private readonly pending = new Map<string, PendingLookup>();
    private readonly now: () => number;
    private timer: ReturnType<typeof setTimeout> | undefined;
    private active = 0;

    constructor(options: { now?: () => number } = {}) {
        this.now = options.now ?? Date.now;
    }

    setTransport(transport: FileLinkTransport | undefined): void {
        this.transport = transport;
    }

    get size(): { pending: number; cached: number; active: number } {
        return { pending: this.pending.size, cached: this.cache.size, active: this.active };
    }

    /** A cached resolution answers immediately; anything else joins a batch of the same base path. */
    lookup(input: string, basePath: string | undefined, listener: FileLinkListener): CancelFileLinkLookup {
        if (!input || input.length > FILE_LINK_MAX_PATH) {
            listener(undefined);
            return () => undefined;
        }
        const key = this.key(input, basePath);
        const cached = this.cache.get(key);
        if (cached && cached.expires > this.now()) {
            listener(cached.result);
            return () => undefined;
        }
        if (cached) this.cache.delete(key);
        let entry = this.pending.get(key);
        if (!entry) {
            entry = { key, input, basePath, listeners: new Set() };
            this.pending.set(key, entry);
        }
        entry.listeners.add(listener);
        this.schedule();
        return () => {
            const current = this.pending.get(key);
            if (!current) return;
            current.listeners.delete(listener);
            if (current.listeners.size === 0) this.pending.delete(key);
        };
    }

    /** Drops every cached resolution, so the next scan asks the host again. */
    clear(): void {
        this.cache.clear();
    }

    private key(input: string, basePath: string | undefined): string {
        return `${basePath ?? ''}\u0000${input}`;
    }

    private schedule(): void {
        if (this.timer !== undefined) return;
        this.timer = setTimeout(() => {
            this.timer = undefined;
            this.flush();
        }, 20);
    }

    private flush(): void {
        if (!this.transport) return;
        while (this.active < FILE_LINK_CONCURRENCY && this.pending.size > 0) {
            const first = this.pending.values().next().value;
            if (!first) return;
            const batch: PendingLookup[] = [];
            for (const entry of this.pending.values()) {
                if (entry.basePath !== first.basePath) continue;
                batch.push(entry);
                if (batch.length >= FILE_LINK_BATCH_SIZE) break;
            }
            for (const entry of batch) this.pending.delete(entry.key);
            this.run(batch, first.basePath);
        }
    }

    private run(batch: PendingLookup[], basePath: string | undefined): void {
        const transport = this.transport;
        if (!transport) return;
        this.active += 1;
        void Promise.resolve()
            .then(() => transport(batch.map(entry => entry.input), basePath))
            .then(response => this.finish(batch, response.links), () => this.finish(batch, []))
            .finally(() => {
                this.active -= 1;
                if (this.pending.size > 0) this.schedule();
            });
    }

    private finish(batch: PendingLookup[], links: readonly AgentsFileLink[]): void {
        const byInput = new Map(links.map(link => [link.input, link]));
        const resolvedAt = this.now();
        for (const entry of batch) {
            const match = byInput.get(entry.input);
            const result = match ? { input: match.input, path: match.path, type: match.type } : undefined;
            this.remember(entry.key, result, resolvedAt);
            for (const listener of [...entry.listeners]) {
                entry.listeners.delete(listener);
                listener(result);
            }
        }
    }

    private remember(key: string, result: FileLinkResolution | undefined, resolvedAt: number): void {
        this.cache.delete(key);
        this.cache.set(key, { expires: resolvedAt + (result ? FILE_LINK_CACHE_TTL_MS : FILE_LINK_MISS_TTL_MS), result });
        while (this.cache.size > FILE_LINK_CACHE_LIMIT) {
            const oldest = this.cache.keys().next().value;
            if (oldest === undefined) return;
            this.cache.delete(oldest);
        }
    }
}

const sharedResolver = new FileLinkResolver();

/** The renderer installs the host resolver once; every Markdown block shares the same cache. */
export function setFileLinkTransport(transport: FileLinkTransport): void {
    sharedResolver.setTransport(transport);
}

/** Drops cached resolutions; used when the host changes the files it can resolve. */
export function clearFileLinks(): void {
    sharedResolver.clear();
}

export interface FileLinkEnhanceOptions {
    /** Directory that relative paths resolve against, as a Workspace-relative path. */
    basePath?: string;
    onOpen: (path: string) => void;
}

/** Blocks that hold their own text; scanning them keeps off-screen content untouched. */
const BLOCK_SELECTOR = 'p, li, td, th, dt, dd, blockquote, h1, h2, h3, h4, h5, h6, summary, figcaption';
/** Regions whose text never becomes a link: existing links, code blocks, media and controls. */
const SKIPPED_SELECTOR = [
    'a',
    'pre',
    'img',
    'svg',
    'script',
    'style',
    'textarea',
    'button',
    'input',
    'select',
    'video',
    'audio',
    '[data-arkcode-file-link]',
    '.arkcode-agents-file-path'
].join(', ');

interface ResolvedEdit {
    start: number;
    end: number;
    result: FileLinkResolution | undefined;
}

/**
 * Rewrites confirmed paths inside an already rendered Markdown tree. Text nodes are split around a
 * path and the path becomes an anchor, so the rendered React nodes themselves stay untouched.
 * Only blocks near the viewport are scanned, and the work of a block starts on its intersection.
 */
export function enhanceFileLinks(root: HTMLElement, options: FileLinkEnhanceOptions): () => void {
    const basePath = options.basePath;
    const cancelLookups = new Set<CancelFileLinkLookup>();
    const observedBlocks = new WeakSet<Element>();
    const scannedBlocks = new WeakSet<Element>();
    const pendingNodes = new Set<Text>();
    let cancelled = false;
    let observer: IntersectionObserver | undefined;

    const rewrite = (node: Text, length: number, edits: readonly ResolvedEdit[]): void => {
        if (cancelled || !node.isConnected || node.data.length !== length) return;
        const confirmed = edits
            .filter((edit): edit is ResolvedEdit & { result: FileLinkResolution } => Boolean(edit.result))
            .sort((left, right) => right.start - left.start);
        for (const edit of confirmed) {
            if (edit.start < 0 || edit.end > node.data.length) continue;
            const resolution = edit.result;
            const target = node.splitText(edit.start);
            target.splitText(edit.end - edit.start);
            const anchor = document.createElement('a');
            anchor.className = 'arkcode-agents-file-path';
            anchor.dataset.arkcodeFileLink = 'true';
            anchor.setAttribute('role', 'link');
            anchor.tabIndex = 0;
            anchor.title = `Open ${resolution.path}`;
            anchor.textContent = target.data;
            const open = (): void => options.onOpen(resolution.path);
            anchor.addEventListener('click', event => {
                event.preventDefault();
                event.stopPropagation();
                open();
            });
            anchor.addEventListener('keydown', event => {
                if (event.key !== 'Enter' && event.key !== ' ') return;
                event.preventDefault();
                open();
            });
            target.replaceWith(anchor);
        }
    };

    const scanNode = (node: Text): void => {
        if (cancelled || pendingNodes.has(node)) return;
        const tokens = fileLinkTokens(node.data, node.parentElement?.tagName === 'CODE');
        if (tokens.length === 0) return;
        pendingNodes.add(node);
        const length = node.data.length;
        const edits: ResolvedEdit[] = tokens.map(token => ({ start: token.start, end: token.end, result: undefined }));
        let waiting = tokens.length;
        tokens.forEach((token, index) => {
            const edit = edits[index];
            const cancel = sharedResolver.lookup(token.input, basePath, result => {
                if (cancelled) return;
                edit.result = result;
                waiting -= 1;
                if (waiting > 0) return;
                pendingNodes.delete(node);
                rewrite(node, length, edits);
            });
            cancelLookups.add(cancel);
        });
    };

    const scanBlock = (block: Element): void => {
        if (cancelled || scannedBlocks.has(block)) return;
        scannedBlocks.add(block);
        const nodes: Text[] = [];
        const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT, {
            acceptNode(node: Node): number {
                const parent = node.parentElement;
                if (!parent || !node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
                if (parent.closest(SKIPPED_SELECTOR)) return NodeFilter.FILTER_REJECT;
                return NodeFilter.FILTER_ACCEPT;
            }
        });
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            if (node instanceof Text) nodes.push(node);
        }
        for (const node of nodes) scanNode(node);
    };

    const observe = (block: Element): void => {
        if (cancelled || observedBlocks.has(block)) return;
        observedBlocks.add(block);
        if (observer) observer.observe(block);
        else scanBlock(block);
    };

    const observeBlocksWithin = (element: Element): void => {
        if (element.matches(BLOCK_SELECTOR)) observe(element);
        for (const block of Array.from(element.querySelectorAll(BLOCK_SELECTOR))) observe(block);
    };

    // Our own anchors and the tail Text nodes of a split are added nodes too; the block that holds
    // them was already scanned, so only unknown blocks start new work.
    const mutations = new MutationObserver(records => {
        for (const record of records) {
            for (const added of Array.from(record.addedNodes)) {
                if (!(added instanceof Element)) continue;
                if (added.hasAttribute('data-arkcode-file-link') || added.closest('.arkcode-agents-file-path')) continue;
                observeBlocksWithin(added);
            }
        }
    });

    if (typeof IntersectionObserver === 'function') {
        observer = new IntersectionObserver(entries => {
            for (const entry of entries) {
                if (!entry.isIntersecting) continue;
                observer?.unobserve(entry.target);
                scanBlock(entry.target);
            }
        }, { rootMargin: FILE_LINK_NEARBY_MARGIN });
    }

    const blocks = Array.from(root.querySelectorAll(BLOCK_SELECTOR));
    if (blocks.length === 0) observe(root);
    for (const block of blocks) observe(block);
    mutations.observe(root, { childList: true, subtree: true });

    return () => {
        cancelled = true;
        observer?.disconnect();
        mutations.disconnect();
        for (const cancel of cancelLookups) cancel();
        cancelLookups.clear();
        pendingNodes.clear();
    };
}
