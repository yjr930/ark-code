#!/usr/bin/env node
/**
 * Stable platform and release helpers for Ark Code.
 *
 * The module is self-contained and uses Node built-ins only, so the service CLI can copy it to
 * <prefix>/bin/platform.mjs and load it with `./platform.mjs` from the installed bootstrap CLI.
 *
 * Layout under a service prefix:
 *   bin/arkcode.mjs
 *   bin/platform.mjs
 *   bin/arkcode-ide.mjs
 *   bin/arkcode-ide.exe (Windows IDE)
 *   components.json
 *   update.lock
 *   restart.lock
 *   run/jobs/<jobId>.json
 *   run/restart.json
 *   logs/update-<jobId>.log
 *   releases/agent-service/<version>/
 *   releases/ide/<version>/
 *   feed/<component>/<version>/
 *
 * The agent service release carries the Web UI under dist/agents-web. The registry is the
 * authority for the installed service and IDE versions.
 *
 * JSON helpers are asynchronous. Version, path, prefix and quoting helpers are synchronous and
 * pure apart from the Linux writability probe in defaultPrefix.
 */
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { accessSync, constants, createReadStream, createWriteStream, existsSync, lstatSync, readFileSync } from 'node:fs';
import { appendFile, chmod, copyFile, lstat, mkdir, readFile, readdir, readlink, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep, win32 } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

/** Registry and release manifest schema version implemented by this module. */
export const SCHEMA_VERSION = 1;

/** Component names used by manifests, the registry and the CLI. */
export const COMPONENTS = Object.freeze(['agent-service', 'ide']);

/** Component names that legacy registries and feed indexes may still carry. */
const LEGACY_COMPONENTS = Object.freeze(['agent-web']);

/** Release directory names under <prefix>/releases. */
export const COMPONENT_DIRECTORIES = Object.freeze({
    'agent-service': 'agent-service',
    'ide': 'ide'
});

/** Supported manifest platforms and architectures. */
export const PLATFORMS = Object.freeze(['win32', 'linux', 'darwin']);
export const ARCHITECTURES = Object.freeze(['x64', 'arm64']);

/** A lock older than this is stale even when the recorded process still exists. */
export const MAX_LOCK_AGE_MS = 2 * 60 * 60 * 1000;

const SEMVER_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;
const JOB_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

// ---------------------------------------------------------------------------------------------
// Version helpers
// ---------------------------------------------------------------------------------------------

/**
 * Validates a SemVer 2.0.0 version string and returns it.
 * Build metadata is allowed; prerelease identifiers follow the SemVer rules.
 */
export function validateVersion(version) {
    if (typeof version !== 'string' || !SEMVER_PATTERN.test(version)) {
        throw new Error(`Invalid SemVer version: ${JSON.stringify(version)}. Expected MAJOR.MINOR.PATCH with an optional prerelease and build metadata.`);
    }
    return version;
}

function parseVersion(version) {
    const match = SEMVER_PATTERN.exec(validateVersion(version));
    return {
        major: Number(match[1]),
        minor: Number(match[2]),
        patch: Number(match[3]),
        prerelease: match[4] ? match[4].split('.') : [],
        build: match[5] ?? ''
    };
}

function comparePrereleaseIdentifiers(left, right) {
    const leftIsNumber = /^\d+$/.test(left);
    const rightIsNumber = /^\d+$/.test(right);
    if (leftIsNumber && rightIsNumber) {
        const leftNumber = Number(left);
        const rightNumber = Number(right);
        return leftNumber === rightNumber ? 0 : leftNumber < rightNumber ? -1 : 1;
    }
    if (leftIsNumber) {
        return -1;
    }
    if (rightIsNumber) {
        return 1;
    }
    return left === right ? 0 : left < right ? -1 : 1;
}

/**
 * Compares two SemVer versions by precedence. Build metadata is ignored.
 * Returns -1, 0 or 1. Prerelease versions sort before the matching release.
 */
export function compareVersions(left, right) {
    const a = parseVersion(left);
    const b = parseVersion(right);
    for (const key of ['major', 'minor', 'patch']) {
        if (a[key] !== b[key]) {
            return a[key] < b[key] ? -1 : 1;
        }
    }
    if (a.prerelease.length === 0 && b.prerelease.length === 0) {
        return 0;
    }
    if (a.prerelease.length === 0) {
        return 1;
    }
    if (b.prerelease.length === 0) {
        return -1;
    }
    const length = Math.max(a.prerelease.length, b.prerelease.length);
    for (let index = 0; index < length; index += 1) {
        const leftPart = a.prerelease[index];
        const rightPart = b.prerelease[index];
        if (leftPart === undefined) {
            return -1;
        }
        if (rightPart === undefined) {
            return 1;
        }
        const result = comparePrereleaseIdentifiers(leftPart, rightPart);
        if (result !== 0) {
            return result;
        }
    }
    return 0;
}

/** A stable version has no prerelease segment. */
export function isStableVersion(version) {
    return parseVersion(version).prerelease.length === 0;
}

/**
 * Returns the next SemVer version for a bump.
 * A prerelease version bumps to the next release of its own core when bump is "patch", and to
 * the usual next minor or major version otherwise.
 */
export function nextVersion(version, bump = 'patch') {
    if (!['major', 'minor', 'patch'].includes(bump)) {
        throw new Error(`Invalid version bump: ${JSON.stringify(bump)}. Expected major, minor or patch.`);
    }
    const parsed = parseVersion(version);
    if (bump === 'major') {
        return `${parsed.major + 1}.0.0`;
    }
    if (bump === 'minor') {
        return `${parsed.major}.${parsed.minor + 1}.0`;
    }
    if (parsed.prerelease.length > 0) {
        return `${parsed.major}.${parsed.minor}.${parsed.patch}`;
    }
    return `${parsed.major}.${parsed.minor}.${parsed.patch + 1}`;
}

function normalizeArchitecture(architecture) {
    if (architecture === 'amd64') {
        return 'x64';
    }
    if (architecture === 'aarch64') {
        return 'arm64';
    }
    return architecture;
}

/**
 * Normalizes a host platform and architecture into the manifest pair.
 * Returns { platform, architecture, name }, where name is "<platform>-<architecture>".
 */
export function platformTriple(platform = process.platform, architecture = process.arch) {
    if (!PLATFORMS.includes(platform)) {
        throw new Error(`Unsupported platform: ${JSON.stringify(platform)}. Expected win32, linux or darwin.`);
    }
    const normalizedArchitecture = normalizeArchitecture(architecture);
    if (!ARCHITECTURES.includes(normalizedArchitecture)) {
        throw new Error(`Unsupported architecture: ${JSON.stringify(architecture)}. Expected x64 or arm64.`);
    }
    return {
        platform,
        architecture: normalizedArchitecture,
        name: `${platform}-${normalizedArchitecture}`
    };
}

// ---------------------------------------------------------------------------------------------
// Prefix helpers
// ---------------------------------------------------------------------------------------------

function canWriteDirectory(path) {
    try {
        accessSync(path, constants.W_OK);
        return true;
    } catch {
        return false;
    }
}

/**
 * Default service prefix for a platform.
 * Windows uses %LOCALAPPDATA%\ArkCode, Linux uses /opt/arkcode when it is writable and falls
 * back to ~/.local/share/arkcode, and macOS uses ~/Library/Application Support/ArkCode.
 */
export function defaultPrefix(platform = process.platform, env = process.env, homeDir = homedir()) {
    if (platform === 'win32') {
        const localAppData = typeof env.LOCALAPPDATA === 'string' && env.LOCALAPPDATA.trim() ? env.LOCALAPPDATA : win32.join(homeDir, 'AppData', 'Local');
        return win32.join(localAppData, 'ArkCode');
    }
    if (platform === 'darwin') {
        return posix.join(homeDir, 'Library', 'Application Support', 'ArkCode');
    }
    if (platform === 'linux') {
        const fallback = posix.join(homeDir, '.local', 'share', 'arkcode');
        if (existsSync('/opt/arkcode')) {
            return canWriteDirectory('/opt/arkcode') ? '/opt/arkcode' : fallback;
        }
        return canWriteDirectory('/opt') ? '/opt/arkcode' : fallback;
    }
    throw new Error(`Unsupported platform: ${JSON.stringify(platform)}. Expected win32, linux or darwin.`);
}

/**
 * Resolves the service prefix in this order:
 * ARKCODE_INSTALL_PREFIX, <home>/install.json servicePrefix, the platform default.
 */
export async function resolvePrefix({ env = process.env, home = homedir() } = {}) {
    const explicit = typeof env.ARKCODE_INSTALL_PREFIX === 'string' ? env.ARKCODE_INSTALL_PREFIX.trim() : '';
    if (explicit) {
        return resolve(explicit);
    }
    const record = await readInstallRecord(home);
    if (record && record.servicePrefix) {
        return resolve(record.servicePrefix);
    }
    return defaultPrefix(process.platform, env, home);
}

// ---------------------------------------------------------------------------------------------
// Installed layout paths
// ---------------------------------------------------------------------------------------------

function requirePathText(value, name) {
    if (typeof value !== 'string' || value.length === 0) {
        throw new Error(`${name} needs a non-empty path.`);
    }
    return value;
}

/** Absolute directory for one component release: <prefix>/releases/<dir>/<version>. */
export function componentReleaseDir(prefix, component, version) {
    requirePathText(prefix, 'componentReleaseDir prefix');
    const directory = COMPONENT_DIRECTORIES[component];
    if (!directory) {
        throw new Error(`Unknown component: ${JSON.stringify(component)}. Expected agent-service or ide.`);
    }
    validateVersion(version);
    return join(prefix, 'releases', directory, version);
}

/** RELEASE.json path inside a release directory. */
export function manifestPath(directory) {
    return join(requirePathText(directory, 'manifestPath directory'), 'RELEASE.json');
}

/**
 * Resolves the Web UI directory of one installed agent-service release. A merged release keeps it
 * under dist/agents-web. A release installed before the merge falls back to the legacy
 * releases/agents-web/<version> directory with the same version.
 */
export function resolveInstalledWebDirectory(prefix, releaseDirectory, version = null) {
    requirePathText(prefix, 'resolveInstalledWebDirectory prefix');
    const release = requirePathText(releaseDirectory, 'resolveInstalledWebDirectory releaseDirectory');
    const bundled = join(release, 'dist', 'agents-web');
    if (existsSync(join(bundled, 'index.html'))) {
        return bundled;
    }
    let releaseVersion = version;
    if (!releaseVersion) {
        try {
            const manifest = JSON.parse(readFileSync(manifestPath(release), 'utf8'));
            releaseVersion = typeof manifest.version === 'string' ? manifest.version : null;
        } catch {
            releaseVersion = null;
        }
    }
    const legacy = typeof releaseVersion === 'string' && releaseVersion.length > 0
        ? join(prefix, 'releases', 'agents-web', releaseVersion)
        : null;
    if (legacy && existsSync(join(legacy, 'index.html'))) {
        return legacy;
    }
    const legacyText = legacy ? ` or the legacy Web UI at ${join(legacy, 'index.html')}` : '';
    throw new Error(`The agent-service release ${release} has no Web UI at ${join(bundled, 'index.html')}${legacyText}.`);
}

/** <prefix>/components.json. */
export function registryPath(prefix) {
    return join(requirePathText(prefix, 'registryPath prefix'), 'components.json');
}

/** <prefix>/run/jobs. */
export function jobsDir(prefix) {
    return join(requirePathText(prefix, 'jobsDir prefix'), 'run', 'jobs');
}

/** <prefix>/logs. */
export function logsDir(prefix) {
    return join(requirePathText(prefix, 'logsDir prefix'), 'logs');
}

/** <prefix>/update.lock. */
export function lockPath(prefix) {
    return join(requirePathText(prefix, 'lockPath prefix'), 'update.lock');
}

/** <home>/install.json. */
export function installRecordPath(home) {
    return join(requirePathText(home, 'installRecordPath home'), 'install.json');
}

// ---------------------------------------------------------------------------------------------
// JSON helpers
// ---------------------------------------------------------------------------------------------

/** Reads and parses a JSON file with a clear error. Missing files keep error.code === "ENOENT". */
export async function readJson(path) {
    let text;
    try {
        text = await readFile(path, 'utf8');
    } catch (error) {
        if (error.code === 'ENOENT') {
            const notFound = new Error(`File not found: ${path}`);
            notFound.code = 'ENOENT';
            notFound.path = path;
            throw notFound;
        }
        throw new Error(`Cannot read ${path}: ${error.message}`);
    }
    try {
        return JSON.parse(text);
    } catch (error) {
        throw new Error(`Invalid JSON in ${path}: ${error.message}`);
    }
}

function sleep(milliseconds) {
    return new Promise(resolvePromise => setTimeout(resolvePromise, milliseconds));
}

/**
 * Writes JSON through a temporary file in the same directory, then renames it over the target.
 * The temporary file uses mode 0600. Windows retries EPERM, EACCES and EBUSY for up to 5 seconds.
 */
