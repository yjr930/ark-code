export const REMOTE_IDE_RETENTION = 2;
export const REMOTE_NODE_RETENTION = 2;
export const REMOTE_STAGING_MAX_AGE_MS = 60 * 60 * 1000;
export const LEGACY_REMOTE_GRACE_MINUTES = 10;

export type RemoteHostOS = 'windows' | 'posix';

const REMOTE_IDE_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const REMOTE_NODE_DIRECTORY_PATTERN = /^node-v\d+\.\d+\.\d+-(?:win|darwin|linux)-[A-Za-z0-9_]+$/;
const REMOTE_STAGING_DIRECTORY_PATTERN = /^(\d+)-[A-Za-z0-9_-]+$/;
const REMOTE_NODE_VERSION_PATTERN = /^node-v(\d+\.\d+\.\d+)-/;
const NUMERIC_IDENTIFIER_PATTERN = /^\d+$/;

interface ParsedRemoteVersion {
    major: string;
    minor: string;
    patch: string;
    prerelease: string[];
}

function escapeRegex(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function getLegacyRemoteDirectoryRegexSource(appName: string): string {
    const sanitized = sanitizeRemoteDirectoryName(appName);
    return `^\\.${escapeRegex(sanitized)}-\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?-remote$`;
}

function normalizeRetention(value: number | undefined, fallback: number): number {
    if (value === undefined || !Number.isFinite(value)) {
        return fallback;
    }
    return Math.max(0, Math.floor(value));
}

function normalizeGraceMinutes(value: number): number {
    if (!Number.isFinite(value)) {
        return LEGACY_REMOTE_GRACE_MINUTES;
    }
    return Math.max(1, Math.ceil(value));
}

function compareStrings(left: string, right: string): number {
    if (left < right) {
        return -1;
    }
    if (left > right) {
        return 1;
    }
    return 0;
}

function normalizeNumericIdentifier(value: string): string {
    if (!NUMERIC_IDENTIFIER_PATTERN.test(value)) {
        return '0';
    }
    return value.replace(/^0+(?=\d)/, '');
}

function compareNumericIdentifiers(left: string, right: string): number {
    const normalizedLeft = normalizeNumericIdentifier(left);
    const normalizedRight = normalizeNumericIdentifier(right);
    if (normalizedLeft.length !== normalizedRight.length) {
        return normalizedLeft.length < normalizedRight.length ? -1 : 1;
    }
    return compareStrings(normalizedLeft, normalizedRight);
}

function parseRemoteVersion(version: string): ParsedRemoteVersion {
    const withoutBuild = version.split('+', 1)[0];
    const dashIndex = withoutBuild.indexOf('-');
    const core = dashIndex < 0 ? withoutBuild : withoutBuild.slice(0, dashIndex);
    const prereleaseSource = dashIndex < 0 ? '' : withoutBuild.slice(dashIndex + 1);
    const parts = core.split('.');
    return {
        major: parts[0] ?? '0',
        minor: parts[1] ?? '0',
        patch: parts[2] ?? '0',
        prerelease: prereleaseSource ? prereleaseSource.split('.') : [],
    };
}

function getRemoteNodeVersion(name: string): string {
    const match = REMOTE_NODE_VERSION_PATTERN.exec(name);
    return match ? match[1] : '';
}

function compareRemoteIdeNamesDescending(left: string, right: string): number {
    return compareRemoteVersions(right, left) || compareStrings(left, right);
}

function compareRemoteNodeNamesDescending(left: string, right: string): number {
    const versionComparison = compareRemoteVersions(getRemoteNodeVersion(right), getRemoteNodeVersion(left));
    return versionComparison || compareStrings(left, right);
}

function uniqueValidNames(directoryNames: string[], predicate: (name: string) => boolean): string[] {
    const result: string[] = [];
    const seen = new Set<string>();
    for (const name of directoryNames) {
        if (seen.has(name)) {
            continue;
        }
        seen.add(name);
        if (predicate(name)) {
            result.push(name);
        }
    }
    return result;
}

export function sanitizeRemoteDirectoryName(name: string): string {
    return name.replace(/[@<>:"\\|?*]/g, '').replace(/\//g, '-');
}

export function getLegacyRemoteAppDirectoryNamePattern(appName: string): RegExp {
    return new RegExp(getLegacyRemoteDirectoryRegexSource(appName));
}

export function isLegacyRemoteAppDirectoryName(name: string, appName: string): boolean {
    return getLegacyRemoteAppDirectoryNamePattern(appName).test(name);
}

export function isRemoteIdeVersionName(name: string): boolean {
    return REMOTE_IDE_VERSION_PATTERN.test(name);
}

export function isRemoteNodeDirectoryName(name: string): boolean {
    return REMOTE_NODE_DIRECTORY_PATTERN.test(name);
}

export function compareRemoteVersions(left: string, right: string): number {
    const parsedLeft = parseRemoteVersion(left);
    const parsedRight = parseRemoteVersion(right);
    const coreComparison =
        compareNumericIdentifiers(parsedLeft.major, parsedRight.major) ||
        compareNumericIdentifiers(parsedLeft.minor, parsedRight.minor) ||
        compareNumericIdentifiers(parsedLeft.patch, parsedRight.patch);
    if (coreComparison !== 0) {
        return coreComparison;
    }
    const leftHasPrerelease = parsedLeft.prerelease.length > 0;
    const rightHasPrerelease = parsedRight.prerelease.length > 0;
    if (!leftHasPrerelease && !rightHasPrerelease) {
        return 0;
    }
    if (!leftHasPrerelease) {
        return 1;
    }
    if (!rightHasPrerelease) {
        return -1;
    }
    const sharedLength = Math.min(parsedLeft.prerelease.length, parsedRight.prerelease.length);
    for (let index = 0; index < sharedLength; index++) {
        const leftIdentifier = parsedLeft.prerelease[index];
        const rightIdentifier = parsedRight.prerelease[index];
        if (leftIdentifier === rightIdentifier) {
            continue;
        }
        const leftIsNumeric = NUMERIC_IDENTIFIER_PATTERN.test(leftIdentifier);
        const rightIsNumeric = NUMERIC_IDENTIFIER_PATTERN.test(rightIdentifier);
        if (leftIsNumeric && rightIsNumeric) {
            const numericComparison = compareNumericIdentifiers(leftIdentifier, rightIdentifier);
            if (numericComparison !== 0) {
                return numericComparison;
            }
            continue;
        }
        if (leftIsNumeric) {
            return -1;
        }
        if (rightIsNumeric) {
            return 1;
        }
        const lexicalComparison = compareStrings(leftIdentifier, rightIdentifier);
        if (lexicalComparison !== 0) {
            return lexicalComparison;
        }
    }
    if (parsedLeft.prerelease.length === parsedRight.prerelease.length) {
        return 0;
    }
    return parsedLeft.prerelease.length < parsedRight.prerelease.length ? -1 : 1;
}

export function createRemoteStagingDirectoryName(timestamp: number, token: string): string {
    const normalizedTimestamp = Number.isFinite(timestamp) ? Math.max(0, Math.floor(timestamp)) : 0;
    const normalizedToken = token.replace(/[^A-Za-z0-9_-]/g, '');
    return `${normalizedTimestamp}-${normalizedToken || 'staging'}`;
}

export function getRemoteStagingTimestamp(name: string): number | undefined {
    const match = REMOTE_STAGING_DIRECTORY_PATTERN.exec(name);
    if (!match) {
        return undefined;
    }
    const timestamp = Number(match[1]);
    return Number.isFinite(timestamp) ? timestamp : undefined;
}

export function planRemoteIdeCleanup(options: {
    currentVersion: string;
    directoryNames: string[];
    activeVersions: string[];
    retention?: number;
}): { keep: string[]; remove: string[] } {
    const retention = normalizeRetention(options.retention, REMOTE_IDE_RETENTION);
    const protectedVersions = new Set<string>([options.currentVersion, ...options.activeVersions]);
    const candidates = uniqueValidNames(options.directoryNames, isRemoteIdeVersionName);
    const keep: string[] = [];
    const remaining: string[] = [];
    for (const name of candidates) {
        if (protectedVersions.has(name)) {
            keep.push(name);
        } else {
            remaining.push(name);
        }
    }
    remaining.sort(compareRemoteIdeNamesDescending);
    for (const name of remaining) {
        if (keep.length >= retention) {
            break;
        }
        keep.push(name);
    }
    keep.sort(compareRemoteIdeNamesDescending);
    const keepSet = new Set(keep);
    const remove = candidates.filter(name => !keepSet.has(name));
    remove.sort(compareRemoteIdeNamesDescending);
    return { keep, remove };
}

export function planRemoteNodeCleanup(options: {
    currentDirectoryName: string;
    directoryNames: string[];
    activeDirectoryNames: string[];
    retention?: number;
}): { keep: string[]; remove: string[] } {
    const retention = normalizeRetention(options.retention, REMOTE_NODE_RETENTION);
    const protectedNames = new Set<string>([options.currentDirectoryName, ...options.activeDirectoryNames]);
    const candidates = uniqueValidNames(options.directoryNames, isRemoteNodeDirectoryName);
    const keep: string[] = [];
    const remaining: string[] = [];
    for (const name of candidates) {
        if (protectedNames.has(name)) {
            keep.push(name);
        } else {
            remaining.push(name);
        }
    }
    remaining.sort(compareRemoteNodeNamesDescending);
    for (const name of remaining) {
        if (keep.length >= retention) {
            break;
        }
        keep.push(name);
    }
    keep.sort(compareRemoteNodeNamesDescending);
    const keepSet = new Set(keep);
    const remove = candidates.filter(name => !keepSet.has(name));
    remove.sort(compareRemoteNodeNamesDescending);
    return { keep, remove };
}

export function planRemoteStagingCleanup(options: {
    directoryNames: string[];
    now: number;
    maxAgeMs?: number;
}): string[] {
    const maxAgeMs = options.maxAgeMs === undefined ? REMOTE_STAGING_MAX_AGE_MS : options.maxAgeMs;
    const expired: Array<{ name: string; timestamp: number }> = [];
    for (const name of options.directoryNames) {
        const timestamp = getRemoteStagingTimestamp(name);
        if (timestamp === undefined) {
            continue;
        }
        const age = options.now - timestamp;
        if (age < 0) {
            continue;
        }
        if (age >= maxAgeMs) {
            expired.push({ name, timestamp });
        }
    }
    expired.sort((left, right) => left.timestamp - right.timestamp || compareStrings(left.name, right.name));
    return expired.map(entry => entry.name);
}

export function quotePosixShell(value: string): string {
    return `'${value.replace(/'/g, "'\\''")}'`;
}

export function quoteWindowsPowerShell(value: string): string {
    return `'${value.replace(/'/g, "''")}'`;
}

export function buildListDirectoryNamesScript(os: RemoteHostOS, directory: string): string {
    if (os === 'windows') {
        return `Get-ChildItem -LiteralPath ${quoteWindowsPowerShell(directory)} -Directory -Force -Name -ErrorAction SilentlyContinue`;
    }
    return `ls -1A ${quotePosixShell(directory)} 2>/dev/null || true`;
}

export function buildListProcessesScript(os: RemoteHostOS): string {
    if (os === 'windows') {
        return 'Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Select-Object -ExpandProperty CommandLine';
    }
    return 'ps -ax -o command= 2>/dev/null || true';
}

export function buildListLegacyRemoteDirectoriesScript(
    os: RemoteHostOS,
    homeDirectory: string,
    appName: string,
    graceMinutes = LEGACY_REMOTE_GRACE_MINUTES,
): string {
    const minutes = normalizeGraceMinutes(graceMinutes);
    if (os === 'windows') {
        const legacyRegexSource = getLegacyRemoteDirectoryRegexSource(appName);
        return `Get-ChildItem -LiteralPath ${quoteWindowsPowerShell(homeDirectory)} -Directory -Force | Where-Object { $_.Name -match ${quoteWindowsPowerShell(legacyRegexSource)} -and $_.LastWriteTime -lt (Get-Date).AddMinutes(-${minutes}) } | Select-Object -ExpandProperty Name`;
    }
    const legacyPattern = `.${sanitizeRemoteDirectoryName(appName)}-*-remote`;
    return `find ${quotePosixShell(homeDirectory)} -maxdepth 1 -type d -name ${quotePosixShell(legacyPattern)} -mmin +${minutes} -exec basename {} \\; 2>/dev/null || true`;
}

export function buildRemoveDirectoryScript(os: RemoteHostOS, directory: string): string {
    if (os === 'windows') {
        return `Remove-Item -LiteralPath ${quoteWindowsPowerShell(directory)} -Recurse -Force -ErrorAction SilentlyContinue`;
    }
    return `rm -rf ${quotePosixShell(directory)}`;
}

export function buildMovePathScript(os: RemoteHostOS, source: string, destination: string): string {
    if (os === 'windows') {
        return `Move-Item -LiteralPath ${quoteWindowsPowerShell(source)} -Destination ${quoteWindowsPowerShell(destination)}`;
    }
    return `mv ${quotePosixShell(source)} ${quotePosixShell(destination)}`;
}
