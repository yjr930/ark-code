import URI from '@theia/core/lib/common/uri';

const WINDOWS_DRIVE_ABSOLUTE_PATTERN = /^[A-Za-z]:[\\/]/;
const WINDOWS_DRIVE_PREFIX_PATTERN = /^[A-Za-z]:/;
const WINDOWS_UNC_PATTERN = /^(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+/;
const WINDOWS_INVALID_CHARACTERS = /[<>:"|?*\u0000-\u001F]/;

/**
 * Returns the path when it is an absolute host path for the selected platform.
 * URLs, relative paths and Windows paths with invalid characters return undefined.
 */
export function parseAbsoluteHostPath(value: string, isWindows: boolean): string | undefined {
    if (!value) {
        return undefined;
    }
    if (isWindows) {
        if (WINDOWS_DRIVE_ABSOLUTE_PATTERN.test(value)) {
            return WINDOWS_INVALID_CHARACTERS.test(value.slice(2)) ? undefined : value;
        }
        if (WINDOWS_UNC_PATTERN.test(value)) {
            return WINDOWS_INVALID_CHARACTERS.test(value) ? undefined : value;
        }
        return undefined;
    }
    if (!value.startsWith('/') || value.startsWith('//') || value.includes('\0')) {
        return undefined;
    }
    return value;
}

export function isAbsoluteHostPath(value: string, isWindows: boolean): boolean {
    return parseAbsoluteHostPath(value, isWindows) !== undefined;
}

/**
 * Normalizes a workspace-relative host path for URI resolution.
 * Empty values, trailing separators, NUL, platform-invalid and absolute-like values return undefined.
 */
export function normalizeRelativeHostPath(value: string, isWindows: boolean): string | undefined {
    if (!value || value.trim().length === 0 || value.includes('\0')) {
        return undefined;
    }
    if (value.endsWith('/') || value.endsWith('\\')) {
        return undefined;
    }
    if (!isWindows) {
        return value.startsWith('/') ? undefined : value;
    }
    if (value.startsWith('/') || value.startsWith('\\') || WINDOWS_DRIVE_PREFIX_PATTERN.test(value) || WINDOWS_INVALID_CHARACTERS.test(value)) {
        return undefined;
    }
    return value.replace(/\\/g, '/');
}

/**
 * Converts an absolute host path to a file URI using the host platform path rules.
 * The literal path characters are kept in the URI path and encoded by the URI representation.
 */
export function hostPathToFileUri(hostPath: string, isWindows: boolean): URI {
    let path = isWindows ? hostPath.replace(/\\/g, '/') : hostPath;
    let authority = '';
    if (path.startsWith('//')) {
        const separatorIndex = path.indexOf('/', 2);
        if (separatorIndex === -1) {
            authority = path.slice(2);
            path = '/';
        } else {
            authority = path.slice(2, separatorIndex);
            path = path.slice(separatorIndex) || '/';
        }
    }
    if (isWindows && /^[A-Za-z]:\//.test(path)) {
        path = '/' + path;
    }
    return URI.fromComponents({ scheme: 'file', authority, path, query: '', fragment: '' });
}