export async function atomicJson(path, value) {
    const directory = dirname(path);
    await mkdir(directory, { recursive: true });
    const temporary = join(directory, `.${basename(path)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
    try {
        await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
        const deadline = Date.now() + 5000;
        for (let attempt = 1; ; attempt += 1) {
            try {
                await rename(temporary, path);
                return;
            } catch (error) {
                if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || Date.now() >= deadline) {
                    throw new Error(`Cannot write ${path}: ${error.message}`);
                }
                await sleep(Math.min(attempt * 10, 100));
            }
        }
    } finally {
        await rm(temporary, { force: true }).catch(() => {});
    }
}

// ---------------------------------------------------------------------------------------------
// Registry helpers
// ---------------------------------------------------------------------------------------------

function isPlainObject(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireObject(value, name) {
    if (!isPlainObject(value)) {
        throw new Error(`${name} must be an object.`);
    }
    return value;
}

function requireAbsolutePath(value, name) {
    if (typeof value !== 'string' || !isAbsolute(value)) {
        throw new Error(`${name} must be an absolute path, and got ${JSON.stringify(value)}.`);
    }
    return resolve(value);
}

function isPathInside(parent, candidate) {
    const nested = relative(resolve(parent), resolve(candidate));
    return nested !== '' && nested !== '..' && !nested.startsWith(`..${sep}`) && !isAbsolute(nested);
}

function requireServiceApi(value, name) {
    if (!Number.isInteger(value) || value < 1) {
        throw new Error(`${name} must be a whole number from 1, and got ${JSON.stringify(value)}.`);
    }
    return value;
}

/** Empty registry used before the first install and when components.json is missing or corrupt. */
export function emptyComponents(prefix, serviceApi = 2) {
    if (typeof prefix !== 'string' || prefix.length === 0) {
        throw new Error('emptyComponents needs a prefix path.');
    }
    requireServiceApi(serviceApi, 'serviceApi');
    const now = new Date().toISOString();
    return {
        schemaVersion: SCHEMA_VERSION,
        servicePrefix: resolve(prefix),
        updatedAt: now,
        components: {
            'agent-service': {
                version: null,
                serviceApi,
                current: null,
                previous: null,
                installedAt: null,
                failed: null
            },
            'ide': {
                version: null,
                serviceApi: null,
                current: null,
                previous: null,
                installedAt: null,
                failed: null
            }
        },
        pending: null
    };
}

function validateRegistryPending(pending, prefix) {
    const value = requireObject(pending, 'pending');
    if (typeof value.jobId !== 'string' || value.jobId.length === 0) {
        throw new Error('pending.jobId must be a non-empty string.');
    }
    if (!COMPONENTS.includes(value.component) && !LEGACY_COMPONENTS.includes(value.component)) {
        throw new Error(`pending.component must be agent-service or ide, and got ${JSON.stringify(value.component)}.`);
    }
    if (typeof value.action !== 'string' || value.action.length === 0) {
        throw new Error('pending.action must be a non-empty string.');
    }
    for (const [versionKey, pathKey] of [['targetVersion', 'targetPath'], ['rollbackVersion', 'rollbackPath']]) {
        if (value[versionKey] === undefined || value[versionKey] === null) {
            throw new Error(`pending.${versionKey} is required.`);
        }
        validateVersion(value[versionKey]);
        const target = requireAbsolutePath(value[pathKey], `pending.${pathKey}`);
        if (!isPathInside(join(prefix, 'releases'), target)) {
            throw new Error(`pending.${pathKey} must be inside ${join(prefix, 'releases')}, and got ${target}.`);
        }
    }
    if (value.previousPath !== undefined && value.previousPath !== null) {
        const previous = requireAbsolutePath(value.previousPath, 'pending.previousPath');
        if (!isPathInside(join(prefix, 'releases'), previous)) {
            throw new Error(`pending.previousPath must be inside ${join(prefix, 'releases')}, and got ${previous}.`);
        }
    }
    if (value.previousVersion !== undefined && value.previousVersion !== null) {
        validateVersion(value.previousVersion);
    }
    if (value.startedAt !== undefined && (typeof value.startedAt !== 'string' || Number.isNaN(Date.parse(value.startedAt)))) {
        throw new Error(`pending.startedAt must be an ISO 8601 timestamp, and got ${JSON.stringify(value.startedAt)}.`);
    }
    if (value.pid !== undefined && (!Number.isInteger(value.pid) || value.pid <= 0)) {
        throw new Error(`pending.pid must be a positive whole number, and got ${JSON.stringify(value.pid)}.`);
    }
    if (value.log !== undefined && (typeof value.log !== 'string' || value.log.length === 0)) {
        throw new Error('pending.log must be a non-empty path.');
    }
    // A legacy pending.webPayload is accepted during reads and dropped by the next registry write.
}

/**
 * Validates a components.json value. Paths must be absolute and inside <prefix>/releases.
 * The prefix argument defaults to registry.servicePrefix.
 */
export function validateRegistry(registry, prefix = registry?.servicePrefix) {
    requireObject(registry, 'components.json');
    if (registry.schemaVersion !== SCHEMA_VERSION) {
        throw new Error(`components.json schemaVersion must be ${SCHEMA_VERSION}, and got ${JSON.stringify(registry.schemaVersion)}.`);
    }
    const registryPrefix = requireAbsolutePath(registry.servicePrefix, 'components.json servicePrefix');
    if (prefix !== undefined && requireAbsolutePath(prefix, 'components.json servicePrefix') !== registryPrefix) {
        throw new Error(`components.json servicePrefix ${registry.servicePrefix} does not match ${prefix}.`);
    }
    const components = requireObject(registry.components, 'components.json components');
    for (const name of Object.keys(components)) {
        if (!COMPONENTS.includes(name) && !LEGACY_COMPONENTS.includes(name)) {
            throw new Error(`Unknown component in components.json: ${name}.`);
        }
    }
    for (const name of COMPONENTS) {
        if (components[name] === undefined && name === 'ide') {
            continue;
        }
        const entry = requireObject(components[name], `components.${name}`);
        if (entry.version !== undefined && entry.version !== null) {
            validateVersion(entry.version);
        }
        if (name === 'agent-service') {
            requireServiceApi(entry.serviceApi, `${name}.serviceApi`);
        } else if (entry.serviceApi !== null && entry.serviceApi !== undefined) {
            throw new Error(`${name}.serviceApi must be null.`);
        }
        for (const key of ['current', 'previous']) {
            const value = entry[key];
            if (value === undefined || value === null) {
                continue;
            }
            const target = requireAbsolutePath(value, `${name}.${key}`);
            if (!isPathInside(join(registryPrefix, 'releases'), target)) {
                throw new Error(`${name}.${key} must be inside ${join(registryPrefix, 'releases')}, and got ${target}.`);
            }
        }
        if (entry.installedAt !== undefined && entry.installedAt !== null && typeof entry.installedAt !== 'string') {
            throw new Error(`${name}.installedAt must be a string or null.`);
        }
        if (entry.failed !== undefined && entry.failed !== null) {
            requireObject(entry.failed, `${name}.failed`);
        }
    }
    if (registry.pending !== undefined && registry.pending !== null) {
        validateRegistryPending(registry.pending, registryPrefix);
    }
    return registry;
}

/**
 * Adds missing component entries from the empty registry and drops legacy entries so older prefixes
 * keep loading and the next write stores only the current components.
 */
function fillMissingComponents(prefix, registry) {
    if (!isPlainObject(registry) || !isPlainObject(registry.components)) {
        return registry;
    }
    const defaults = emptyComponents(prefix, 2);
    const components = {};
    for (const name of COMPONENTS) {
        components[name] = registry.components[name] === undefined
            ? { ...defaults.components[name] }
            : { ...registry.components[name] };
    }
    let pending = registry.pending ?? null;
    if (isPlainObject(pending)) {
        const { webPayload, ...rest } = pending;
        pending = rest;
    }
    return { ...registry, components, pending };
}

/** Reads components.json. A missing or corrupt registry yields the empty default. */
export async function readComponents(prefix) {
    try {
        const registry = fillMissingComponents(prefix, await readJson(registryPath(prefix)));
        return validateRegistry(registry, prefix);
    } catch {
        return emptyComponents(prefix, 2);
    }
}

/** Validates and atomically writes components.json with a fresh updatedAt. */
export async function writeComponents(prefix, state) {
    requirePathText(prefix, 'writeComponents prefix');
    requireObject(state, 'components.json');
    const normalized = fillMissingComponents(prefix, {
        ...state,
        schemaVersion: SCHEMA_VERSION,
        servicePrefix: resolve(prefix),
        updatedAt: new Date().toISOString(),
        components: { ...(state.components ?? {}) },
        pending: state.pending ?? null
    });
    validateRegistry(normalized, prefix);
    await atomicJson(registryPath(prefix), normalized);
    return normalized;
}

// ---------------------------------------------------------------------------------------------
// Release manifest helpers
// ---------------------------------------------------------------------------------------------

/**
 * Validates a RELEASE.json value.
 * Expectations can pin component, version, platform and architecture.
 */
export function validateManifest(manifest, expectation = {}) {
    requireObject(manifest, 'RELEASE.json');
    if (manifest.schemaVersion !== SCHEMA_VERSION) {
        throw new Error(`RELEASE.json schemaVersion must be ${SCHEMA_VERSION}, and got ${JSON.stringify(manifest.schemaVersion)}.`);
    }
    if (!COMPONENTS.includes(manifest.component)) {
        throw new Error(`Unknown RELEASE.json component: ${JSON.stringify(manifest.component)}.`);
    }
    if (expectation.component && manifest.component !== expectation.component) {
        throw new Error(`RELEASE.json component is ${manifest.component}, and ${expectation.component} was expected.`);
    }
    validateVersion(manifest.version);
    if (expectation.version && manifest.version !== expectation.version) {
        throw new Error(`RELEASE.json version is ${manifest.version}, and ${expectation.version} was expected.`);
    }
    if (typeof manifest.builtAt !== 'string' || Number.isNaN(Date.parse(manifest.builtAt))) {
        throw new Error(`RELEASE.json builtAt must be an ISO 8601 timestamp, and got ${JSON.stringify(manifest.builtAt)}.`);
    }

    if (!PLATFORMS.includes(manifest.platform)) {
        throw new Error(`RELEASE.json platform must be win32, linux or darwin, and got ${JSON.stringify(manifest.platform)}.`);
    }
    if (!ARCHITECTURES.includes(manifest.architecture)) {
        throw new Error(`RELEASE.json architecture must be x64 or arm64, and got ${JSON.stringify(manifest.architecture)}.`);
    }
    if (expectation.platform && manifest.platform !== expectation.platform) {
        throw new Error(`RELEASE.json platform is ${manifest.platform}, and ${expectation.platform} was expected.`);
    }
    if (expectation.architecture && manifest.architecture !== expectation.architecture) {
        throw new Error(`RELEASE.json architecture is ${manifest.architecture}, and ${expectation.architecture} was expected.`);
    }

    const provides = requireObject(manifest.provides, 'RELEASE.json provides');
    const requires = requireObject(manifest.requires, 'RELEASE.json requires');
    if (manifest.component === 'agent-service') {
        requireServiceApi(provides.serviceApi, 'RELEASE.json provides.serviceApi');
        if (typeof manifest.piCoreVersion !== 'string' || manifest.piCoreVersion.length === 0) {
            throw new Error('RELEASE.json piCoreVersion must be a non-empty string for agent-service.');
        }
        if (typeof manifest.sourceCommit !== 'string' || manifest.sourceCommit.length === 0) {
            throw new Error('RELEASE.json sourceCommit must be a non-empty string for agent-service.');
        }
        if (typeof manifest.sourceDirty !== 'boolean') {
            throw new Error('RELEASE.json sourceDirty must be a boolean for agent-service.');
        }
    } else {
        const supported = requires.serviceApi;
        if (!Array.isArray(supported) || supported.length === 0) {
            throw new Error(`RELEASE.json requires.serviceApi must be a non-empty integer array for ${manifest.component}.`);
        }
        for (const value of supported) {
            requireServiceApi(value, `RELEASE.json requires.serviceApi entry for ${manifest.component}`);
        }
        if (requires.agentService !== undefined && (typeof requires.agentService !== 'string' || requires.agentService.trim().length === 0)) {
            throw new Error(`RELEASE.json requires.agentService must be a non-empty string for ${manifest.component}.`);
        }
    }
    return manifest;
}

/** Reads and structurally validates RELEASE.json from a release directory. */
export async function readManifest(directory) {
    const path = manifestPath(directory);
    let manifest;
    try {
        manifest = await readJson(path);
    } catch (error) {
        throw new Error(`Cannot read release manifest ${path}: ${error.message}`);
    }
    return validateManifest(manifest);
}

// ---------------------------------------------------------------------------------------------
// Hashing
// ---------------------------------------------------------------------------------------------

/** Returns the lowercase SHA-256 hex digest of a file. */
export async function sha256File(path) {
    try {
        await stat(path);
    } catch (error) {
        if (error.code === 'ENOENT') {
            throw new Error(`Cannot hash missing file: ${path}`);
        }
        throw new Error(`Cannot read ${path} for hashing: ${error.message}`);
    }
    const hash = createHash('sha256');
    await pipeline(createReadStream(path), hash);
    return hash.digest('hex');
}

// ---------------------------------------------------------------------------------------------
// Locks
// ---------------------------------------------------------------------------------------------

function isProcessAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) {
        return false;
    }
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return error.code === 'EPERM';
    }
}

function validateJobId(jobId) {
    if (typeof jobId !== 'string' || !JOB_ID_PATTERN.test(jobId) || jobId.includes('..')) {
        throw new Error(`Invalid job id: ${JSON.stringify(jobId)}.`);
    }
    return jobId;
}

/** Builds a job id from the current UTC time and the component name. */
export function jobIdFor(component = 'agent-service', date = new Date()) {
    if (typeof component !== 'string' || !/^[a-z0-9-]+$/.test(component)) {
        throw new Error(`Invalid job component: ${JSON.stringify(component)}.`);
    }
    return `${date.toISOString().replace(/[:.]/g, '-')}-${component}`;
}

/** Log path for a component update job. */
export function jobLogPath(prefix, jobId) {
    return join(logsDir(prefix), `update-${validateJobId(jobId)}.log`);
}

async function lockIsStale(path, record) {
    let startedAt = record && typeof record.startedAt === 'string' ? Date.parse(record.startedAt) : Number.NaN;
    if (Number.isNaN(startedAt)) {
        try {
            startedAt = (await stat(path)).mtimeMs;
        } catch {
            return true;
        }
    }
    if (Date.now() - startedAt > MAX_LOCK_AGE_MS) {
        return true;
    }
    return !isProcessAlive(Number(record?.pid));
}

/**
 * Acquires one JSON lock file with exclusive create. A lock is stale when its process does not
 * exist or it is older than two hours. A live lock throws the documented conflict error.
 */
async function acquireExclusiveLock(path, record, description) {
    await mkdir(dirname(path), { recursive: true });
    for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
            await writeFile(path, `${JSON.stringify(record, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
            return record;
        } catch (error) {
            if (!['EEXIST', 'EPERM', 'EACCES'].includes(error.code)) {
                throw new Error(`Cannot acquire the ${description} lock at ${path}: ${error.message}`);
            }
            let existing = null;
            try {
                existing = await readJson(path);
            } catch {
                existing = null;
            }
            if (existing && !(await lockIsStale(path, existing))) {
                throw new Error(`Another Ark Code ${description} is running (job ${existing.jobId ?? 'unknown'}, pid ${existing.pid ?? 'unknown'}).`);
            }
            await rm(path, { force: true });
        }
    }
    throw new Error(`Cannot acquire the ${description} lock at ${path}.`);
}

/** Removes one lock file when it belongs to jobId, or when no job id is given. */
async function releaseLockFile(path, jobId) {
    let existing = null;
    try {
        existing = await readJson(path);
    } catch (error) {
        if (error.code === 'ENOENT') {
            return false;
        }
    }
    if (jobId !== undefined && existing?.jobId !== jobId) {
        return false;
    }
    await rm(path, { force: true });
    return true;
}

/**
 * Acquires <prefix>/update.lock with exclusive create.
 * The lock records { jobId, component, pid, startedAt }.
 */
export async function acquireLock(prefix, job = {}) {
    const record = {
        jobId: job.jobId ?? jobIdFor(job.component ?? 'agent-service'),
        component: job.component ?? null,
        pid: Number.isInteger(job.pid) ? job.pid : process.pid,
        startedAt: job.startedAt ?? new Date().toISOString()
    };
    validateJobId(record.jobId);
    return await acquireExclusiveLock(lockPath(prefix), record, 'component update');
}

/** Releases the update lock when it belongs to jobId, or when no job id is given. */
export async function releaseLock(prefix, jobId) {
    return await releaseLockFile(lockPath(prefix), jobId);
}

/** <prefix>/restart.lock guards one restart takeover. */
export function restartLockPath(prefix) {
    return join(requirePathText(prefix, 'restartLockPath prefix'), 'restart.lock');
}

/**
 * Acquires <prefix>/restart.lock with exclusive create. Only the restart helper takes it, so a
 * second restart cannot stop the service while the first helper is between stop and start.
 */
export async function acquireRestartLock(prefix, job = {}) {
    const record = {
        jobId: job.jobId ?? null,
        pid: Number.isInteger(job.pid) ? job.pid : process.pid,
        startedAt: job.startedAt ?? new Date().toISOString()
    };
    if (record.jobId !== null) {
        validateJobId(record.jobId);
    }
    return await acquireExclusiveLock(restartLockPath(prefix), record, 'service restart');
}

/** Releases the restart lock when it belongs to jobId, or when no job id is given. */
export async function releaseRestartLock(prefix, jobId) {
    return await releaseLockFile(restartLockPath(prefix), jobId);
}

// ---------------------------------------------------------------------------------------------
// Process tree helpers
// ---------------------------------------------------------------------------------------------

/**
 * Selects the process tree rooted at rootPid from [pid, parentPid] pairs. preservePid and its
 * descendants form the protected set. selfInside reports whether preservePid is a positive
 * process id inside the tree that differs from rootPid.
 */
export function selectProcessTree(pairs, rootPid, preservePid = null) {
    const children = new Map();
    for (const entry of pairs ?? []) {
        if (!Array.isArray(entry) || entry.length < 2) {
            continue;
        }
        const [pid, parentPid] = entry;
        if (!Number.isInteger(pid) || !Number.isInteger(parentPid) || pid <= 0 || parentPid < 0) {
            continue;
        }
        const list = children.get(parentPid);
        if (list) {
            list.push(pid);
        } else {
            children.set(parentPid, [pid]);
        }
    }
    function collect(startPid) {
        if (!Number.isInteger(startPid) || startPid <= 0) {
            return [];
        }
        const visited = new Set([startPid]);
        const collected = [startPid];
        for (let index = 0; index < collected.length; index += 1) {
            for (const child of children.get(collected[index]) ?? []) {
                if (visited.has(child)) {
                    continue;
                }
                visited.add(child);
                collected.push(child);
            }
        }
        return collected;
    }
    const tree = collect(rootPid);
    const preserveValid = Number.isInteger(preservePid) && preservePid > 0;
    const selfInside = preserveValid && preservePid !== rootPid && tree.includes(preservePid);
    const protectedPids = preserveValid ? new Set(collect(preservePid)) : new Set();
    const targets = tree.filter(pid => !protectedPids.has(pid));
    return { tree, targets, selfInside };
}

function parseProcessPairs(output) {
    const pairs = [];
    for (const line of String(output ?? '').split(/\r?\n/)) {
        const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
        if (!match) {
            continue;
        }
        pairs.push([Number(match[1]), Number(match[2])]);
    }
    return pairs;
}

function readProcessPairs() {
    if (process.platform === 'win32') {
        const script = 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId)" }';
        const result = spawnSync('powershell.exe', powershellScript(script), {
            encoding: 'utf8',
            windowsHide: true,
            timeout: 60000
        });
        if (result.error || result.status !== 0) {
            return [];
        }
        return parseProcessPairs(result.stdout);
    }
    const result = spawnSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' });
    if (result.error || result.status !== 0) {
        return [];
    }
    return parseProcessPairs(result.stdout);
}

