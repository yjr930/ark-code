import { URI } from '@theia/core/lib/common';
import { isWindows } from '@theia/core/lib/common/os';
import { hostPathToFileUri, parseAbsoluteHostPath } from '@arkcode/editor-app/lib/browser/absolute-path';
import { expandHomePath } from '@arkcode/editor-app/lib/browser/home-path';

const WINDOWS_DRIVE = /^[a-zA-Z]:[\\/]/;
const SCHEME = /^([a-zA-Z][a-zA-Z0-9+.-]*):/;
const HEADING_SELECTOR = 'h1, h2, h3, h4, h5, h6';
const SCROLLER_CLASS = 'arkcode-markdown-document';
const HEADING_OFFSET = 24;

export type MarkdownLinkTarget =
    | { kind: 'external' }
    | { kind: 'fragment'; fragment: string }
    | { kind: 'uri'; uri: URI }
    | { kind: 'none' };

function safeDecode(value: string): string {
    try {
        return decodeURIComponent(value);
    } catch {
        return value;
    }
}

export function resolveMarkdownLink(documentUri: URI, href: string, homePath?: string): MarkdownLinkTarget {
    const value = href.trim();
    if (!value) {
        return { kind: 'none' };
    }
    if (!WINDOWS_DRIVE.test(value)) {
        const schemeMatch = SCHEME.exec(value);
        if (schemeMatch) {
            const scheme = schemeMatch[1].toLowerCase();
            if (scheme === 'agent' || scheme === 'file') {
                return { kind: 'uri', uri: new URI(value) };
            }
            return { kind: 'external' };
        }
    }
    const hashIndex = value.indexOf('#');
    const beforeHash = hashIndex === -1 ? value : value.slice(0, hashIndex);
    const fragment = hashIndex === -1 ? '' : value.slice(hashIndex + 1);
    const queryIndex = beforeHash.indexOf('?');
    const rawPath = queryIndex === -1 ? beforeHash : beforeHash.slice(0, queryIndex);
    if (!rawPath) {
        if (fragment) {
            return { kind: 'fragment', fragment: safeDecode(fragment) };
        }
        return { kind: 'none' };
    }
    const decodedPath = safeDecode(rawPath);
    const expandedPath = expandHomePath(decodedPath, homePath, isWindows);
    const absolute = parseAbsoluteHostPath(expandedPath, isWindows);
    if (absolute) {
        return { kind: 'uri', uri: hostPathToFileUri(absolute, isWindows) };
    }
    const relativePath = isWindows ? expandedPath.replace(/\\/g, '/') : expandedPath;
    return { kind: 'uri', uri: documentUri.parent.resolve(relativePath).normalizePath() };
}

function slugify(value: string): string {
    return value
        .trim()
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s-]/gu, '')
        .replace(/\s+/g, '-');
}

export function revealMarkdownFragment(root: HTMLElement, fragment: string): void {
    const target = safeDecode(fragment).trim().toLowerCase();
    if (!target) {
        return;
    }
    const targetSlug = slugify(target);
    const headings = Array.from(root.querySelectorAll<HTMLElement>(HEADING_SELECTOR));
    const heading = headings.find(candidate => {
        const text = (candidate.textContent ?? '').trim();
        if (text.toLowerCase() === target) {
            return true;
        }
        return slugify(text) === targetSlug;
    });
    if (!heading) {
        return;
    }
    const scroller = heading.closest<HTMLElement>(`.${SCROLLER_CLASS}`);
    if (!scroller) {
        heading.scrollIntoView({ block: 'start' });
        return;
    }
    const rect = heading.getBoundingClientRect();
    const scrollerRect = scroller.getBoundingClientRect();
    scroller.scrollTop += rect.top - scrollerRect.top - HEADING_OFFSET;
}
