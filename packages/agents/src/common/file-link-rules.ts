export const FILE_LINK_MAX_PATH = 2048;
/** Long text nodes are prose, logs or pasted dumps. */
export const FILE_LINK_MAX_TEXT = 20_000;
/** Markup contract shared by the IDE and the Web UI. */
export const FILE_LINK_ATTRIBUTE = 'data-arkcode-file-link';
export const FILE_LINK_PATH_ATTRIBUTE = 'data-arkcode-file-path';
export const FILE_LINK_KIND_ATTRIBUTE = 'data-arkcode-file-kind';
/** Trailing marker of a file link; the link title carries the tooltip. */
export const FILE_LINK_ICON_CLASS = 'arkcode-file-link-icon';
export const FILE_LINK_ICON_PATH = 'M5 2.5h4.5V7M9.5 2.5 4.2 7.8';
/** Quotes and brackets bound a path instead of belonging to it. */
export const FILE_LINK_DELIMITER = /[\s<>"'`()[\]{}，。；！？、：“”‘’「」《》,;!?]/u;
export const FILE_LINK_TRAILING_PUNCTUATION = /[.:]+$/;

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;
const SCHEME = /^[a-z][a-z\d+.-]*:/i;
const WINDOWS_ABSOLUTE = /^[a-z]:[\\/]/i;
const DOMAIN = /^(?:www\.|[\w.-]+\.(?:com|org|net|io|dev|edu|gov)(?:\/|$))/i;

export interface FileLinkToken { start: number; end: number; input: string }

/** Drop a `:12`, `:12:3` or `#L12` line reference; it points into a file instead of naming it. */
export function stripFileLineReference(value: string): string {
    return value.replace(/(?:#L\d+(?:-L?\d+)?|:\d+(?::\d+)?)$/, '');
}

/**
 * A span is a file path when it is absolute, relative and contains a separator, or ends in a dotted
 * extension. Any extension passes, because the host's existence check decides which candidates
 * become links. URLs, link fragments, e-mail addresses and over-long spans never pass. Inline code
 * may contain spaces; bare prose may not, because a space ends an unquoted path. Prose and inline
 * code both accept bare names.
 */
export function isFilePathCandidate(value: string, inlineCode = false): boolean {
    if (!value || value.length > FILE_LINK_MAX_PATH || CONTROL_CHARACTERS.test(value)) return false;
    if ((!inlineCode && /\s/.test(value)) || value.includes('@') || value.startsWith('//')) return false;
    if (DOMAIN.test(value)) return false;
    const path = stripFileLineReference(value);
    if (SCHEME.test(path) && !WINDOWS_ABSOLUTE.test(path)) return false;
    if (path.includes('://') || /^[#?]/.test(path)) return false;
    if (/^(?:\.{1,2}[\\/]|\/(?!\/)|[a-z]:[\\/]|\\\\)/i.test(path)) return /[^.\\/\s]/.test(path);
    if (/[\\/]/.test(path)) return /^[\p{L}\p{N}_.~%+-]/u.test(path) && !/[<>|*?]/.test(path);
    if (/^v?\d+(?:\.\d+)+(?:[-+][\w.-]+)?$/i.test(path)) return false;
    return /^(?:[\p{L}\p{N}_%+ -]+\.)+[a-z][a-z\d_-]{0,15}$/iu.test(path) || /^\.[a-z][\w.-]*$/i.test(path);
}

/** href decoding happens once; literal percent characters in prose remain unchanged. */
export function localFileHref(href: string): string | undefined {
    if (!href || href.length > FILE_LINK_MAX_PATH || /^[#?]/.test(href) || href.startsWith('//')) return undefined;
    const rawPath = stripFileLineReference(href.split(/[?#]/, 1)[0] || '');
    if (SCHEME.test(rawPath) && !WINDOWS_ABSOLUTE.test(rawPath)) return undefined;
    try {
        const path = stripFileLineReference(decodeURIComponent(rawPath));
        if (SCHEME.test(path) && !WINDOWS_ABSOLUTE.test(path)) return undefined;
        return path && !CONTROL_CHARACTERS.test(path) ? path : undefined;
    } catch { return undefined; }
}

/**
 * Tokenize one text node. Inline code first tries the whole span, then the prose rules. Prose and
 * inline code both accept bare names; the host's existence check decides which candidates become
 * links.
 */
export function fileLinkTokens(text: string, inlineCode = false): FileLinkToken[] {
    if (!text || text.length > FILE_LINK_MAX_TEXT) return [];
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
        if (!FILE_LINK_DELIMITER.test(character)) {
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
    const value = text.slice(from, to).replace(FILE_LINK_TRAILING_PUNCTUATION, '');
    if (!value || !isFilePathCandidate(value)) return;
    tokens.push({ start: from, end: from + value.length, input: stripFileLineReference(value) });
}

/**
 * Convert a Session working directory into the Workspace-relative directory used as a resolution
 * base. Returns '' when the directory is the Workspace root, unknown, or outside the Workspace.
 */
export function workspaceRelativeDirectory(directory: string | undefined, workspacePath: string | undefined): string {
    if (!directory || !workspacePath) return '';
    const normalize = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '');
    const root = normalize(workspacePath);
    const target = normalize(directory);
    if (!root || !target) return '';
    const comparable = (value: string) => /^[a-z]:/i.test(value) ? value.toLowerCase() : value;
    if (comparable(target) === comparable(root)) return '';
    if (!comparable(target).startsWith(`${comparable(root)}/`)) return '';
    const relative = target.slice(root.length + 1);
    if (!relative || relative.split('/').some(segment => segment === '..' || segment === '.' || segment === '')) return '';
    return relative;
}