function signalProcessTree(rootPid, signal) {
    if (process.platform === 'win32') {
        spawnSync('taskkill', ['/PID', String(rootPid), '/T', '/F'], { encoding: 'utf8', windowsHide: true });
        return;
    }
    for (const target of [-rootPid, rootPid]) {
        try {
            process.kill(target, signal);
        } catch {
            // The process or its group is already gone.
        }
    }
}

function signalProcessOnly(rootPid, signal) {
    if (process.platform === 'win32') {
        spawnSync('taskkill', ['/PID', String(rootPid), '/F'], { encoding: 'utf8', windowsHide: true });
        return;
    }
    try {
        process.kill(rootPid, signal);
    } catch {
        // The process is already gone.
    }
}

/**
 * Terminates rootPid and its process tree, and returns the pids that were signalled. On Windows
 * taskkill /T follows the parent relation. On other platforms the process table is read before any
 * signal is sent, so a descendant that started its own process group, such as the detached IDE
 * backend, is still reachable through its parent. When preservePid is inside the tree, each target
 * process is signalled individually so the preserved process survives the termination.
 */
export function terminateProcessTree(rootPid, options = {}) {
    const { preservePid = null, signal = process.platform === 'win32' ? 'SIGKILL' : 'SIGTERM' } = options;
    const pairs = process.platform === 'win32' && preservePid === null ? [] : readProcessPairs();
    if (pairs.length === 0) {
        if (preservePid === null) {
            signalProcessTree(rootPid, signal);
        } else {
            signalProcessOnly(rootPid, signal);
        }
        return [rootPid];
    }
    const selection = selectProcessTree(pairs, rootPid, preservePid);
    if (preservePid !== null && selection.selfInside) {
        for (const pid of selection.targets) {
            try {
                process.kill(pid, signal);
            } catch {
                // The process already exited.
            }
        }
        return selection.targets;
    }
    if (process.platform === 'win32') {
        signalProcessTree(rootPid, signal);
        return [rootPid];
    }
    signalProcessTree(rootPid, signal);
    for (const pid of selection.targets) {
        if (pid === rootPid) {
            continue;
        }
        signalProcessOnly(pid, signal);
    }
    return selection.targets;
}

// ---------------------------------------------------------------------------------------------
// Update jobs and logs
// ---------------------------------------------------------------------------------------------

/** Creates <prefix>/run/jobs/<jobId>.json and returns the job record. */
export async function createJob(prefix, job = {}) {
    const component = job.component ?? 'agent-service';
    if (!COMPONENTS.includes(component)) {
        throw new Error(`Invalid job component: ${JSON.stringify(component)}. Expected agent-service or ide.`);
    }
    const action = job.action ?? 'update';
    if (typeof action !== 'string' || action.length === 0) {
        throw new Error('Job action must be a non-empty string.');
    }
    const baseId = validateJobId(job.jobId ?? jobIdFor(component));
    const directory = jobsDir(prefix);
    await mkdir(directory, { recursive: true });
    let jobId = baseId;
    for (let counter = 1; existsSync(join(directory, `${jobId}.json`)); counter += 1) {
        jobId = `${baseId}-${counter}`;
    }
    const now = new Date().toISOString();
    if (job.targetVersion !== undefined && job.targetVersion !== null) {
        validateVersion(job.targetVersion);
    }
    if (job.rollbackVersion !== undefined && job.rollbackVersion !== null) {
        validateVersion(job.rollbackVersion);
    }
    const record = {
        schemaVersion: SCHEMA_VERSION,
        jobId,
        component,
        action,
        status: job.status ?? 'running',
        phase: job.phase ?? 'resolving',
        targetVersion: job.targetVersion ?? null,
        targetPath: job.targetPath ?? null,
        rollbackVersion: job.rollbackVersion ?? null,
        rollbackPath: job.rollbackPath ?? null,
        createdAt: job.createdAt ?? now,
        startedAt: job.startedAt ?? now,
        updatedAt: now,
        finishedAt: job.finishedAt ?? null,
        pid: Number.isInteger(job.pid) ? job.pid : process.pid,
        log: job.log ?? jobLogPath(prefix, jobId),
        logPath: job.logPath ?? job.log ?? jobLogPath(prefix, jobId),
        error: job.error ?? null,
        message: job.message ?? null,
        progress: { receivedBytes: 0, totalBytes: 0 },
        steps: [],
        restartRequired: false
    };
    await atomicJson(join(directory, `${jobId}.json`), record);
    return record;
}

/** Reads one job record. */
export async function readJob(prefix, jobId) {
    validateJobId(jobId);
    return await readJson(join(jobsDir(prefix), `${jobId}.json`));
}

/** Merges a patch into a job record and writes it atomically. */
export async function updateJob(prefix, jobId, patch = {}) {
    validateJobId(jobId);
    const current = await readJob(prefix, jobId);
    const next = {
        ...current,
        ...patch,
        schemaVersion: current.schemaVersion ?? SCHEMA_VERSION,
        jobId: current.jobId,
        updatedAt: new Date().toISOString()
    };
    await atomicJson(join(jobsDir(prefix), `${jobId}.json`), next);
    return next;
}

/** Appends one timestamped line to <prefix>/logs/update-<jobId>.log. */
export async function appendLog(prefix, jobId, message) {
    const path = jobLogPath(prefix, jobId);
    await mkdir(dirname(path), { recursive: true });
    const text = String(message).replace(/\r\n/g, '\n').replace(/\n$/, '');
    await appendFile(path, `${new Date().toISOString()} ${text}\n`, { mode: 0o600 });
    return path;
}

// ---------------------------------------------------------------------------------------------
// Install record
// ---------------------------------------------------------------------------------------------

/**
 * Reads <home>/install.json. Returns null when the file is missing and throws when it is
 * malformed.
 */
export async function readInstallRecord(home) {
    const path = installRecordPath(home);
    let record;
    try {
        record = await readJson(path);
    } catch (error) {
        if (error.code === 'ENOENT') {
            return null;
        }
        throw new Error(`Cannot read install record ${path}: ${error.message}`);
    }
    requireObject(record, `install record ${path}`);
    if (record.schemaVersion !== SCHEMA_VERSION) {
        throw new Error(`Install record ${path} schemaVersion must be ${SCHEMA_VERSION}.`);
    }
    requireAbsolutePath(record.servicePrefix, `install record ${path} servicePrefix`);
    if (record.ideRoot !== undefined && record.ideRoot !== null) {
        requireAbsolutePath(record.ideRoot, `install record ${path} ideRoot`);
    }
    return record;
}

/** Writes <home>/install.json atomically with mode 0600. */
export async function writeInstallRecord(home, { servicePrefix, ideRoot = null, writtenBy = 'arkcode' } = {}) {
    const record = {
        schemaVersion: SCHEMA_VERSION,
        servicePrefix: requireAbsolutePath(servicePrefix, 'install record servicePrefix'),
        ideRoot: ideRoot === null || ideRoot === undefined ? null : requireAbsolutePath(ideRoot, 'install record ideRoot'),
        writtenAt: new Date().toISOString(),
        writtenBy: String(writtenBy)
    };
    await atomicJson(installRecordPath(home), record);
    return record;
}

// ---------------------------------------------------------------------------------------------
// Release feeds
// ---------------------------------------------------------------------------------------------

const SHA256_PATTERN = /^[0-9a-fA-F]{64}$/;
const GITHUB_DEFAULT_REPOSITORY = 'yjr930/ark-code';
const GITHUB_API_HOST = 'api.github.com';
const FEED_INDEX_SCHEMA_VERSION = 1;

function isHttpUrl(value) {
    try {
        const parsed = new URL(value);
        return parsed.protocol === 'https:' || parsed.protocol === 'http:';
    } catch {
        return false;
    }
}

/**
 * Reads the release feed configuration from the environment.
 * ARKCODE_RELEASE_FEED selects a local directory (or an HTTP base URL). Without it the GitHub
 * Release feed of ARKCODE_RELEASE_REPOSITORY is used. ARKCODE_RELEASE_TOKEN is optional.
 */
export function releaseFeedSettings(env = process.env) {
    const configured = typeof env.ARKCODE_RELEASE_FEED === 'string' ? env.ARKCODE_RELEASE_FEED.trim() : '';
    const token = typeof env.ARKCODE_RELEASE_TOKEN === 'string' && env.ARKCODE_RELEASE_TOKEN.trim() ? env.ARKCODE_RELEASE_TOKEN.trim() : null;
    if (configured) {
        return {
            source: isHttpUrl(configured) ? 'http' : 'local',
            location: isHttpUrl(configured) ? configured.replace(/\/+$/, '') : resolve(configured),
            repository: null,
            token
        };
    }
    const repository = (typeof env.ARKCODE_RELEASE_REPOSITORY === 'string' && env.ARKCODE_RELEASE_REPOSITORY.trim()) || GITHUB_DEFAULT_REPOSITORY;
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
        throw new Error(`ARKCODE_RELEASE_REPOSITORY must be owner/name, and got ${JSON.stringify(repository)}.`);
    }
    return { source: 'github', location: repository, repository, token };
}

function normalizeFeedIndex(value, origin) {
    requireObject(value, `Feed index ${origin}`);
    if (value.schemaVersion !== FEED_INDEX_SCHEMA_VERSION) {
        throw new Error(`Feed index ${origin} schemaVersion must be ${FEED_INDEX_SCHEMA_VERSION}, and got ${JSON.stringify(value.schemaVersion)}.`);
    }
    const components = requireObject(value.components, `Feed index ${origin} components`);
    const result = {};
    // The IDE release shares the feed index with the agent service. Legacy agent-web entries are
    // ignored during reads and dropped by the next feed index write.
    const knownComponents = [...COMPONENTS];
    for (const name of Object.keys(components)) {
        if (LEGACY_COMPONENTS.includes(name)) {
            continue;
        }
        if (!knownComponents.includes(name)) {
            throw new Error(`Unknown component in feed index ${origin}: ${JSON.stringify(name)}.`);
        }
        const versions = components[name];
        if (!Array.isArray(versions)) {
            throw new Error(`Feed index ${origin} components.${name} must be an array.`);
        }
        const seen = new Set();
        for (const version of versions) {
            validateVersion(version);
            if (seen.has(version)) {
                throw new Error(`Feed index ${origin} lists ${name} ${version} twice.`);
            }
            seen.add(version);
        }
        result[name] = versions.slice();
    }
    for (const name of COMPONENTS) {
        result[name] ??= [];
    }
    return result;
}

/** Installed local release feed directory: <prefix>/feed. */
export function feedDirectory(prefix) {
    return join(requirePathText(prefix, 'feedDirectory prefix'), 'feed');
}

/** Returns the installed local feed when <prefix>/feed/index.json exists, or null. */
export function localFeed(prefix, env = process.env) {
    const directory = feedDirectory(prefix);
    if (!existsSync(join(directory, 'index.json'))) {
        return null;
    }
    const token = typeof env.ARKCODE_RELEASE_TOKEN === 'string' && env.ARKCODE_RELEASE_TOKEN.trim() ? env.ARKCODE_RELEASE_TOKEN.trim() : null;
    return { source: 'local', location: directory, repository: null, token };
}

async function copyDirectoryOverwrite(source, destination) {
    await mkdir(destination, { recursive: true });
    const entries = await readdir(source, { withFileTypes: true });
    for (const entry of entries) {
        const from = join(source, entry.name);
        const to = join(destination, entry.name);
        const info = await lstat(from);
        if (info.isSymbolicLink()) {
            const target = await readlink(from);
            await rm(to, { recursive: true, force: true });
            await symlink(target, to);
            continue;
        }
        if (info.isDirectory()) {
            await copyDirectoryOverwrite(from, to);
            continue;
        }
        if (info.isFile()) {
            await rm(to, { recursive: true, force: true });
            await copyFile(from, to);
            continue;
        }
        throw new Error(`Cannot copy ${from}: only files, directories and symbolic links are supported.`);
    }
}

/**
 * Copies one built release directory into the installed local feed under
 * <prefix>/feed/<component>/<version>/ and merges the version into <prefix>/feed/index.json.
 */
export async function injectReleaseDirectory({ prefix, component, version, sourceDirectory }) {
    requirePathText(prefix, 'injectReleaseDirectory prefix');
    if (!COMPONENTS.includes(component)) {
        throw new Error(`Unknown component: ${JSON.stringify(component)}. Expected agent-service or ide.`);
    }
    validateVersion(version);
    const source = resolve(requirePathText(sourceDirectory, 'injectReleaseDirectory sourceDirectory'));
    let sourceInfo;
    try {
        sourceInfo = await lstat(source);
    } catch (error) {
        throw new Error(`Cannot read the release directory ${source}: ${error.message}`);
    }
    if (!sourceInfo.isDirectory()) {
        throw new Error(`The release directory ${source} is not a directory.`);
    }
    const sumsPath = join(source, 'SHA256SUMS');
    try {
        const sumsInfo = await lstat(sumsPath);
        if (!sumsInfo.isFile()) {
            throw new Error('not a regular file');
        }
    } catch (error) {
        throw new Error(`The release directory ${source} has no SHA256SUMS: ${error.message}`);
    }
    const entries = await readdir(source, { withFileTypes: true });
    if (!entries.some(entry => entry.isFile() && /\.(zip|tar\.gz)$/i.test(entry.name))) {
        throw new Error(`The release directory ${source} has no .zip or .tar.gz archive.`);
    }
    const feed = feedDirectory(prefix);
    const versionDirectory = join(feed, component, version);
    if (resolve(source) !== resolve(versionDirectory)) {
        await copyDirectoryOverwrite(source, versionDirectory);
    }
    const indexPath = join(feed, 'index.json');
    let rawIndex = null;
    try {
        rawIndex = await readJson(indexPath);
    } catch (error) {
        if (error.code !== 'ENOENT') {
            throw error;
        }
    }
    const normalized = normalizeFeedIndex(rawIndex ?? { schemaVersion: FEED_INDEX_SCHEMA_VERSION, components: {} }, indexPath);
    const components = {};
    for (const [name, versions] of Object.entries(normalized)) {
        components[name] = versions.slice();
    }
    components[component] ??= [];
    if (!components[component].includes(version)) {
        components[component].push(version);
    }
    components[component].sort(compareVersions);
    const index = {
        ...(rawIndex ?? {}),
        schemaVersion: FEED_INDEX_SCHEMA_VERSION,
        components
    };
    await atomicJson(indexPath, index);
    return { feed, versionDirectory, index: indexPath };
}

async function readLocalFeedIndex(directory) {
    const root = resolve(directory);
    const indexPath = join(root, 'index.json');
    let raw;
    try {
        raw = await readJson(indexPath);
    } catch (error) {
        throw new Error(`Cannot read the local release feed index ${indexPath}: ${error.message}`);
    }
    return normalizeFeedIndex(raw, indexPath);
}

async function readHttpFeedIndex(baseUrl) {
    const url = `${baseUrl}/index.json`;
    const response = await requestBuffer(url, { allowHttp: true, timeout: 30000 });
    if (response.statusCode !== 200) {
        throw new Error(`Cannot read the HTTP release feed index ${url}: HTTP ${response.statusCode}.`);
    }
    let raw;
    try {
        raw = JSON.parse(response.body.toString('utf8'));
    } catch (error) {
        throw new Error(`Invalid JSON in the HTTP release feed index ${url}: ${error.message}`);
    }
    return normalizeFeedIndex(raw, url);
}

/** Lists feed versions for one component as [{ version, prerelease }]. */
export async function listReleaseVersions(feed, component) {
    if (!COMPONENTS.includes(component)) {
        throw new Error(`Unknown component: ${JSON.stringify(component)}.`);
    }
    if (feed.source === 'local') {
        const index = await readLocalFeedIndex(feed.location);
        return index[component].map(version => ({ version, prerelease: !isStableVersion(version) }));
    }
    if (feed.source === 'http') {
        const index = await readHttpFeedIndex(feed.location);
        return index[component].map(version => ({ version, prerelease: !isStableVersion(version) }));
    }
    const releases = await listGithubReleases(feed);
    const prefix = githubTagPrefix(component);
    const seen = new Map();
    for (const release of releases) {
        const tag = typeof release.tag_name === 'string' ? release.tag_name : '';
        if (!tag.startsWith(prefix)) {
            continue;
        }
        const version = tag.slice(prefix.length);
        try {
            validateVersion(version);
        } catch {
            continue;
        }
        if (release.draft === true) {
            continue;
        }
        if (seen.has(version)) {
            throw new Error(`The GitHub feed lists ${tag} twice.`);
        }
        seen.set(version, { version, prerelease: release.prerelease === true || !isStableVersion(version) });
    }
    return [...seen.values()];
}

/**
 * Returns the GitHub tag prefix for a component. The agent service uses service-<version> and the
 * IDE keeps ide-<version>.
 */
function githubTagPrefix(component) {
    return component === 'ide' ? 'ide-' : 'service-';
}

function githubHeaders(feed, extra = {}) {
    const headers = {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'arkcode-updater',
        'X-GitHub-Api-Version': '2022-11-28',
        ...extra
    };
    if (feed.token) {
        headers.Authorization = `Bearer ${feed.token}`;
    }
    return headers;
}

async function githubJson(feed, path) {
    const url = `https://${GITHUB_API_HOST}/repos/${feed.repository}${path}`;
    const response = await requestBuffer(url, { headers: githubHeaders(feed), timeout: 30000 });
    if (response.statusCode === 404) {
        return null;
    }
    if (response.statusCode !== 200) {
        const detail = response.body.toString('utf8').trim().slice(0, 300);
        throw new Error(`GitHub API ${url} returned HTTP ${response.statusCode}${detail ? `: ${detail}` : ''}.`);
    }
    try {
        return JSON.parse(response.body.toString('utf8'));
    } catch (error) {
        throw new Error(`Invalid JSON from GitHub API ${url}: ${error.message}`);
    }
}

async function listGithubReleases(feed) {
    const releases = [];
    for (let page = 1; page <= 5; page += 1) {
        const batch = await githubJson(feed, `/releases?per_page=100&page=${page}`);
        if (!Array.isArray(batch)) {
            throw new Error(`GitHub did not return a release list for ${feed.repository}.`);
        }
        releases.push(...batch);
        if (batch.length < 100) {
            break;
        }
    }
    return releases;
}

function archiveNameCandidates(component, version, platform, architecture) {
    if (component === 'agent-service') {
        return [
            `arkcode-service-${version}-${platform}-${architecture}.zip`,
            `arkcode-service-${version}-${platform}-${architecture}.tar.gz`
        ];
    }
    if (component === 'ide') {
        return [
            `arkcode-ide-${version}-${platform}-${architecture}.zip`,
            `arkcode-ide-${version}-${platform}-${architecture}.tar.gz`
        ];
    }
    throw new Error(`Unknown component: ${JSON.stringify(component)}. Expected agent-service or ide.`);
}

/** Parses SHA256SUMS text into a Map of file name to lowercase hex digest. */
export function parseSha256Sums(text, source = 'SHA256SUMS') {
    if (typeof text !== 'string') {
        throw new Error(`${source} must be text.`);
    }
    const entries = new Map();
    const lines = text.split(/\r?\n/);
    for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) {
            continue;
        }
        const match = /^([^\s]+)\s+\*?(.+)$/.exec(trimmed);
        if (!match || !SHA256_PATTERN.test(match[1])) {
            throw new Error(`Malformed ${source} line: ${JSON.stringify(trimmed.slice(0, 160))}.`);
        }
        const hash = match[1].toLowerCase();
        const file = match[2].trim();
        if (!file || file === '.' || file === '..' || file.includes('/') || file.includes('\\') || basename(file) !== file) {
            throw new Error(`Rejected ${source} file name ${JSON.stringify(file)}: archives must be plain file names.`);
        }
        if (entries.has(file)) {
            throw new Error(`${source} lists ${file} twice.`);
        }
        entries.set(file, hash);
    }
    if (entries.size === 0) {
        throw new Error(`${source} lists no files.`);
    }
    return entries;
}

function pickArchiveName(sums, component, version, platform, architecture, exists) {
    const preferred = archiveNameCandidates(component, version, platform, architecture);
    for (const name of preferred) {
        if (sums.has(name) && exists(name)) {
            return name;
        }
    }
    const archives = [...sums.keys()].filter(name => /\.(zip|tar\.gz)$/i.test(name) && exists(name));
    if (archives.length === 1) {
        return archives[0];
    }
    if (archives.length === 0) {
        throw new Error(`No release archive listed in SHA256SUMS exists for ${component} ${version} (${platform}-${architecture}).`);
    }
    throw new Error(`SHA256SUMS for ${component} ${version} lists several archives for ${platform}-${architecture}: ${archives.join(', ')}.`);
}

async function readFeedManifest(directory, archivePath, inspectionRoot) {
    for (const candidate of [join(directory, 'RELEASE.json'), join(directory, 'payload', 'RELEASE.json')]) {
        if (existsSync(candidate)) {
            const value = await readJson(candidate);
            return validateManifest(value);
        }
    }
    if (!archivePath) {
        throw new Error(`The feed entry ${directory} has neither RELEASE.json nor an archive.`);
    }
    const root = inspectionRoot ?? join(tmpdir(), `arkcode-feed-inspect-${process.pid}-${randomBytes(4).toString('hex')}`);
    const created = inspectionRoot === undefined;
    await mkdir(root, { recursive: true });
    try {
        return await readManifestFromArchive(archivePath, root);
    } finally {
        if (created) {
            await rm(root, { recursive: true, force: true }).catch(() => {});
        }
    }
}

async function readLocalReleaseCandidate(feed, component, version, triple, options) {
    const root = resolve(feed.location);
    const versionDirectory = resolve(root, component, version);
    if (!isPathInside(root, versionDirectory)) {
        throw new Error(`The feed path for ${component} ${version} escapes the feed directory.`);
    }
    const sumsPath = join(versionDirectory, 'SHA256SUMS');
    let sumsText;
    try {
        sumsText = await readFile(sumsPath, 'utf8');
    } catch (error) {
        throw new Error(`Cannot read ${sumsPath}: ${error.message}`);
    }
    const sums = parseSha256Sums(sumsText, sumsPath);
    const archiveName = pickArchiveName(sums, component, version, triple.platform, triple.architecture, name => existsSync(join(versionDirectory, name)));
    const archivePath = join(versionDirectory, archiveName);
    const archiveInfo = await lstat(archivePath);
    if (!archiveInfo.isFile() || archiveInfo.isSymbolicLink()) {
        throw new Error(`The local feed archive ${archivePath} must be a regular file.`);
    }
    const hash = sums.get(archiveName);
    const size = archiveInfo.size;
    const manifest = await readFeedManifest(versionDirectory, archivePath, options?.inspectionRoot);
    return {
        component,
        version,
        manifest,
        archiveName,
        archivePath,
        sha256: hash,
        size,
        assetUrl: null,
        downloadUrl: null,
        downloadHeaders: null,
        source: 'local'
    };
}

async function readHttpReleaseCandidate(feed, component, version, triple, options) {
    const directory = `${feed.location}/${component}/${version}`;
    const sumsUrl = `${directory}/SHA256SUMS`;
    const response = await requestBuffer(sumsUrl, { allowHttp: true, timeout: 30000 });
    if (response.statusCode !== 200) {
        throw new Error(`Cannot read ${sumsUrl}: HTTP ${response.statusCode}.`);
    }
    const sums = parseSha256Sums(response.body.toString('utf8'), sumsUrl);
    const archiveName = pickArchiveName(sums, component, version, triple.platform, triple.architecture, name => sums.has(name));
    const downloadUrl = `${directory}/${archiveName}`;
    const hash = sums.get(archiveName);
    let manifest;
    const manifestUrl = `${directory}/RELEASE.json`;
    const manifestResponse = await requestBuffer(manifestUrl, { allowHttp: true, timeout: 30000 });
    if (manifestResponse.statusCode === 200) {
        try {
            manifest = validateManifest(JSON.parse(manifestResponse.body.toString('utf8')));
        } catch (error) {
            throw new Error(`Invalid ${manifestUrl}: ${error.message}`);
        }
    } else {
        const archivePath = join(options.tmpDir ?? tmpdir(), `${randomBytes(6).toString('hex')}-${archiveName}`);
        await downloadToFile(downloadUrl, archivePath, { expectedSha256: hash, allowHttp: true, timeout: 120000 });
        manifest = await readManifestFromArchive(archivePath, options.inspectionRoot ?? join(dirname(archivePath), 'inspect'));
        return { component, version, manifest, archiveName, archivePath, sha256: hash, size: null, assetUrl: downloadUrl, downloadUrl, downloadHeaders: null, source: 'http' };
    }
    return { component, version, manifest, archiveName, archivePath: null, sha256: hash, size: null, assetUrl: downloadUrl, downloadUrl, downloadHeaders: null, source: 'http' };
}

function assetDownloadRequest(feed, asset) {
    if (feed.token && typeof asset.url === 'string') {
        return {
            url: asset.url,
            headers: githubHeaders(feed, { Accept: 'application/octet-stream' })
        };
    }
    return { url: asset.browser_download_url, headers: null };
}

async function readGithubReleaseCandidate(feed, component, version, triple, options) {
    const tag = `${githubTagPrefix(component)}${version}`;
    const release = await githubJson(feed, `/releases/tags/${encodeURIComponent(tag)}`);
    if (!release) {
        throw new Error(`The GitHub release tag ${tag} was not found in ${feed.repository}.`);
    }
    const assets = Array.isArray(release.assets) ? release.assets : [];
    const sumsAsset = assets.find(asset => asset.name === 'SHA256SUMS' && typeof asset.browser_download_url === 'string');
    if (!sumsAsset) {
        throw new Error(`GitHub release ${tag} has no SHA256SUMS asset.`);
    }
    const sumsRequest = assetDownloadRequest(feed, sumsAsset);
    const sumsResponse = await requestBuffer(sumsRequest.url, { headers: sumsRequest.headers ?? {}, timeout: 30000 });
    if (sumsResponse.statusCode !== 200) {
        throw new Error(`Cannot read SHA256SUMS for ${tag}: HTTP ${sumsResponse.statusCode}.`);
    }
    const sums = parseSha256Sums(sumsResponse.body.toString('utf8'), `${tag}/SHA256SUMS`);
    const preferred = archiveNameCandidates(component, version, triple.platform, triple.architecture);
    let archiveAsset = preferred.map(name => assets.find(asset => asset.name === name)).find(Boolean);
    if (!archiveAsset) {
        const archives = assets.filter(asset => /\.(zip|tar\.gz)$/i.test(asset.name) && sums.has(asset.name) && typeof asset.browser_download_url === 'string');
        if (archives.length === 1) {
            archiveAsset = archives[0];
        }
    }
    if (!archiveAsset) {
        throw new Error(`GitHub release ${tag} has no archive for ${triple.name}.`);
    }
    const hash = sums.get(archiveAsset.name);
    if (typeof hash !== 'string' || !SHA256_PATTERN.test(hash)) {
        throw new Error(`SHA256SUMS for ${tag} does not list a valid hash for ${archiveAsset.name}.`);
    }
    const request = assetDownloadRequest(feed, archiveAsset);
    if (!request.url) {
        throw new Error(`GitHub release ${tag} asset ${archiveAsset.name} has no download URL.`);
    }
    const manifestAsset = assets.find(asset => asset.name === 'RELEASE.json' && typeof asset.browser_download_url === 'string');
    let manifest;
    let archivePath = null;
    if (manifestAsset) {
        const manifestRequest = assetDownloadRequest(feed, manifestAsset);
        const manifestResponse = await requestBuffer(manifestRequest.url, { headers: manifestRequest.headers ?? {}, timeout: 30000 });
        if (manifestResponse.statusCode !== 200) {
            throw new Error(`Cannot read RELEASE.json for ${tag}: HTTP ${manifestResponse.statusCode}.`);
        }
        try {
            manifest = validateManifest(JSON.parse(manifestResponse.body.toString('utf8')));
        } catch (error) {
            throw new Error(`Invalid RELEASE.json for ${tag}: ${error.message}`);
        }
    } else {
        const directory = options.tmpDir ?? tmpdir();
        await mkdir(directory, { recursive: true });
        archivePath = join(directory, `${randomBytes(6).toString('hex')}-${archiveAsset.name}`);
        await downloadToFile(request.url, archivePath, {
            headers: request.headers,
            expectedSha256: hash,
            expectedSize: Number.isInteger(archiveAsset.size) ? archiveAsset.size : undefined,
            timeout: 120000
        });
        manifest = await readManifestFromArchive(archivePath, options.inspectionRoot ?? join(directory, 'inspect'));
    }
    return {
        component,
        version,
        manifest,
        archiveName: archiveAsset.name,
        archivePath,
        sha256: hash,
        size: Number.isInteger(archiveAsset.size) ? archiveAsset.size : null,
        assetUrl: request.url,
        downloadUrl: request.url,
        downloadHeaders: request.headers,
        source: 'github'
    };
}

async function loadReleaseCandidate(feed, component, version, options = {}) {
    const triple = platformTriple(options.platform, options.architecture);
    if (feed.source === 'local') {
        return readLocalReleaseCandidate(feed, component, version, triple, options);
    }
    if (feed.source === 'http') {
        return readHttpReleaseCandidate(feed, component, version, triple, options);
    }
    return readGithubReleaseCandidate(feed, component, version, triple, options);
}

function validateCandidateManifest(candidate, expectation, options) {
    const manifest = validateManifest(candidate.manifest, expectation);
    if (options.allowPlatformMismatch !== true) {
        const triple = platformTriple(options.platform, options.architecture);
        if (manifest.platform !== triple.platform || manifest.architecture !== triple.architecture) {
            throw new Error(`RELEASE.json for ${candidate.component} ${candidate.version} targets ${manifest.platform}-${manifest.architecture}, and this host is ${triple.name}.`);
        }
    }
    return manifest;
}

/**
 * Selects a feed release. Entries strictly newer than currentVersion are considered; stable
 * versions are required unless allowPrerelease is true. The compatibility callback receives the
 * release manifest and returns a rejection message or null.
 * An explicit version must exist in the feed and pass the same checks. An empty component
 * list in the feed is treated as no newer candidate.
 */
export async function selectReleaseCandidate(options) {
    const {
        feed,
        component,
        currentVersion,
        explicitVersion = null,
        allowPrerelease = false,
        compatibility = null,
        serviceApi = null
    } = options;
    if (!COMPONENTS.includes(component)) {
        throw new Error(`Unknown component: ${JSON.stringify(component)}.`);
    }
    validateVersion(currentVersion);
    const versions = await listReleaseVersions(feed, component);
    const ordered = versions.slice().sort((left, right) => compareVersions(right.version, left.version));
    if (explicitVersion !== null && explicitVersion !== undefined) {
        validateVersion(explicitVersion);
        if (!ordered.some(entry => entry.version === explicitVersion)) {
            throw new Error(`Release ${component} ${explicitVersion} was not found in the feed.`);
        }
        if (compareVersions(explicitVersion, currentVersion) <= 0) {
            throw new Error(`Release ${component} ${explicitVersion} is not newer than the installed ${currentVersion}.`);
        }
        if (!allowPrerelease && !isStableVersion(explicitVersion)) {
            throw new Error(`Release ${component} ${explicitVersion} is a prerelease. Pass --allow-prerelease to use it.`);
        }
        const candidate = await loadReleaseCandidate(feed, component, explicitVersion, options);
        validateCandidateManifest(candidate, { component, version: explicitVersion, platform: options.platform, architecture: options.architecture }, options);
        const rejection = compatibility ? await compatibility(candidate.manifest) : null;
        if (rejection) {
            throw new Error(rejection);
        }
        return candidate;
    }
    let lastRejection = null;
    for (const entry of ordered) {
        if (compareVersions(entry.version, currentVersion) <= 0) {
            continue;
        }
        if (!allowPrerelease && !isStableVersion(entry.version)) {
            continue;
        }
        let candidate;
        try {
            candidate = await loadReleaseCandidate(feed, component, entry.version, options);
            validateCandidateManifest(candidate, { component, version: entry.version, platform: options.platform, architecture: options.architecture }, options);
        } catch (error) {
            if (options.skipInvalidCandidates === true) {
                lastRejection = error.message;
                continue;
            }
            throw error;
        }
        const rejection = compatibility ? await compatibility(candidate.manifest) : null;
        if (rejection) {
            lastRejection = rejection;
            continue;
        }
        return candidate;
    }
    const channel = allowPrerelease ? '' : 'stable ';
    const apiText = serviceApi !== null && serviceApi !== undefined ? ` is compatible with serviceApi ${serviceApi}` : '';
    const detail = lastRejection ? ` ${lastRejection}` : '';
    throw new Error(`No ${channel}${component} release newer than ${currentVersion}${apiText}.${detail}`);
}

// ---------------------------------------------------------------------------------------------
// HTTP and archive helpers
// ---------------------------------------------------------------------------------------------

function requestOnce(url, { method = 'GET', headers = {}, timeout = 30000 } = {}) {
    return new Promise((resolvePromise, rejectPromise) => {
        let parsed;
        try {
            parsed = new URL(url);
        } catch (error) {
            rejectPromise(new Error(`Invalid URL ${JSON.stringify(url)}: ${error.message}`));
            return;
        }
        const client = parsed.protocol === 'https:' ? https : parsed.protocol === 'http:' ? http : null;
        if (!client) {
            rejectPromise(new Error(`Unsupported URL protocol ${parsed.protocol} in ${url}.`));
            return;
        }
        const request = client.request(parsed, { method, headers, timeout }, (response) => {
            const chunks = [];
            let total = 0;
            response.on('data', (chunk) => {
                total += chunk.length;
                if (total > 32 * 1024 * 1024) {
                    request.destroy(new Error(`Response body from ${url} is larger than 32 MiB.`));
                    return;
                }
                chunks.push(chunk);
            });
            response.on('end', () => resolvePromise({ statusCode: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks) }));
            response.on('error', rejectPromise);
        });
        request.on('timeout', () => request.destroy(new Error(`Request timed out after ${timeout} ms: ${url}`)));
        request.on('error', rejectPromise);
        request.end();
    });
}

async function requestBuffer(url, { headers = {}, timeout = 30000, redirects = 5, allowHttp = false } = {}) {
    let currentUrl = url;
    let currentHeaders = { ...headers };
    for (let attempt = 0; attempt <= redirects; attempt += 1) {
        const parsed = new URL(currentUrl);
        if (parsed.protocol !== 'https:' && !(allowHttp && parsed.protocol === 'http:')) {
            throw new Error(`Refusing a non-HTTPS request to ${currentUrl}.`);
        }
        const response = await requestOnce(currentUrl, { headers: currentHeaders, timeout });
        if ([301, 302, 303, 307, 308].includes(response.statusCode)) {
            const location = response.headers.location;
            if (typeof location !== 'string' || location.length === 0) {
                throw new Error(`HTTP ${response.statusCode} from ${currentUrl} has no Location header.`);
            }
            const nextUrl = new URL(location, currentUrl);
            if (nextUrl.protocol !== 'https:' && !(allowHttp && nextUrl.protocol === 'http:')) {
                throw new Error(`Refusing a redirect to ${nextUrl.toString()}: only HTTPS is allowed.`);
            }
            if (nextUrl.origin !== parsed.origin) {
                const filtered = { ...currentHeaders };
                for (const key of Object.keys(filtered)) {
                    if (key.toLowerCase() === 'authorization') {
                        delete filtered[key];
                    }
                }
                currentHeaders = filtered;
            }
            currentUrl = nextUrl.toString();
            continue;
        }
        return { ...response, url: currentUrl };
    }
    throw new Error(`Too many redirects while requesting ${url}.`);
}

/**
 * Total bytes of one download. The response content-length wins, the expected size covers an
 * HTTP/1.0 body without the header, and 0 means unknown.
 */
function downloadTotalBytes(response, expectedSize) {
    const declared = Number(response.headers['content-length']);
    if (Number.isFinite(declared) && declared > 0) {
        return Math.trunc(declared);
    }
    if (Number.isInteger(expectedSize) && expectedSize > 0) {
        return expectedSize;
    }
    return 0;
}

/**
 * Counts downloaded bytes and forwards them to onProgress at most every 500 ms and once when the
 * body ends, so a job record sees a readable rate without a write per chunk.
 */
function progressCounter(onProgress, totalBytes) {
    let receivedBytes = 0;
    let lastReportedAt = 0;
    const report = () => {
        if (typeof onProgress !== 'function') {
            return;
        }
        try {
            onProgress(receivedBytes, totalBytes);
        } catch {
            // A progress reporter never fails the download that it observes.
        }
    };
    return new Transform({
        transform(chunk, encoding, callback) {
            receivedBytes += chunk.length;
            const now = Date.now();
            if (now - lastReportedAt >= 500) {
                lastReportedAt = now;
                report();
            }
            callback(null, chunk);
        },
        flush(callback) {
            report();
            callback();
        }
    });
}

/**
 * Downloads a file with redirects, optional byte-size and SHA-256 checks, and an atomic rename.
 * onProgress receives (receivedBytes, totalBytes) while the body arrives.
 */
export async function downloadToFile(url, destination, options = {}) {
    const { headers = {}, expectedSha256 = null, expectedSize = null, redirects = 5, timeout = 120000, allowHttp = false, onProgress = null } = options;
    await mkdir(dirname(destination), { recursive: true });
    const temporary = `${destination}.${process.pid}.${randomBytes(6).toString('hex')}.part`;
    let currentUrl = url;
    let currentHeaders = { ...headers };
    try {
        for (let attempt = 0; attempt <= redirects; attempt += 1) {
            const parsed = new URL(currentUrl);
            if (parsed.protocol !== 'https:' && !(allowHttp && parsed.protocol === 'http:')) {
                throw new Error(`Refusing a non-HTTPS download from ${currentUrl}.`);
            }
            const response = await new Promise((resolvePromise, rejectPromise) => {
                const client = parsed.protocol === 'https:' ? https : http;
                const request = client.request(parsed, { method: 'GET', headers: currentHeaders, timeout }, resolvePromise);
                request.on('timeout', () => request.destroy(new Error(`Download timed out after ${timeout} ms: ${currentUrl}`)));
                request.on('error', rejectPromise);
                request.end();
            });
            if ([301, 302, 303, 307, 308].includes(response.statusCode)) {
                const location = response.headers.location;
                response.resume();
                if (typeof location !== 'string' || location.length === 0) {
                    throw new Error(`HTTP ${response.statusCode} from ${currentUrl} has no Location header.`);
                }
                const nextUrl = new URL(location, currentUrl);
                if (nextUrl.protocol !== 'https:' && !(allowHttp && nextUrl.protocol === 'http:')) {
                    throw new Error(`Refusing a redirect to ${nextUrl.toString()}: only HTTPS is allowed.`);
                }
                if (nextUrl.origin !== parsed.origin) {
                    const filtered = { ...currentHeaders };
                    for (const key of Object.keys(filtered)) {
                        if (key.toLowerCase() === 'authorization') {
                            delete filtered[key];
                        }
                    }
                    currentHeaders = filtered;
                }
                currentUrl = nextUrl.toString();
                continue;
            }
            if (response.statusCode !== 200) {
                const chunks = [];
                for await (const chunk of response) {
                    chunks.push(chunk);
                    if (chunks.reduce((total, entry) => total + entry.length, 0) > 64 * 1024) {
                        break;
                    }
                }
                const detail = Buffer.concat(chunks).toString('utf8').trim().slice(0, 300);
                throw new Error(`Download ${url} returned HTTP ${response.statusCode}${detail ? `: ${detail}` : ''}.`);
            }
            await pipeline(response, progressCounter(onProgress, downloadTotalBytes(response, expectedSize)), createWriteStream(temporary, { mode: 0o600 }));
            const size = (await stat(temporary)).size;
            if (expectedSize !== null && expectedSize !== undefined && size !== expectedSize) {
                throw new Error(`Downloaded ${size} bytes from ${url}, and ${expectedSize} bytes were expected.`);
            }
            if (expectedSha256) {
                const hash = await sha256File(temporary);
                if (hash !== expectedSha256.toLowerCase()) {
                    throw new Error(`SHA-256 mismatch for ${url}: got ${hash}, and ${expectedSha256.toLowerCase()} was expected.`);
                }
            }
            await rename(temporary, destination);
            return { path: destination, size };
        }
        throw new Error(`Too many redirects while downloading ${url}.`);
    } catch (error) {
        await rm(temporary, { force: true }).catch(() => {});
        throw error;
    }
}

/**
 * Copies or downloads a selected candidate archive into the job temporary directory and verifies it.
 * onProgress forwards the download progress of a remote feed and stays silent for a local copy.
 */
export async function materializeReleaseArchive(candidate, tmpDir, onProgress = null) {
    await mkdir(tmpDir, { recursive: true });
    const name = candidate.archiveName ?? (candidate.archivePath ? basename(candidate.archivePath) : 'release-archive');
    if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
        throw new Error(`Invalid archive name: ${JSON.stringify(name)}.`);
    }
    const target = join(tmpDir, name);
    if (candidate.archivePath) {
        const source = resolve(candidate.archivePath);
        if (resolve(dirname(source)) === resolve(tmpDir)) {
            const size = (await stat(source)).size;
            const hash = await sha256File(source);
            if (candidate.sha256 && hash !== candidate.sha256.toLowerCase()) {
                throw new Error(`SHA-256 mismatch for ${source}: got ${hash}, and ${candidate.sha256} was expected.`);
            }
            if (candidate.size !== null && candidate.size !== undefined && size !== candidate.size) {
                throw new Error(`${source} is ${size} bytes, and ${candidate.size} bytes were expected.`);
            }
            return source;
        }
        await copyFile(source, target);
    } else if (candidate.downloadUrl) {
        await downloadToFile(candidate.downloadUrl, target, {
            headers: candidate.downloadHeaders ?? {},
            expectedSha256: candidate.sha256,
            expectedSize: candidate.size,
            allowHttp: candidate.source === 'http',
            onProgress
        });
        return target;
    } else {
        throw new Error(`The feed candidate ${candidate.component} ${candidate.version} has no archive.`);
    }
    const hash = await sha256File(target);
    if (hash !== candidate.sha256.toLowerCase()) {
        throw new Error(`SHA-256 mismatch for ${target}: got ${hash}, and ${candidate.sha256} was expected.`);
    }
    const size = (await stat(target)).size;
    if (candidate.size !== null && candidate.size !== undefined && size !== candidate.size) {
        throw new Error(`${target} is ${size} bytes, and ${candidate.size} bytes were expected.`);
    }
    return target;
}

function runCommand(command, argumentsList, options = {}) {
    const result = spawnSync(command, argumentsList, {
        encoding: 'utf8',
        maxBuffer: options.maxBuffer ?? 64 * 1024 * 1024,
        timeout: options.timeout ?? 300000,
        windowsHide: true,
        cwd: options.cwd,
        env: options.env ?? process.env
    });
    if (result.error) {
        throw new Error(`Cannot run ${command}: ${result.error.message}`);
    }
    if (result.status !== 0) {
        const detail = `${result.stderr ?? ''}${result.stdout ?? ''}`.trim().slice(0, 1200);
        throw new Error(`${command} exited with ${result.status}${detail ? `: ${detail}` : ''}`);
    }
    return result;
}

function powershellScript(script) {
    return ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];
}

function powershellLiteral(value) {
    return `'${String(value).replaceAll("'", "''")}'`;
}

async function assertNoEscapingSymlinks(root) {
    const base = resolve(root);
    async function walk(directory) {
        const entries = await readdir(directory, { withFileTypes: true });
        for (const entry of entries) {
            const path = join(directory, entry.name);
            if (entry.isSymbolicLink()) {
                const target = await readlink(path);
                const resolvedTarget = resolve(dirname(path), target);
                if (!isPathInside(base, resolvedTarget) && resolve(resolvedTarget) !== base) {
                    throw new Error(`The archive contains a symbolic link that escapes the payload: ${path} -> ${target}.`);
                }
                continue;
            }
            if (entry.isDirectory()) {
                await walk(path);
            }
        }
    }
    await walk(base);
}

function windowsSystemTar() {
    if (process.platform !== 'win32') return null;
    const candidate = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    return existsSync(candidate) ? candidate : null;
}

/** Uses the Windows system tar for .tar.gz paths; the Git tar treats D: as a remote host. */
function tarExecutable() {
    return windowsSystemTar() ?? 'tar';
}

/**
 * bsdtar on macOS reads AppleDouble sidecar entries and restores extended attributes for every
 * member by default. Skipping that metadata keeps payload files intact and halves extraction time.
 */
function tarMacMetadataArguments() {
    return process.platform === 'darwin' ? ['--no-mac-metadata'] : [];
}

/** Zip extraction of large IDE archives can take several minutes on Windows and POSIX. */
const ARCHIVE_EXTRACT_TIMEOUT_MS = 30 * 60 * 1000;

/** Extracts a .zip or .tar.gz archive into destination and rejects escaping symlinks. */
export async function extractArchive(archivePath, destination) {
    await mkdir(destination, { recursive: true });
    const lower = archivePath.toLowerCase();
    if (lower.endsWith('.zip')) {
        if (process.platform !== 'win32') {
            runCommand('unzip', ['-q', archivePath, '-d', destination], { timeout: ARCHIVE_EXTRACT_TIMEOUT_MS });
        } else {
            const systemTar = windowsSystemTar();
            let extracted = false;
            if (systemTar) {
                try {
                    runCommand(systemTar, ['-xf', archivePath, '-C', destination], { timeout: ARCHIVE_EXTRACT_TIMEOUT_MS });
                    extracted = true;
                } catch {
                    extracted = false;
                }
            }
            if (!extracted) {
                await rm(destination, { recursive: true, force: true });
                await mkdir(destination, { recursive: true });
                const script = `$ErrorActionPreference = 'Stop'; Expand-Archive -LiteralPath ${powershellLiteral(archivePath)} -DestinationPath ${powershellLiteral(destination)} -Force`;
                runCommand('powershell.exe', powershellScript(script), { timeout: ARCHIVE_EXTRACT_TIMEOUT_MS });
            }
        }
    } else if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) {
        runCommand(tarExecutable(), [...tarMacMetadataArguments(), '-xzf', archivePath, '-C', destination], { timeout: ARCHIVE_EXTRACT_TIMEOUT_MS });
    } else {
        throw new Error(`Unsupported archive type: ${archivePath}. Expected .zip, .tar.gz or .tgz.`);
    }
    await assertNoEscapingSymlinks(destination);
    return destination;
}

/** Reads and validates RELEASE.json inside an archive without extracting the whole payload. */
export async function readManifestFromArchive(archivePath, destination) {
    await mkdir(destination, { recursive: true });
    const lower = archivePath.toLowerCase();
    if (lower.endsWith('.zip')) {
        if (process.platform !== 'win32') {
            runCommand('unzip', ['-q', '-o', archivePath, 'RELEASE.json', '-d', destination]);
        } else {
            const script = [
                "$ErrorActionPreference = 'Stop'",
                'Add-Type -AssemblyName System.IO.Compression.FileSystem',
                `$archive = [System.IO.Compression.ZipFile]::OpenRead(${powershellLiteral(archivePath)})`,
                'try {',
                "  $entry = $archive.GetEntry('RELEASE.json'); if (-not $entry) { $entry = $archive.GetEntry('./RELEASE.json') }",
                "  if (-not $entry) { throw 'RELEASE.json is missing from the archive root' }",
                `  [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, ${powershellLiteral(join(destination, 'RELEASE.json'))}, $true)`,
                '} finally {',
                '  $archive.Dispose()',
                '}'
            ].join('; ');
            runCommand('powershell.exe', powershellScript(script), { timeout: 120000 });
        }
    } else if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) {
        let extracted = false;
        try {
            runCommand(tarExecutable(), [...tarMacMetadataArguments(), '-xzf', archivePath, '-C', destination, 'RELEASE.json']);
            extracted = true;
        } catch {
            extracted = false;
        }
        if (!extracted) {
            try {
                runCommand(tarExecutable(), [...tarMacMetadataArguments(), '-xzf', archivePath, '-C', destination, './RELEASE.json']);
                extracted = true;
            } catch {
                extracted = false;
            }
        }
        if (!extracted) {
            throw new Error(`RELEASE.json is missing from the archive root of ${archivePath}.`);
        }
    } else {
        throw new Error(`Unsupported archive type: ${archivePath}.`);
    }
    return await readManifest(destination);
}

async function copyDirectorySafe(source, destination) {
    const root = resolve(source);
    await mkdir(destination, { recursive: true });
    const entries = await readdir(root, { withFileTypes: true });
    for (const entry of entries) {
        const from = join(root, entry.name);
        const to = join(destination, entry.name);
        const info = await lstat(from);
        if (info.isSymbolicLink()) {
            const target = await readlink(from);
            const resolvedTarget = resolve(dirname(from), target);
            if (!isPathInside(root, resolvedTarget) && resolve(resolvedTarget) !== root) {
                throw new Error(`The feed payload contains a symbolic link that escapes the payload: ${from} -> ${target}.`);
            }
            const targetInfo = lstatSync(resolvedTarget);
            const directoryTarget = targetInfo.isDirectory();
            const linkTarget = isAbsolute(target) ? relative(dirname(from), resolvedTarget) || '.' : target;
            const type = process.platform === 'win32'
                ? (directoryTarget ? (isAbsolute(linkTarget) ? 'junction' : 'dir') : 'file')
                : (directoryTarget ? 'dir' : 'file');
            await symlink(linkTarget, to, type);
            continue;
        }
        if (info.isDirectory()) {
            await copyDirectorySafe(from, to);
            continue;
        }
        if (info.isFile()) {
            await copyFile(from, to);
            continue;
        }
        throw new Error(`Cannot copy the feed payload entry ${from}: only files, directories and symlinks are supported.`);
    }
}

const SERVICE_REQUIRED_FILES = Object.freeze([
    'dist/index.js',
    'package.json',
    'node_modules/@earendil-works/pi-coding-agent/package.json',
    'node_modules/node-pty',
    'dist/agents-web/index.html',
    'dist/agents-web/arkcode.svg',
    'dist/agents-web/assets'
]);
const IDE_REQUIRED_FILES = Object.freeze([
    'package.json',
    'RELEASE.json',
    'lib/backend/electron-main.js',
    'lib/backend/start.js',
    'plugins',
    'node_modules/electron/package.json'
]);

function ideElectronRelativePath(platform = process.platform) {
    if (platform === 'darwin') {
        return join('node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron');
    }
    if (platform === 'win32') {
        return join('node_modules', 'electron', 'dist', 'electron.exe');
    }
    if (platform === 'linux') {
        return join('node_modules', 'electron', 'dist', 'electron');
    }
    throw new Error(`Unsupported platform: ${JSON.stringify(platform)}. Expected win32, linux or darwin.`);
}

// Check the dependency tree before looking up required files through any of its directories.
async function checkServiceDirectories(directory) {
    const release = resolve(directory);
    const modules = join(release, 'node_modules');
    for (const path of [release, modules]) {
        const info = await pruneLstat(path);
        if (!info?.isDirectory()) {
            throw new Error(`The agent-service release requires a real directory at ${path}.`);
        }
    }
    const pending = [modules];
    while (pending.length > 0) {
        const parent = pending.pop();
        for (const entry of await readdir(parent, { withFileTypes: true })) {
            // Windows directory junctions also report as symbolic links.
            if (entry.isSymbolicLink()) {
                throw new Error(`The agent-service release contains a symbolic link in node_modules: ${join(parent, entry.name)}.`);
            }
            if (entry.isDirectory()) {
                pending.push(join(parent, entry.name));
            }
        }
    }
}

/** Checks the files a release needs at runtime. */
export async function checkRequiredFiles(component, directory) {
    const required = component === 'agent-service'
        ? SERVICE_REQUIRED_FILES
        : component === 'ide'
            ? [...IDE_REQUIRED_FILES, ideElectronRelativePath()]
            : null;
    if (!required) {
        throw new Error(`Unknown component: ${JSON.stringify(component)}.`);
    }
    if (component === 'agent-service') {
        await checkServiceDirectories(directory);
    }
    for (const file of required) {
        const path = join(directory, file);
        try {
            const info = await lstat(path);
            if (!info.isFile() && !info.isDirectory() && !info.isSymbolicLink()) {
                throw new Error(`not a file or directory`);
            }
        } catch (error) {
            throw new Error(`The ${component} release ${directory} is missing ${file}: ${error.message}`);
        }
    }
    if (component === 'agent-service') {
        const assets = join(directory, 'dist', 'agents-web', 'assets');
        const info = await lstat(assets);
        if (!info.isDirectory() && !info.isSymbolicLink()) {
            throw new Error(`The agent-service release ${directory} has no dist/agents-web/assets directory.`);
        }
    }
    if (component === 'ide') {
        const plugins = join(directory, 'plugins');
        const info = await lstat(plugins);
        if (!info.isDirectory() && !info.isSymbolicLink()) {
            throw new Error(`The ide release ${directory} has no plugins directory.`);
        }
        let entries;
        try {
            entries = await readdir(plugins);
        } catch (error) {
            throw new Error(`The ide release ${directory} plugins directory cannot be read: ${error.message}`);
        }
        if (entries.length === 0) {
            throw new Error(`The ide release ${directory} has an empty plugins directory.`);
        }
    }
    return true;
}

function manifestIdentity(manifest) {
    return JSON.stringify({
        schemaVersion: manifest.schemaVersion,
        component: manifest.component,
        version: manifest.version,
        platform: manifest.platform,
        architecture: manifest.architecture,
        provides: manifest.provides ?? {},
        requires: manifest.requires ?? {}
    });
}

function nativeModulesCheck(directory, log) {
    const result = spawnSync(process.execPath, ['-e', "require('node-pty')"], {
        cwd: directory,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        timeout: 30000,
        windowsHide: true,
        env: { ...process.env, NODE_PATH: join(directory, 'node_modules') }
    });
    if (result.error || result.status !== 0) {
        const detail = `${result.stderr ?? ''}${result.stdout ?? ''}`.trim().slice(0, 1200);
        throw new Error(`The host Node cannot load node-pty from ${directory}${detail ? `: ${detail}` : ''}.`);
    }
    if (log) {
        void log('Host Node loaded node-pty from the staged release.');
    }
}

/**
 * Stages an extracted payload and moves it to releases/<component>/<version>.
 * Service payloads must include their own dependencies. Existing identical complete releases are reused.
 */
export async function stageReleasePayload(options) {
    const { prefix, component, version, manifest, archivePath = null, payloadPath = null, tmpDir, log = null } = options;
    if (!COMPONENTS.includes(component)) {
        throw new Error(`Unknown component: ${JSON.stringify(component)}.`);
    }
    validateVersion(version);
    const payload = join(tmpDir, 'payload');
    await rm(payload, { recursive: true, force: true });
    await mkdir(payload, { recursive: true });
    if (payloadPath) {
        await copyDirectorySafe(payloadPath, payload);
    } else if (archivePath) {
        await extractArchive(archivePath, payload);
    } else {
        throw new Error(`No payload or archive was supplied for ${component} ${version}.`);
    }

    const staged = await readManifest(payload);
    const expectation = { component, version };
    const triple = platformTriple();
    expectation.platform = triple.platform;
    expectation.architecture = triple.architecture;
    validateManifest(staged, expectation);
    validateManifest(manifest, expectation);
    if (manifestIdentity(staged) !== manifestIdentity(manifest)) {
        throw new Error(`The staged RELEASE.json does not match the selected ${component} ${version} manifest.`);
    }

    await checkRequiredFiles(component, payload);
    if (component === 'agent-service') {
        nativeModulesCheck(payload, log);
    }

    const target = componentReleaseDir(prefix, component, version);
    if (existsSync(target)) {
        const existing = await readManifest(target);
        if (manifestIdentity(existing) !== manifestIdentity(manifest)) {
            throw new Error(`Refusing to reuse ${target}: its RELEASE.json does not match ${component} ${version}.`);
        }
        await checkRequiredFiles(component, target);
        await rm(payload, { recursive: true, force: true });
        if (log) {
            await log(`Reused the complete ${component} ${version} release at ${target}.`);
        }
        return { directory: target, reused: true };
    }
    await mkdir(dirname(target), { recursive: true });
    try {
        await rename(payload, target);
    } catch (error) {
        if (existsSync(target)) {
            const existing = await readManifest(target);
            if (manifestIdentity(existing) !== manifestIdentity(manifest)) {
                throw new Error(`Refusing to reuse ${target}: its RELEASE.json does not match ${component} ${version}.`);
            }
            await checkRequiredFiles(component, target);
            await rm(payload, { recursive: true, force: true }).catch(() => {});
            return { directory: target, reused: true };
        }
        throw new Error(`Cannot move the staged ${component} ${version} release into ${target}: ${error.message}`);
    }
    if (log) {
        await log(`Staged ${component} ${version} at ${target}.`);
    }
    return { directory: target, reused: false };
}

// ---------------------------------------------------------------------------------------------
// Pending transactions
// ---------------------------------------------------------------------------------------------

/** Validates and normalizes a pending registry entry. */
export function normalizePending(prefix, value) {
    const pending = {
        jobId: value.jobId,
        component: value.component,
        action: value.action,
        targetVersion: value.targetVersion,
        targetPath: resolve(value.targetPath),
        rollbackVersion: value.rollbackVersion,
        rollbackPath: resolve(value.rollbackPath),
        previousVersion: value.previousVersion ?? null,
        previousPath: value.previousPath ? resolve(value.previousPath) : null,
        startedAt: value.startedAt ?? new Date().toISOString(),
        pid: Number.isInteger(value.pid) ? value.pid : process.pid,
        log: value.log ?? jobLogPath(prefix, value.jobId)
    };
    const registry = emptyComponents(prefix, 2);
    registry.pending = pending;
    validateRegistry(registry, prefix);
    return pending;
}

/** Writes the pending transaction into components.json. */
export async function writePending(prefix, value) {
    const registry = await readComponents(prefix);
    const pending = normalizePending(prefix, value);
    registry.pending = pending;
    await writeComponents(prefix, registry);
    return pending;
}

/** Commits pending: current=target, previous=rollback, pending=null. */
export async function commitPending(prefix, { jobId = null } = {}) {
    const registry = await readComponents(prefix);
    const pending = registry.pending;
    if (!pending) {
        throw new Error(`No pending component transaction exists in ${registryPath(prefix)}.`);
    }
    if (jobId !== null && pending.jobId !== jobId) {
        throw new Error(`The pending component transaction belongs to job ${pending.jobId}, and ${jobId} was expected.`);
    }
    const entry = registry.components[pending.component];
    if (!entry) {
        throw new Error(`The registry has no entry for ${pending.component}.`);
    }
    const manifest = await readManifest(pending.targetPath);
    validateManifest(manifest, { component: pending.component, version: pending.targetVersion });
    entry.version = pending.targetVersion;
    if (pending.component === 'agent-service') {
        entry.serviceApi = manifest.provides.serviceApi;
    }
    entry.current = pending.targetPath;
    entry.previous = pending.rollbackPath;
    entry.installedAt = new Date().toISOString();
    entry.failed = null;
    registry.pending = null;
    await writeComponents(prefix, registry);
    for (const sourceDirectory of [pending.targetPath]) {
        if (!sourceDirectory) {
            continue;
        }
        try {
            await refreshPrefixBootstrap(prefix, sourceDirectory);
        } catch {
            // A bootstrap refresh must not turn a committed release into a failed switch.
        }
    }
    return registry;
}

/**
 * Clears pending without touching any component entry. A staged release keeps both entries as they
 * are, so a cancelled install leaves the running service and the registry unchanged.
 */
export async function clearPending(prefix) {
    const registry = await readComponents(prefix);
    if (!registry.pending) {
        return registry;
    }
    registry.pending = null;
    await writeComponents(prefix, registry);
    return registry;
}

/**
 * Abandons pending: current=rollback, previous=previousPath, pending=null, and the target version
 * is recorded in failed.
 */
export async function abandonPending(prefix, { jobId = null, error = 'The component update failed.' } = {}) {
    const registry = await readComponents(prefix);
    const pending = registry.pending;
    if (!pending) {
        throw new Error(`No pending component transaction exists in ${registryPath(prefix)}.`);
    }
    if (jobId !== null && pending.jobId !== jobId) {
        throw new Error(`The pending component transaction belongs to job ${pending.jobId}, and ${jobId} was expected.`);
    }
    const entry = registry.components[pending.component];
    if (!entry) {
        throw new Error(`The registry has no entry for ${pending.component}.`);
    }
    entry.version = pending.rollbackVersion;
    entry.current = pending.rollbackPath;
    entry.previous = pending.previousPath ?? null;
    if (pending.component === 'agent-service') {
        try {
            const manifest = await readManifest(pending.rollbackPath);
            entry.serviceApi = manifest.provides.serviceApi;
        } catch {
            // Keep the recorded serviceApi when the rollback release cannot be read.
        }
    }
    entry.failed = {
        version: pending.targetVersion,
        error: String(error),
        at: new Date().toISOString()
    };
    registry.pending = null;
    await writeComponents(prefix, registry);
    return registry;
}

/** Records a failed component version in the registry. */
export async function writeFailed(prefix, component, failure) {
    const registry = await readComponents(prefix);
    const entry = registry.components[component];
    if (!entry) {
        throw new Error(`The registry has no entry for ${component}.`);
    }
    entry.failed = {
        version: failure.version ?? null,
        error: String(failure.error ?? 'The component update failed.'),
        at: failure.at ?? new Date().toISOString()
    };
    await writeComponents(prefix, registry);
    return registry;
}

// ---------------------------------------------------------------------------------------------
// Installed prefix retention and pruning
// ---------------------------------------------------------------------------------------------

export const WINDOWS_IDE_LAUNCHER = 'arkcode-ide.exe';
const BOOTSTRAP_CLI_FILES = Object.freeze(['arkcode.mjs', 'platform.mjs', 'arkcode-ide.mjs']);
const PRUNE_JOB_LIMIT = 20;
const PRUNE_TEMP_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const IDE_LAUNCH_LOG_LIMIT_BYTES = 5 * 1024 * 1024;

async function pruneLstat(path) {
    try {
        return await lstat(path);
    } catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
            return null;
        }
        throw error;
    }
}

function isSemverName(name) {
    try {
        validateVersion(name);
        return true;
    } catch {
        return false;
    }
}

async function pruneEntryBytes(path, info) {
    if (!info || info.isSymbolicLink()) {
        return 0;
    }
    if (info.isFile()) {
        return info.size;
    }
    if (!info.isDirectory()) {
        return 0;
    }
    let total = 0;
    let entries;
    try {
        entries = await readdir(path, { withFileTypes: true });
    } catch {
        return 0;
    }
    for (const entry of entries) {
        const child = join(path, entry.name);
        let childInfo;
        try {
            childInfo = await lstat(child);
        } catch {
            continue;
        }
        if (childInfo.isSymbolicLink()) {
            continue;
        }
        if (childInfo.isDirectory()) {
            total += await pruneEntryBytes(child, childInfo);
        } else if (childInfo.isFile()) {
            total += childInfo.size;
        }
    }
    return total;
}

async function pruneLog(options, message) {
    if (typeof options?.log !== 'function') {
        return;
    }
    try {
        await options.log(message);
    } catch {
        // Logging is best effort during pruning.
    }
}

async function pruneRemoveEntry(baseRoot, target, { dryRun, report, collection, record, log }) {
    const base = resolve(baseRoot);
    const path = resolve(target);
    if (!isPathInside(base, path)) {
        throw new Error(`Refusing to prune ${path}: it is outside ${base}.`);
    }
    const info = await pruneLstat(path);
    if (!info) {
        return null;
    }
    if (info.isSymbolicLink()) {
        report.skipped.push({ path, reason: 'symbolic link' });
        return null;
    }
    const bytes = await pruneEntryBytes(path, info);
    if (!dryRun) {
        try {
            await rm(path, { recursive: true, force: true });
        } catch (error) {
            const warning = `Cannot remove ${path}: ${error.message}`;
            report.warnings.push(warning);
            await pruneLog(log, `Prune warning: ${warning}`);
            return null;
        }
    }
    const entry = { ...record, path, bytes };
    report[collection].push(entry);
    report.freedBytes += bytes;
    await pruneLog(log, `${dryRun ? 'Would remove' : 'Removed'} ${path} (${bytes} bytes).`);
    return entry;
}

function isWindowsFileBusy(error) {
    return process.platform === 'win32' && ['EPERM', 'EACCES', 'EBUSY'].includes(error.code);
}

async function renameBootstrapFile(temporary, target) {
    const deadline = Date.now() + 5000;
    for (let attempt = 1; ; attempt += 1) {
        try {
            await rename(temporary, target);
            return;
        } catch (error) {
            if (!isWindowsFileBusy(error) || Date.now() >= deadline) {
                throw error;
            }
            await sleep(Math.min(attempt * 10, 100));
        }
    }
}

/** Creates the Start Menu entry, or updates only an existing shortcut owned by this prefix. */
export async function createWindowsShortcut({ prefix, env = process.env, homeDirectory = homedir(), existingOnly = false }) {
    const appData = typeof env.APPDATA === 'string' && env.APPDATA.trim() ? env.APPDATA.trim() : join(homeDirectory, 'AppData', 'Roaming');
    const programs = join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs');
    const shortcut = join(programs, 'Ark Code.lnk');
    const target = join(prefix, 'bin', WINDOWS_IDE_LAUNCHER);
    if (existingOnly) {
        if (!(await pruneLstat(shortcut))?.isFile()) {
            return null;
        }
    } else {
        await mkdir(programs, { recursive: true });
    }
    const script = [
        "$ErrorActionPreference = 'Stop'",
        '$shell = New-Object -ComObject WScript.Shell',
        `$shortcut = $shell.CreateShortcut(${powershellLiteral(shortcut)})`,
        `$target = ${powershellLiteral(target)}`,
        `$prefix = ${powershellLiteral(prefix)}`,
        "$icon = $target + ',0'"
    ];
    if (existingOnly) {
        script.push(
            `$legacy = ${powershellLiteral(join(prefix, 'bin', 'arkcode-ide.cmd'))}`,
            "if ($shortcut.TargetPath -ine $legacy -and $shortcut.TargetPath -ine $target) { return 'skip' }",
            "if ($shortcut.Arguments -and $shortcut.Arguments -cne 'launch') { return 'skip' }",
            // WScript.Shell can insert a space before the icon index.
            "$currentIcon = $shortcut.IconLocation -replace ',\\s+0$', ',0'",
            "if ($shortcut.TargetPath -ieq $target -and $shortcut.Arguments -ceq 'launch' -and $shortcut.WorkingDirectory -ieq $prefix -and $currentIcon -ieq $icon) { return 'skip' }"
        );
    }
    script.push(
        '$shortcut.TargetPath = $target',
        "$shortcut.Arguments = 'launch'",
        '$shortcut.WorkingDirectory = $prefix',
        '$shortcut.IconLocation = $icon',
        '$shortcut.Save()'
    );
    try {
        const result = runCommand('powershell.exe', powershellScript(script.join('\n')), { timeout: 120000 });
        return result.stdout.trim() === 'skip' ? null : shortcut;
    } catch (error) {
        process.stderr.write(`${existingOnly ? 'bootstrap' : 'install'}: warning: cannot create the Start Menu shortcut ${shortcut}: ${error.message}\n`);
        return null;
    }
}

/** Installs the native launcher, or keeps the running binary during an optional refresh. */
export async function copyWindowsIdeLauncher(source, destination, { optional = false } = {}) {
    const info = await pruneLstat(source);
    if (!info?.isFile()) {
        if (optional) {
            return false;
        }
        throw new Error(`The Windows IDE release requires a regular file at ${source}.`);
    }
    const current = await pruneLstat(destination);
    const keepIfBusy = optional && current?.isFile();
    try {
        if (current?.isFile() && current.size === info.size && (await readFile(source)).equals(await readFile(destination))) {
            return false;
        }
        const temporary = `${destination}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
        await copyFile(source, temporary, constants.COPYFILE_EXCL);
        try {
            if (keepIfBusy) {
                // The process waiting for this update may itself hold the executable open.
                await rename(temporary, destination);
            } else {
                await renameBootstrapFile(temporary, destination);
            }
        } finally {
            await rm(temporary, { force: true }).catch(() => {});
        }
        return true;
    } catch (error) {
        if (keepIfBusy && isWindowsFileBusy(error)) {
            return false;
        }
        throw error;
    }
}

/**
 * Copies the bootstrap CLI files from one committed release into <prefix>/bin with a temporary file
 * and an atomic rename. Files missing from the release are skipped, and a symlinked destination
 * directory is left untouched.
 */
export async function refreshPrefixBootstrap(prefix, sourceDirectory) {
    const prefixRoot = resolve(requirePathText(prefix, 'refreshPrefixBootstrap prefix'));
    const sourceRoot = resolve(requirePathText(sourceDirectory, 'refreshPrefixBootstrap sourceDirectory'));
    if (!isPathInside(prefixRoot, sourceRoot) && prefixRoot !== sourceRoot) {
        return [];
    }
    const sourceBin = join(sourceRoot, 'bin');
    const targetBin = join(prefixRoot, 'bin');
    const targetInfo = await pruneLstat(targetBin);
    if (targetInfo && (targetInfo.isSymbolicLink() || !targetInfo.isDirectory())) {
        return [];
    }
    const refreshed = [];
    if (!targetInfo) {
        await mkdir(targetBin, { recursive: true });
    }
    for (const name of BOOTSTRAP_CLI_FILES) {
        const source = join(sourceBin, name);
        let info;
        try {
            info = await lstat(source);
        } catch (error) {
            if (error.code === 'ENOENT') {
                continue;
            }
            throw error;
        }
        if (info.isSymbolicLink() || !info.isFile()) {
            continue;
        }
        const destination = join(targetBin, name);
        const temporary = join(targetBin, `.${name}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
        try {
            await copyFile(source, temporary);
            try {
                await chmod(temporary, info.mode & 0o777);
            } catch {
                // The copied script works with its default mode when chmod is unavailable.
            }
            await renameBootstrapFile(temporary, destination);
            refreshed.push(destination);
        } finally {
            await rm(temporary, { force: true }).catch(() => {});
        }
    }
    if (process.platform === 'win32') {
        const source = join(sourceBin, WINDOWS_IDE_LAUNCHER);
        const destination = join(targetBin, WINDOWS_IDE_LAUNCHER);
        if (await copyWindowsIdeLauncher(source, destination, { optional: true })) {
            refreshed.push(destination);
        }
        // An earlier update may have installed the launcher without migrating the shortcut.
        try {
            if ((await pruneLstat(source))?.isFile() && (await pruneLstat(destination))?.isFile()) {
                await createWindowsShortcut({ prefix: prefixRoot, existingOnly: true });
            }
        } catch (error) {
            process.stderr.write(`bootstrap: warning: cannot refresh the Start Menu shortcut: ${error.message}\n`);
        }
    }
    return refreshed;
}

function currentVersionForComponent(registry, component) {
    const version = registry?.components?.[component]?.version;
    if (typeof version !== 'string' || version.length === 0) {
        return null;
    }
    try {
        validateVersion(version);
        return version;
    } catch {
        return null;
    }
}

function retainedFeedVersions(versions, currentVersion, pendingVersions) {
    const keep = new Set();
    if (versions.length === 0) {
        return keep;
    }
    if (currentVersion === null) {
        const newest = versions.slice().sort(compareVersions).at(-1);
        if (newest) {
            keep.add(newest);
        }
    } else {
        const newer = versions.filter(version => compareVersions(version, currentVersion) > 0).sort(compareVersions);
        if (newer.length > 0) {
            keep.add(newer[newer.length - 1]);
        }
    }
    for (const version of pendingVersions) {
        if (versions.includes(version)) {
            keep.add(version);
        }
    }
    return keep;
}

async function directoryIsEmpty(path, info) {
    if (!info || !info.isDirectory() || info.isSymbolicLink()) {
        return false;
    }
    try {
        return (await readdir(path)).length === 0;
    } catch {
        return false;
    }
}

async function directoryContainsLock(path) {
    try {
        const entries = await readdir(path, { withFileTypes: true });
        return entries.some(entry => /\.lock$/i.test(entry.name));
    } catch {
        return false;
    }
}

/**
 * Applies retention to one installed prefix. Releases keep every path referenced by the registry
 * (current, previous and pending target and rollback paths), the feed keeps one newer candidate per
 * component plus pending targets, jobs keep the newest 20 records, stale update logs are removed,
 * a large IDE launch log rotates, and old temporary entries are removed. Dry run performs no writes.
 */
export async function pruneInstalledPrefix(prefix, options = {}) {
    const prefixRoot = resolve(requirePathText(prefix, 'pruneInstalledPrefix prefix'));
    const dryRun = options.dryRun === true;
    const registryFile = registryPath(prefixRoot);
    if (existsSync(registryFile)) {
        try {
            const raw = await readJson(registryFile);
            validateRegistry(fillMissingComponents(prefixRoot, raw), prefixRoot);
        } catch (error) {
            throw new Error(`Cannot prune installed prefix: ${error.message}`);
        }
    }
    const registry = await readComponents(prefixRoot);
    const pending = registry.pending ?? null;
    const report = {
        prefix: prefixRoot,
        dryRun,
        removedReleases: [],
        removedFeedVersions: [],
        feedIndexChanged: false,
        keptFeedVersions: {},
        removedJobs: [],
        removedLogs: [],
        rotatedLogs: [],
        removedTemp: [],
        skipped: [],
        warnings: [],
        freedBytes: 0
    };

    const protectedPaths = new Set();
    const protect = value => {
        if (typeof value === 'string' && value.length > 0) {
            protectedPaths.add(resolve(value));
        }
    };
    for (const component of COMPONENTS) {
        const entry = registry.components?.[component];
        if (!entry) {
            continue;
        }
        protect(entry.current);
        protect(entry.previous);
    }
    if (pending) {
        protect(pending.targetPath);
        protect(pending.rollbackPath);
        protect(pending.previousPath);
    }

    const releasesRoot = join(prefixRoot, 'releases');
    for (const component of COMPONENTS) {
        const directoryName = COMPONENT_DIRECTORIES[component];
        const componentRoot = join(releasesRoot, directoryName);
        const rootInfo = await pruneLstat(componentRoot);
        if (!rootInfo || rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
            continue;
        }
        let entries;
        try {
            entries = await readdir(componentRoot, { withFileTypes: true });
        } catch (error) {
            const warning = `Cannot read ${componentRoot}: ${error.message}`;
            report.warnings.push(warning);
            await pruneLog(options, `Prune warning: ${warning}`);
            continue;
        }
        for (const entry of entries) {
            if (!isSemverName(entry.name)) {
                continue;
            }
            const versionPath = join(componentRoot, entry.name);
            const info = await pruneLstat(versionPath);
            if (!info || info.isSymbolicLink() || !info.isDirectory()) {
                if (info?.isSymbolicLink()) {
                    report.skipped.push({ path: versionPath, reason: 'symbolic link' });
                }
                continue;
            }
            if (protectedPaths.has(resolve(versionPath))) {
                continue;
            }
            await pruneRemoveEntry(componentRoot, versionPath, {
                dryRun,
                report,
                collection: 'removedReleases',
                record: { component, version: entry.name },
                log: options
            });
        }
    }

    const feedRoot = join(prefixRoot, 'feed');
    const feedRootInfo = await pruneLstat(feedRoot);
    if (feedRootInfo && !feedRootInfo.isSymbolicLink() && feedRootInfo.isDirectory()) {
        const indexPath = join(feedRoot, 'index.json');
        let rawIndex = null;
        try {
            rawIndex = await readJson(indexPath);
        } catch (error) {
            if (error.code !== 'ENOENT') {
                const warning = `Cannot read feed index ${indexPath}: ${error.message}`;
                report.warnings.push(warning);
                await pruneLog(options, `Prune warning: ${warning}`);
            }
        }
        if (rawIndex) {
            try {
                const normalized = normalizeFeedIndex(rawIndex, indexPath);
                const pendingTargets = new Map(COMPONENTS.map(component => [component, new Set()]));
                if (pending && typeof pending.targetVersion === 'string' && pendingTargets.has(pending.component)) {
                    pendingTargets.get(pending.component).add(pending.targetVersion);
                }
                const nextComponents = {};
                for (const component of COMPONENTS) {
                    if (rawIndex.components?.[component] !== undefined) {
                        nextComponents[component] = normalized[component].slice();
                    }
                }
                let feedChanged = Object.keys(rawIndex.components ?? {}).some(name => !COMPONENTS.includes(name));
                for (const component of COMPONENTS) {
                    const versions = normalized[component];
                    const currentVersion = currentVersionForComponent(registry, component);
                    const keep = retainedFeedVersions(versions, currentVersion, pendingTargets.get(component));
                    report.keptFeedVersions[component] = versions.filter(version => keep.has(version));
                    const removedVersions = versions.filter(version => !keep.has(version));
                    if (removedVersions.length === 0) {
                        continue;
                    }
                    feedChanged = true;
                    nextComponents[component] = versions.filter(version => keep.has(version));
                    const componentFeedRoot = join(feedRoot, component);
                    const componentInfo = await pruneLstat(componentFeedRoot);
                    const canRemoveDirectory = componentInfo && !componentInfo.isSymbolicLink() && componentInfo.isDirectory();
                    if (componentInfo?.isSymbolicLink()) {
                        report.skipped.push({ path: componentFeedRoot, reason: 'symbolic link' });
                    }
                    for (const version of removedVersions) {
                        const versionPath = join(componentFeedRoot, version);
                        let removed = null;
                        if (canRemoveDirectory) {
                            removed = await pruneRemoveEntry(componentFeedRoot, versionPath, {
                                dryRun,
                                report,
                                collection: 'removedFeedVersions',
                                record: { component, version },
                                log: options
                            });
                        }
                        if (!removed) {
                            report.removedFeedVersions.push({ component, version, path: versionPath, bytes: 0, indexOnly: true });
                        }
                    }
                }
                if (feedChanged) {
                    report.feedIndexChanged = true;
                    if (!dryRun) {
                        await atomicJson(indexPath, { ...rawIndex, components: nextComponents });
                        await pruneLog(options, `Removed stale feed versions from ${indexPath}.`);
                    }
                }
            } catch (error) {
                const warning = `Cannot prune feed index ${indexPath}: ${error.message}`;
                report.warnings.push(warning);
                await pruneLog(options, `Prune warning: ${warning}`);
            }
        }
    }

    const jobsRoot = join(prefixRoot, 'run', 'jobs');
    const keptJobIds = new Set();
    const jobsRootInfo = await pruneLstat(jobsRoot);
    if (jobsRootInfo && !jobsRootInfo.isSymbolicLink() && jobsRootInfo.isDirectory()) {
        const jobs = [];
        const entries = await readdir(jobsRoot, { withFileTypes: true }).catch(() => []);
        for (const entry of entries) {
            if (!entry.name.endsWith('.json')) {
                continue;
            }
            const path = join(jobsRoot, entry.name);
            const info = await pruneLstat(path);
            if (!info || info.isSymbolicLink() || !info.isFile()) {
                if (info?.isSymbolicLink()) {
                    report.skipped.push({ path, reason: 'symbolic link' });
                }
                continue;
            }
            jobs.push({ jobId: entry.name.slice(0, -'.json'.length), name: entry.name, path, mtimeMs: info.mtimeMs });
        }
        jobs.sort((left, right) => right.mtimeMs - left.mtimeMs || right.name.localeCompare(left.name));
        const keptJobs = jobs.slice(0, PRUNE_JOB_LIMIT);
        if (pending?.jobId && !keptJobs.some(job => job.jobId === pending.jobId)) {
            const pendingJob = jobs.find(job => job.jobId === pending.jobId);
            if (pendingJob) {
                keptJobs.push(pendingJob);
            }
        }
        const keptSet = new Set(keptJobs.map(job => job.jobId));
        for (const job of keptJobs) {
            keptJobIds.add(job.jobId);
        }
        for (const job of jobs) {
            if (keptSet.has(job.jobId)) {
                continue;
            }
            await pruneRemoveEntry(jobsRoot, job.path, {
                dryRun,
                report,
                collection: 'removedJobs',
                record: { jobId: job.jobId, name: job.name },
                log: options
            });
        }
    }

    const logsRoot = join(prefixRoot, 'logs');
    const logsRootInfo = await pruneLstat(logsRoot);
    if (logsRootInfo && !logsRootInfo.isSymbolicLink() && logsRootInfo.isDirectory()) {
        const entries = await readdir(logsRoot, { withFileTypes: true }).catch(() => []);
        for (const entry of entries) {
            const match = /^update-(.+)\.log$/.exec(entry.name);
            if (!match) {
                continue;
            }
            const jobId = match[1];
            if (keptJobIds.has(jobId)) {
                continue;
            }
            const path = join(logsRoot, entry.name);
            const info = await pruneLstat(path);
            if (!info || info.isSymbolicLink() || !info.isFile()) {
                if (info?.isSymbolicLink()) {
                    report.skipped.push({ path, reason: 'symbolic link' });
                }
                continue;
            }
            await pruneRemoveEntry(logsRoot, path, {
                dryRun,
                report,
                collection: 'removedLogs',
                record: { name: entry.name, jobId },
                log: options
            });
        }
        const ideLaunchLog = join(logsRoot, 'ide-launch.log');
        const ideLaunchInfo = await pruneLstat(ideLaunchLog);
        if (ideLaunchInfo && !ideLaunchInfo.isSymbolicLink() && ideLaunchInfo.isFile() && ideLaunchInfo.size > IDE_LAUNCH_LOG_LIMIT_BYTES) {
            const rotatedPath = join(logsRoot, 'ide-launch.log.1');
            if (dryRun) {
                report.rotatedLogs.push({ from: ideLaunchLog, to: rotatedPath, bytes: ideLaunchInfo.size });
                await pruneLog(options, `Would rotate ${ideLaunchLog} (${ideLaunchInfo.size} bytes) to ${rotatedPath}.`);
            } else {
                const existing = await pruneLstat(rotatedPath);
                if (existing && existing.isDirectory() && !existing.isSymbolicLink()) {
                    const warning = `Cannot rotate ${ideLaunchLog}: ${rotatedPath} is a directory.`;
                    report.warnings.push(warning);
                    await pruneLog(options, `Prune warning: ${warning}`);
                } else {
                    try {
                        if (existing) {
                            await rm(rotatedPath, { force: true });
                        }
                        await rename(ideLaunchLog, rotatedPath);
                        report.rotatedLogs.push({ from: ideLaunchLog, to: rotatedPath, bytes: ideLaunchInfo.size });
                        await pruneLog(options, `Rotated ${ideLaunchLog} (${ideLaunchInfo.size} bytes) to ${rotatedPath}.`);
                    } catch (error) {
                        const warning = `Cannot rotate ${ideLaunchLog}: ${error.message}`;
                        report.warnings.push(warning);
                        await pruneLog(options, `Prune warning: ${warning}`);
                    }
                }
            }
        }
    }

    const tmpRoot = join(prefixRoot, '.tmp');
    const tmpRootInfo = await pruneLstat(tmpRoot);
    if (tmpRootInfo && !tmpRootInfo.isSymbolicLink() && tmpRootInfo.isDirectory()) {
        const activeJobIds = new Set();
        if (pending?.jobId) {
            activeJobIds.add(pending.jobId);
        }
        for (const lockName of ['update.lock', 'restart.lock']) {
            try {
                const lock = await readJson(join(prefixRoot, lockName));
                if (typeof lock?.jobId === 'string') {
                    activeJobIds.add(lock.jobId);
                }
            } catch {
                // A missing lock file needs no protection.
            }
        }
        const entries = await readdir(tmpRoot, { withFileTypes: true }).catch(() => []);
        const now = Date.now();
        for (const entry of entries) {
            if (activeJobIds.has(entry.name)) {
                continue;
            }
            const path = join(tmpRoot, entry.name);
            const info = await pruneLstat(path);
            if (!info || info.isSymbolicLink()) {
                if (info?.isSymbolicLink()) {
                    report.skipped.push({ path, reason: 'symbolic link' });
                }
                continue;
            }
            if (info.isDirectory() && await directoryContainsLock(path)) {
                continue;
            }
            const oldEnough = now - info.mtimeMs > PRUNE_TEMP_MAX_AGE_MS;
            const emptyDirectory = info.isDirectory() && await directoryIsEmpty(path, info);
            if (!oldEnough && !emptyDirectory) {
                continue;
            }
            await pruneRemoveEntry(tmpRoot, path, {
                dryRun,
                report,
                collection: 'removedTemp',
                record: { name: entry.name },
                log: options
            });
        }
    }

    return report;
}

// ---------------------------------------------------------------------------------------------
// Command wrappers
// ---------------------------------------------------------------------------------------------

/** Escapes a value for a POSIX sh double-quoted string. */
function posixDoubleQuote(value) {
    return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('$', '\\$').replaceAll('`', '\\`')}"`;
}

/** Escapes a value for a Windows cmd argument list. */
function windowsDoubleQuote(value) {
    if (value.includes('"')) {
        throw new Error(`Cannot write a command wrapper for ${value}: the path contains a double quote.`);
    }
    return `"${value.replaceAll('%', '%%')}"`;
}

/**
 * Text of a generated command launcher for a .mjs entry point.
 * Windows writes a .cmd file with @echo off and %*; every other platform writes a sh script that
 * execs Node so exit codes and signals pass through.
 */
export function commandWrapperText(name, target, platform = process.platform) {
    if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
        throw new Error(`Invalid command name: ${JSON.stringify(name)}.`);
    }
    requireAbsolutePath(target, 'command wrapper target');
    if (platform === 'win32') {
        return `@echo off\r\nnode ${windowsDoubleQuote(target)} %*\r\n`;
    }
    return `#!/bin/sh\nexec node ${posixDoubleQuote(target)} "$@"\n`;
}

/** Launcher path for a command name: <name>.cmd on Windows, <name> on other platforms. */
export function commandWrapperPath(directory, name, platform = process.platform) {
    requirePathText(directory, 'commandWrapperPath directory');
    return join(directory, platform === 'win32' ? `${name}.cmd` : name);
}

/** Install the Windows service launchers together, including extensionless commands for Git Bash. */
async function ensureWindowsServiceWrappers(directory, path, text) {
    const shell = `#!/bin/sh
basedir=$(dirname "$0") || exit 1
if command -v cygpath >/dev/null 2>&1; then
  basedir=$(cygpath -m "$basedir") || exit 1
fi
exec node "$basedir/arkcode.mjs" "$@"
`;
    const wrappers = [
        [path, text],
        [join(directory, 'arkcode'), shell],
        [join(directory, 'arkcode-agent'), shell],
        [join(directory, 'arkcode-agent.cmd'), '@echo off\r\nnode "%~dp0arkcode.mjs" %*\r\n']
    ];
    // Check the whole set before creating anything. Never follow a link or replace an unrelated command.
    const missing = [];
    for (const [file, expected] of wrappers) {
        const info = lstatSync(file, { throwIfNoEntry: false });
        if (!info) {
            missing.push([file, expected]);
        } else if (!info.isFile() || info.nlink !== 1 || info.size !== Buffer.byteLength(expected) || await readFile(file, 'utf8') !== expected) {
            throw new Error(`Command wrapper conflict at ${file}. Move the existing entry aside and retry the installation.`);
        }
    }
    for (const [file, expected] of missing) {
        try {
            await writeFile(file, expected, { flag: 'wx', mode: 0o755 });
        } catch (error) {
            if (error.code === 'EEXIST') {
                throw new Error(`Command wrapper appeared at ${file} during installation. Inspect the entry and retry.`, { cause: error });
            }
            throw error;
        }
    }
}

/** Writes the launcher for target into directory and returns its path. */
export async function writeCommandWrapper({ directory, name, target, platform = process.platform }) {
    const path = commandWrapperPath(directory, name, platform);
    const text = commandWrapperText(name, target, platform);
    await mkdir(directory, { recursive: true });
    if (platform === 'win32') {
        if (name === 'arkcode' && resolve(target) === resolve(directory, 'arkcode.mjs')) {
            await ensureWindowsServiceWrappers(directory, path, text);
        } else {
            await writeFile(path, text);
        }
        return path;
    }
    await writeFile(path, text, { mode: 0o755 });
    await chmod(path, 0o755);
    return path;
}

/**
 * Creates a command shim in another directory so the command can sit on PATH.
 * POSIX links the launcher into place; Windows writes a .cmd launcher that runs target.
 * An existing entry counts as owned by Ark Code when it is a link to the launcher or when it holds
 * exactly the launcher text; any other entry is left alone unless force is set.
 * Returns { path, action } with action linked, created, replaced or unchanged.
 */
export async function createCommandShim({ directory, name, target, wrapperPath, force = false, platform = process.platform }) {
    requirePathText(directory, 'createCommandShim directory');
    const linkTarget = requireAbsolutePath(wrapperPath, 'createCommandShim wrapperPath');
    const shim = platform === 'win32' ? commandWrapperPath(directory, name, platform) : join(directory, name);
    const expected = platform === 'win32' ? commandWrapperText(name, target, platform) : null;
    await mkdir(directory, { recursive: true });
    let existing = null;
    try {
        existing = await lstat(shim);
    } catch (error) {
        if (error.code !== 'ENOENT') {
            throw new Error(`Cannot inspect the command shim ${shim}: ${error.message}`);
        }
    }
    if (existing) {
        if (existing.isDirectory()) {
            throw new Error(`Refusing to replace ${shim}: the entry is a directory.`);
        }
        let owned = false;
        let unchanged = false;
        if (existing.isSymbolicLink()) {
            const value = await readlink(shim).catch(() => null);
            owned = typeof value === 'string' && resolve(dirname(shim), value) === linkTarget;
            unchanged = owned;
        } else if (existing.isFile()) {
            const text = await readFile(shim, 'utf8').catch(() => null);
            owned = expected !== null ? text === expected : typeof text === 'string' && text.includes(linkTarget);
            unchanged = owned;
        }
        if (!owned && !force) {
            throw new Error(`Refusing to replace ${shim}: the entry does not belong to Ark Code. Pass --force to replace it.`);
        }
        if (unchanged) {
            return { path: shim, action: 'unchanged' };
        }
        await rm(shim, { force: true });
    }
    if (platform === 'win32') {
        await writeFile(shim, expected);
        return { path: shim, action: existing ? 'replaced' : 'created' };
    }
    await symlink(linkTarget, shim);
    return { path: shim, action: existing ? 'replaced' : 'linked' };
}

// ---------------------------------------------------------------------------------------------
// Command quoting
// ---------------------------------------------------------------------------------------------

/**
 * Quotes a CLI invocation exactly like the service pi-core command prefix.
 * Windows uses PowerShell call syntax; POSIX uses single quotes.
 */
export function commandPrefix(cliPath, nodePath = process.execPath, platform = process.platform) {
    if (typeof cliPath !== 'string' || cliPath.length === 0) {
        throw new Error('commandPrefix needs a CLI path.');
    }
    if (typeof nodePath !== 'string' || nodePath.length === 0) {
        throw new Error('commandPrefix needs a Node path.');
    }
    if (platform === 'win32') {
        return `& '${nodePath.replaceAll("'", "''")}' '${cliPath.replaceAll("'", "''")}'`;
    }
    const quote = value => `'${value.replaceAll("'", `'\\''`)}'`;
    return `${quote(nodePath)} ${quote(cliPath)}`;
}
