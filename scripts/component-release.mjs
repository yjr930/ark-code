#!/usr/bin/env node
/**
 * Build-time helpers for Ark Code component releases.
 *
 * The module writes release manifests, reads package versions, records the source Git state,
 * archives a release directory and writes SHA256SUMS. It uses Node built-ins plus the platform
 * module from app/bin/platform.mjs and has no external dependencies.
 *
 * CLI (run from the app repository):
 *   node scripts/component-release.mjs version <packageDir>
 *   node scripts/component-release.mjs git-state <appRoot>
 *   node scripts/component-release.mjs manifest <releaseDir> --component <name> --version <version> [options]
 *   node scripts/component-release.mjs archive <sourceDir> <targetFile>
 *   node scripts/component-release.mjs sha256sums <directory> <file...>
 *
 * Manifest options: --platform, --architecture, --service-api, --requires-service-api,
 * --agent-service, --pi-core-version, --source-commit, --source-dirty, --app-root.
 *
 * The module also exports releaseComponent(), which builds one component artifact, writes
 * SHA256SUMS and merges the local feed index. The `arkcode release` command calls that function.
 * The function writes local artifacts alone; a formal agent release runs through
 * `npm run release:prepare` and `npm run release:publish`.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkDirectory, packagePaths, publishFiles, readFeedIndex, withPackageWork } from './feed-retention.mjs';
import { patchElectronIcon } from './patch-electron-icon.mjs';
import { checkNativeComponents, stageNativeComponents } from './native-components.mjs';
import { excludedPluginDirectories, readPluginExcludeIds } from './plugin-excludes.mjs';
import {
    atomicJson,
    compareVersions,
    COMPONENTS,
    manifestPath,
    platformTriple,
    readManifest,
    sha256File,
    validateManifest,
    validateVersion
} from '../bin/platform.mjs';

/**
 * Derives the diagnostic requires.agentService range from a version.
 * For 0.x versions the upper bound is <major.(minor+3).0; from 1.0.0 it is <(major+1).0.0.
 * The range is advisory and does not take part in update rejection.
 */
export function agentServiceRange(version) {
    validateVersion(version);
    const [major, minor] = version.split('-')[0].split('.').map(Number);
    const upper = major === 0 ? `0.${minor + 3}.0` : `${major + 1}.0.0`;
    return `>=${version} <${upper}`;
}

/**
 * Validates a manifest and writes it atomically to <directory>/RELEASE.json.
 * Returns the manifest path.
 */
export async function writeManifest(directory, manifest) {
    const expectation = {
        component: manifest?.component,
        version: manifest?.version,
        platform: manifest?.platform,
        architecture: manifest?.architecture
    };
    validateManifest(manifest, expectation);
    const path = manifestPath(resolve(directory));
    await atomicJson(path, manifest);
    return path;
}

/** Reads the version field of <packageDir>/package.json. */
export async function readPackageVersion(packageDir) {
    const path = join(resolve(packageDir), 'package.json');
    let parsed;
    try {
        parsed = JSON.parse(await readFile(path, 'utf8'));
    } catch (error) {
        throw new Error(`Cannot read package version from ${path}: ${error.message}`);
    }
    return validateVersion(parsed.version);
}

function gitCommand(appRoot, args) {
    return spawnSync('git', ['-C', appRoot, ...args], {
        encoding: 'utf8',
        timeout: 10000,
        windowsHide: true,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' }
    });
}

/**
 * Reads the source commit and dirty flag.
 * Returns { commit, dirty, error }. commit is null when git fails; dirty is true when git status
 * fails because the release cannot be proven clean.
 */
export function gitState(appRoot) {
    const directory = resolve(appRoot);
    const head = gitCommand(directory, ['rev-parse', 'HEAD']);
    const status = gitCommand(directory, ['status', '--porcelain']);
    const commit = head.status === 0 ? head.stdout.trim() : null;
    const dirty = status.status === 0 ? status.stdout.trim().length > 0 : true;
    const errors = [];
    if (head.status !== 0) {
        errors.push((head.stderr || head.stdout || 'git rev-parse HEAD failed').trim());
    }
    if (status.status !== 0) {
        errors.push((status.stderr || status.stdout || 'git status --porcelain failed').trim());
    }
    return { commit, dirty, error: errors.length > 0 ? errors.join('\n') : null };
}

function tarExecutable() {
    if (process.platform === 'win32') {
        const candidate = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
        if (existsSync(candidate)) {
            return candidate;
        }
    }
    return 'tar';
}

/**
 * Archives the contents of sourceDir at the archive root.
 * Windows uses the system tar.exe to write a zip archive and other platforms use tar -czf. Links are
 * dereferenced by default; pass { dereference: false } to store symbolic links as links. macOS passes
 * --no-mac-metadata so archives omit AppleDouble sidecar members. The explicit top-level member layout
 * matches what build-release.mjs writes.
 */
export async function archiveDirectory(sourceDir, targetFile, options = {}) {
    const source = resolve(sourceDir);
    if (!existsSync(source)) {
        throw new Error(`Cannot archive missing directory: ${source}`);
    }
    const members = Array.isArray(options.members) && options.members.length > 0 ? options.members : readdirSync(source).sort();
    if (members.length === 0) {
        throw new Error(`Cannot archive an empty directory: ${source}`);
    }
    const target = resolve(targetFile);
    await mkdir(dirname(target), { recursive: true });
    const tar = tarExecutable();
    const dereference = options.dereference !== false;
    const macMetadata = process.platform === 'darwin' ? ['--no-mac-metadata'] : [];
    const args = process.platform === 'win32'
        ? ['-a', ...(dereference ? ['-h'] : []), '-cf', target, '-C', source, ...members]
        : [...macMetadata, ...(dereference ? ['-h'] : []), '-czf', target, '-C', source, ...members];
    const result = spawnSync(tar, args, {
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
        timeout: 30 * 60 * 1000,
        windowsHide: true
    });
    if (result.error) {
        throw new Error(`Cannot create ${target}: ${result.error.message}`);
    }
    if (result.status !== 0) {
        const detail = (result.stderr || result.stdout || '').trim();
        throw new Error(`Cannot create ${target}: archive command exited with ${result.status}${detail ? `: ${detail}` : ''}`);
    }
    if (!existsSync(target) || statSync(target).size <= 0) {
        throw new Error(`Archive command reported success but ${target} is missing or empty.`);
    }
    return target;
}

/**
 * Writes <directory>/SHA256SUMS with one "<hash>  <file name>" line per file.
 * Files can be absolute paths or paths relative to the directory.
 */
export async function writeSha256Sums(directory, files) {
    if (!Array.isArray(files) || files.length === 0) {
        throw new Error('writeSha256Sums needs at least one file.');
    }
    const entries = [];
    for (const file of files) {
        if (typeof file !== 'string' || file.length === 0) {
            throw new Error(`Invalid file for SHA256SUMS: ${JSON.stringify(file)}.`);
        }
        const path = isAbsolute(file) ? file : join(directory, file);
        entries.push({ hash: await sha256File(path), file: basename(path) });
    }
    const path = join(resolve(directory), 'SHA256SUMS');
    await writeFile(path, `${entries.map(entry => `${entry.hash}  ${entry.file}`).join('\n')}\n`, { mode: 0o600 });
    return { path, entries };
}

// ---------------------------------------------------------------------------------------------
// Release command
// ---------------------------------------------------------------------------------------------

const RELEASE_SPECS = Object.freeze({
    service: {
        component: 'agent-service',
        display: 'agent-service',
        directory: 'agent-service',
        packageDirectory: 'packages/agent-service',
        buildScript: 'build:agent-service',
        tagPrefix: 'service-',
        archivePrefix: 'arkcode-service',
        platformArchive: true
    },
    ide: {
        component: 'ide',
        display: 'ide',
        directory: 'ide',
        packageDirectory: null,
        buildScript: null,
        tagPrefix: 'ide-',
        archivePrefix: 'arkcode-ide',
        platformArchive: true
    }
});

function releaseSpec(component) {
    const spec = RELEASE_SPECS[component];
    if (!spec) {
        throw new Error(`Unknown release component ${JSON.stringify(component)}. Use service or ide.`);
    }
    return spec;
}

function readDependencyVersion(packagePath, dependency) {
    try {
        const parsed = JSON.parse(readFileSync(packagePath, 'utf8'));
        const version = parsed.dependencies?.[dependency];
        return typeof version === 'string' && version.length > 0 ? version : 'unknown';
    } catch {
        return 'unknown';
    }
}

function readPiCoreVersion(appRoot) {
    for (const candidate of [
        join(appRoot, 'packages', 'agent-service', 'node_modules', '@earendil-works', 'pi-coding-agent', 'package.json'),
        join(appRoot, 'node_modules', '@earendil-works', 'pi-coding-agent', 'package.json')
    ]) {
        if (existsSync(candidate)) {
            try {
                return JSON.parse(readFileSync(candidate, 'utf8')).version ?? 'unknown';
            } catch {
                return 'unknown';
            }
        }
    }
    return readDependencyVersion(join(appRoot, 'packages', 'agent-service', 'package.json'), '@earendil-works/pi-coding-agent');
}

async function readVersionsForRelease(appRoot) {
    return {
        'agent-service': await readPackageVersion(join(appRoot, 'packages', 'agent-service')),
        'agent-web': await readPackageVersion(join(appRoot, 'packages', 'agents-web')),
        ide: await readPackageVersion(appRoot)
    };
}

/**
 * Returns the coordinated agent version. The agent-service and agent-web packages must carry the
 * same version. The root IDE package keeps its own development version and stays out of this
 * comparison.
 */
function coordinatedVersion(versions) {
    const service = versions['agent-service'];
    const web = versions['agent-web'];
    if (service !== web) {
        throw new Error(`release needs one agent version for agent-service and agent-web, and found agent-service ${service} and agent-web ${web}. Run npm run release:prepare for a formal release, or align the two package versions.`);
    }
    return service;
}

function requireDirectory(path, label) {
    let info;
    try {
        info = statSync(path);
    } catch (error) {
        throw new Error(`${label} is missing at ${path}: ${error.message}`);
    }
    if (!info.isDirectory()) {
        throw new Error(`${label} is not a directory: ${path}`);
    }
}

function requireFile(path, label) {
    let info;
    try {
        info = statSync(path);
    } catch (error) {
        throw new Error(`${label} is missing at ${path}: ${error.message}`);
    }
    if (!info.isFile()) {
        throw new Error(`${label} is not a file: ${path}`);
    }
}

function isLinkedDirectory(path) {
    try {
        return lstatSync(path).isSymbolicLink();
    } catch {
        return false;
    }
}

function requireWebBuildFiles(directory, label = 'Web build') {
    requireFile(join(directory, 'index.html'), `${label} entry`);
    requireFile(join(directory, 'arkcode.svg'), `${label} icon`);
    requireDirectory(join(directory, 'assets'), `${label} assets`);
}

function checkPayloadFiles(component, directory, requireManifestFile = true) {
    if (component === 'agent-service') {
        requireFile(join(directory, 'dist', 'index.js'), 'Service entry');
        requireFile(join(directory, 'package.json'), 'Service package');
        requireDirectory(join(directory, 'node_modules'), 'Service node_modules');
        requireFile(join(directory, 'dist', 'agents-web', 'index.html'), 'Service Web entry');
        requireFile(join(directory, 'dist', 'agents-web', 'arkcode.svg'), 'Service Web icon');
        requireDirectory(join(directory, 'dist', 'agents-web', 'assets'), 'Service Web assets');
    } else if (component === 'ide') {
        requireFile(join(directory, 'lib', 'backend', 'electron-main.js'), 'IDE main entry');
        requireFile(join(directory, 'package.json'), 'IDE package');
        requireDirectory(join(directory, 'node_modules', 'electron'), 'IDE Electron runtime');
        requireDirectory(join(directory, 'plugins'), 'IDE plugins');
    } else {
        throw new Error(`Unknown release component ${JSON.stringify(component)}.`);
    }
    if (requireManifestFile) {
        requireFile(join(directory, 'RELEASE.json'), 'Release manifest');
    }
}

function serviceNodeModulesComplete(appRoot) {
    const modules = join(appRoot, 'packages', 'agent-service', 'node_modules');
    if (!existsSync(modules) || !statSync(modules).isDirectory() || isLinkedDirectory(modules)) {
        return false;
    }
    return existsSync(join(modules, 'node-pty'))
        && existsSync(join(modules, '@earendil-works', 'pi-coding-agent', 'package.json'));
}

function manifestExpectation(spec, version, triple) {
    return {
        component: spec.component,
        version,
        platform: triple.platform,
        architecture: triple.architecture
    };
}

async function readReleaseManifest(directory, expectation) {
    const path = manifestPath(directory);
    let manifest;
    try {
        manifest = JSON.parse(await readFile(path, 'utf8'));
    } catch (error) {
        throw new Error(`Cannot read release manifest ${path}: ${error.message}`);
    }
    return validateManifest(manifest, expectation);
}

function buildServiceManifest(appRoot, version, triple, serviceApi = 2) {
    const git = gitState(appRoot);
    return {
        schemaVersion: 1,
        component: 'agent-service',
        version,
        builtAt: new Date().toISOString(),
        platform: triple.platform,
        architecture: triple.architecture,
        provides: { serviceApi },
        requires: {},
        piCoreVersion: readPiCoreVersion(appRoot),
        sourceCommit: git.commit ?? 'unknown',
        sourceDirty: typeof git.dirty === 'boolean' ? git.dirty : true
    };
}

function buildIdeManifest(version, triple) {
    return {
        schemaVersion: 1,
        component: 'ide',
        version,
        builtAt: new Date().toISOString(),
        platform: triple.platform,
        architecture: triple.architecture,
        provides: {},
        requires: {
            serviceApi: [1, 2],
            agentService: agentServiceRange(version)
        }
    };
}

/** Stable builds leave roles unchanged. Only prerelease packaging requires the latest role. */
export function latestIdeDirectory(workspace, version) {
    const state = join(workspace, 'release', 'state');
    checkDirectory(workspace, state);
    const indexPath = join(state, 'index.json');
    if (!lstatSync(indexPath).isFile()) throw new Error(`Invalid IDE version index: ${indexPath}`);
    const index = JSON.parse(readFileSync(indexPath, 'utf8'));
    const paths = packagePaths(workspace, 'ide', version);
    const latest = index?.roles?.latest;
    if (paths.channel === 'prerelease' && latest !== version) {
        throw new Error(`The latest IDE snapshot is ${latest}. Build the ${version} snapshot before releasing the IDE.`);
    }
    const entries = Array.isArray(index.versions) ? index.versions.filter(entry => entry?.name === version) : [];
    const path = entries[0]?.path;
    const expected = join(paths.directory, version);
    if (entries.length !== 1 || typeof path !== 'string' || !isAbsolute(path)
        || path.split(/[\\/]/).includes('..') || relative(expected, path) !== '') {
        throw new Error(`Invalid IDE snapshot path for ${version} in ${indexPath}`);
    }
    if (!checkDirectory(workspace, path)) throw new Error(`Missing IDE snapshot: ${path}`);
    return resolve(path);
}

async function prepareReleaseSource({ appRoot, spec, component, from, build, version, triple }) {
    if (from) {
        const directory = resolve(from);
        requireDirectory(directory, 'Release directory');
        const packageVersion = await readPackageVersion(directory);
        if (packageVersion !== version) {
            throw new Error(`The release directory ${directory} has package version ${packageVersion}, and the coordinated version is ${version}.`);
        }
        const manifest = await readReleaseManifest(directory, manifestExpectation(spec, version, triple));
        checkPayloadFiles(spec.component, directory, true);
        return { directory, manifest, built: false };
    }
    if (spec.buildScript && typeof build !== 'function') {
        throw new Error('release needs a build callback when --from is not provided.');
    }
    if (spec.component === 'agent-service') {
        const directory = join(appRoot, 'packages', 'agent-service');
        requireDirectory(directory, 'Service source directory');
        requireFile(join(directory, 'package.json'), 'Service package');
        if (!serviceNodeModulesComplete(appRoot)) {
            throw new Error(`The service source tree at ${join(directory, 'node_modules')} has an incomplete or linked node_modules. Build a complete release directory and pass it with --from <releaseDir>.`);
        }
        await build(spec.buildScript);
        const webSource = join(appRoot, 'lib', 'agents-web');
        if (!existsSync(join(webSource, 'index.html')) || !existsSync(join(webSource, 'arkcode.svg')) || !existsSync(join(webSource, 'assets'))) {
            await build('build:agents-web');
        }
        requireDirectory(webSource, 'Web build directory');
        requireWebBuildFiles(webSource);
        requireFile(join(directory, 'dist', 'index.js'), 'Service entry');
        requireFile(join(directory, 'package.json'), 'Service package');
        requireDirectory(join(directory, 'node_modules'), 'Service node_modules');
        let manifest = buildServiceManifest(appRoot, version, triple);
        const existing = join(directory, 'RELEASE.json');
        if (existsSync(existing)) {
            manifest = await readReleaseManifest(directory, manifestExpectation(spec, version, triple));
        }
        return { directory, manifest, built: true };
    }
    const directory = latestIdeDirectory(dirname(resolve(appRoot)), version);
    checkPayloadFiles(spec.component, directory, true);
    const manifest = await readReleaseManifest(directory, manifestExpectation(spec, version, triple));
    return { directory, manifest, built: false };
}

function isInside(root, candidate) {
    const normalize = value => (process.platform === 'win32' ? value.toLowerCase() : value);
    const path = relative(normalize(root), normalize(candidate));
    return path === '' || (!path.startsWith('..') && !isAbsolute(path));
}

// Launcher snapshots share app/node_modules and link enabled plugins by directory name.
// Allow these specific junctions when copying a validated IDE snapshot, including npm workspace
// links inside the shared dependency tree. Explicit --from payloads keep their in-tree policy.
export function copyIdeSnapshot(source, target, appRoot) {
    const checkout = realpathSync(appRoot);
    const modules = join(checkout, 'node_modules');
    const shared = join(source, 'node_modules');
    const linkedModules = isLinkedDirectory(shared) && relative(modules, realpathSync(shared)) === '';
    copyPayload(source, target, (path, real) => {
        const [group, name] = relative(source, path).split(sep);
        if (group === 'node_modules' && linkedModules) {
            return isInside(modules, real) || (name && isInside(join(checkout, 'packages'), real));
        }
        if ((group === 'plugins-enabled' || group === 'plugins') && name) {
            return isInside(join(checkout, 'plugins', name), real);
        }
        return false;
    }, path => {
        // Workspace links can point at a checkout with manually staged service or IDE helpers.
        const location = relative(shared, path);
        return location === join('@arkcode', 'agents', 'native') || location === join('@arkcode', 'agent-service', 'native');
    });
}

function copyPayload(source, target, allowExternal = null, skipNative = null) {
    const root = realpathSync(source);
    mkdirSync(target, { recursive: true });
    cpSync(source, target, {
        recursive: true,
        dereference: true,
        force: true,
        filter: (path) => {
            const name = basename(path);
            if (name === 'native' && skipNative?.(path)) return false;
            if (name === '.tmp' || name === '.staging' || name === 'SHA256SUMS') {
                return false;
            }
            if (/^update-.*\.log$/i.test(name)) {
                return false;
            }
            let info;
            try {
                info = lstatSync(path);
            } catch {
                return true;
            }
            if (info.isSymbolicLink()) {
                let real;
                try {
                    real = realpathSync(path);
                } catch (error) {
                    throw new Error(`Cannot resolve the symlink ${path}: ${error.message}`);
                }
                if (!isInside(root, real) && !allowExternal?.(path, real)) {
                    throw new Error(`Refusing to archive ${path}: it links outside the payload (${real}).`);
                }
                if (real === root || root.startsWith(`${real}${sep}`)) {
                    throw new Error(`Refusing to archive ${path}: it links to an ancestor of the payload (${real}).`);
                }
            }
            return true;
        }
    });
}

/** Copies a directory tree and keeps every symbolic link target exactly as written in the source. */
function copyTreePreservingSymlinks(source, destination) {
    const info = lstatSync(source);
    if (info.isSymbolicLink()) {
        const target = readlinkSync(source);
        if (process.platform === 'win32') {
            const targetInfo = lstatSync(resolve(dirname(source), target));
            const type = targetInfo.isDirectory() ? (isAbsolute(target) ? 'junction' : 'dir') : 'file';
            symlinkSync(target, destination, type);
        } else {
            symlinkSync(target, destination);
        }
        return;
    }
    if (info.isDirectory()) {
        mkdirSync(destination, { recursive: true });
        for (const name of readdirSync(source)) {
            copyTreePreservingSymlinks(join(source, name), join(destination, name));
        }
        try {
            chmodSync(destination, info.mode & 0o7777);
        } catch {
            // Preserve the contents even when the host filesystem rejects the mode change.
        }
        return;
    }
    if (info.isFile()) {
        copyFileSync(source, destination);
        try {
            chmodSync(destination, info.mode & 0o7777);
        } catch {
            // Preserve the contents even when the host filesystem rejects the mode change.
        }
        return;
    }
    throw new Error(`Cannot copy the IDE Electron application entry ${source}: only files, directories and symlinks are supported.`);
}

function requirePreservedSymlink(sourceRoot, targetRoot, relativePath) {
    const sourcePath = join(sourceRoot, relativePath);
    let sourceInfo;
    try {
        sourceInfo = lstatSync(sourcePath);
    } catch (error) {
        if (error.code === 'ENOENT') {
            return;
        }
        throw error;
    }
    if (!sourceInfo.isSymbolicLink()) {
        return;
    }
    const targetPath = join(targetRoot, relativePath);
    let targetInfo;
    try {
        targetInfo = lstatSync(targetPath);
    } catch (error) {
        throw new Error(`The staged Electron.app is missing the symlink ${relativePath}: ${error.message}`);
    }
    if (!targetInfo.isSymbolicLink()) {
        throw new Error(`The staged Electron.app replaced the symlink ${relativePath} with a real entry.`);
    }
    const expected = readlinkSync(sourcePath);
    const actual = readlinkSync(targetPath);
    if (actual !== expected) {
        throw new Error(`The staged Electron.app symlink ${relativePath} points to ${JSON.stringify(actual)}, and ${JSON.stringify(expected)} was expected.`);
    }
    if (isAbsolute(actual)) {
        throw new Error(`The staged Electron.app symlink ${relativePath} points to the absolute path ${actual}.`);
    }
}

/** Replaces the flattened Electron.app copy with a symlink-preserving copy of the shared runtime. */
function stageIdeElectronApp(sourceDirectory, stage) {
    let modules;
    try {
        modules = realpathSync(join(sourceDirectory, 'node_modules'));
    } catch {
        return;
    }
    let sourceApp = join(modules, 'electron', 'dist', 'Electron.app');
    let sourceInfo;
    try {
        sourceInfo = lstatSync(sourceApp);
    } catch (error) {
        if (error.code === 'ENOENT') {
            return;
        }
        throw error;
    }
    if (sourceInfo.isSymbolicLink()) {
        sourceApp = realpathSync(sourceApp);
        sourceInfo = lstatSync(sourceApp);
    }
    if (!sourceInfo.isDirectory()) {
        throw new Error(`The IDE Electron application is not a directory: ${sourceApp}`);
    }
    const targetApp = join(stage, 'node_modules', 'electron', 'dist', 'Electron.app');
    mkdirSync(dirname(targetApp), { recursive: true });
    rmSync(targetApp, { recursive: true, force: true });
    copyTreePreservingSymlinks(sourceApp, targetApp);
    for (const relativePath of [
        join('Contents', 'Frameworks', 'Electron Framework.framework', 'Versions', 'Current'),
        join('Contents', 'Frameworks', 'Electron Framework.framework', 'Electron Framework'),
        join('Contents', 'Frameworks', 'Electron Framework.framework', 'Resources'),
        join('Contents', 'Frameworks', 'Electron Framework.framework', 'Helpers')
    ]) {
        requirePreservedSymlink(sourceApp, targetApp, relativePath);
    }
}

/** Validates every symbolic link of a payload that is archived in place. */
function validatePayloadLinks(source) {
    const root = realpathSync(source);
    const pending = [''];
    while (pending.length > 0) {
        const prefix = pending.pop();
        const directory = prefix ? join(root, prefix) : root;
        for (const entry of readdirSync(directory, { withFileTypes: true })) {
            const path = join(directory, entry.name);
            if (entry.isSymbolicLink()) {
                let real;
                try {
                    real = realpathSync(path);
                } catch (error) {
                    throw new Error(`Cannot resolve the symlink ${path}: ${error.message}`);
                }
                if (!isInside(root, real)) {
                    throw new Error(`Refusing to archive ${path}: it links outside the payload (${real}).`);
                }
                if (real === root || root.startsWith(`${real}${sep}`)) {
                    throw new Error(`Refusing to archive ${path}: it links to an ancestor of the payload (${real}).`);
                }
            } else if (entry.isDirectory()) {
                pending.push(prefix ? join(prefix, entry.name) : entry.name);
            }
        }
    }
}

/** Top-level archive members, with the names that copyPayload excludes. */
function archiveMembers(source) {
    return readdirSync(source)
        .filter(name => name !== '.tmp' && name !== '.staging' && name !== 'SHA256SUMS' && !/^update-.*\.log$/i.test(name))
        .sort();
}

// The service release carries the Web UI under dist/agents-web. A release directory built by
// build-release.mjs already holds the directory; a source tree build copies app/lib/agents-web here.
// The legacy agents-web manifest belongs to the split release model, so the merged service payload
// keeps only the root agent-service RELEASE.json.
function stageServiceWeb(appRoot, stage) {
    const target = join(stage, 'dist', 'agents-web');
    if (!existsSync(join(target, 'index.html'))) {
        const webSource = join(appRoot, 'lib', 'agents-web');
        requireDirectory(webSource, 'Web build directory');
        requireWebBuildFiles(webSource);
        copyPayload(webSource, target);
    }
    rmSync(join(target, 'RELEASE.json'), { force: true });
}

// The service reads its builtin skills from its own release root, so every service payload carries
// the app skill directory as `skills/`. A release directory built by build-release.mjs already holds
// the directory; a source tree build adds it here. Releases published before the skill existed have
// no `skills/`, so the payload check stays quiet about it.
function stageServiceSkills(appRoot, component, stage) {
    if (component !== 'agent-service') {
        return;
    }
    const source = join(appRoot, 'skills');
    if (!existsSync(source) || !statSync(source).isDirectory()) {
        return;
    }
    copyPayload(source, join(stage, 'skills'));
}

// The archived IDE payload carries its bootstrap CLI so an installed IDE release can run
// `bin/arkcode-ide.mjs` without the source checkout.
const ideBinFiles = ['arkcode.mjs', 'platform.mjs', 'arkcode-ide.mjs'];
// The installer entry files let an extracted IDE archive run install.sh, install.ps1 or install.mjs.
// They are copied from appRoot even when the source directory already holds installer scripts, for
// example a release directory passed with --from, so the archive carries the current app entries.
const ideInstallerFiles = ['install.mjs', 'install.sh', 'install.ps1', 'install.cmd'];

/** Builds in fresh package scratch space and returns the path of the staged Windows IDE launcher. */
export function buildWindowsIdeLauncher(appRoot, targetBin, workDirectory) {
    if (process.platform !== 'win32' || !['x64', 'arm64'].includes(process.arch)) {
        throw new Error(`Cannot build the Windows IDE launcher on ${process.platform}/${process.arch}.`);
    }
    mkdirSync(workDirectory, { recursive: true });
    const scratch = mkdtempSync(join(resolve(workDirectory), 'ide-launcher-'));
    const cmd = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
    // Keep checkout and work paths out of the command string, including when they contain shell metacharacters.
    const result = spawnSync(cmd, ['/d', '/s', '/c', '.\\scripts\\build-windows-ide-launcher.cmd'], {
        cwd: resolve(appRoot),
        env: { ...process.env, ARKCODE_LAUNCHER_WORK: scratch, ARKCODE_LAUNCHER_ARCH: process.arch },
        encoding: 'utf8',
        windowsHide: true
    });
    if (result.error) {
        throw new Error(`Cannot build the Windows IDE launcher: ${result.error.message}`);
    }
    if (result.status !== 0) {
        const detail = [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
        throw new Error(`Windows IDE launcher build exited with ${result.status ?? result.signal}: ${detail}`);
    }
    const built = join(scratch, 'arkcode-ide.exe');
    requireFile(built, 'Built Windows IDE launcher');
    if (statSync(built).size === 0) {
        throw new Error(`The built Windows IDE launcher is empty: ${built}`);
    }
    mkdirSync(targetBin, { recursive: true });
    const target = join(targetBin, 'arkcode-ide.exe');
    copyFileSync(built, target);
    return target;
}

function stageIdeBin(appRoot, stage) {
    const source = join(appRoot, 'bin');
    for (const name of ideBinFiles) {
        if (!existsSync(join(source, name))) {
            throw new Error(`The IDE bootstrap CLI source is missing bin/${name}: ${join(source, name)}`);
        }
    }
    copyPayload(source, join(stage, 'bin'));
    const target = join(stage, 'bin');
    for (const name of ideBinFiles) {
        const path = join(target, name);
        if (!existsSync(path) || !statSync(path).isFile()) {
            throw new Error(`The staged IDE payload is missing bin/${name}: ${path}`);
        }
    }
    for (const name of ideInstallerFiles) {
        const path = join(appRoot, name);
        if (existsSync(path) && statSync(path).isFile()) {
            cpSync(path, join(stage, name));
        }
    }
    const installerRequired = join(stage, 'install.mjs');
    if (!existsSync(installerRequired) || !statSync(installerRequired).isFile()) {
        throw new Error(`The IDE installer source is missing install.mjs: ${join(appRoot, 'install.mjs')}`);
    }
    for (const name of ideInstallerFiles) {
        const path = join(stage, name);
        if (!existsSync(path) || !statSync(path).isFile()) {
            throw new Error(`The staged IDE payload is missing installer file ${name}: ${path}`);
        }
    }
}

// The build snapshot keeps plugins/ and plugins-enabled/ empty, because the launcher links enabled
// plugins into a snapshot only when it starts an instance. The archived IDE still needs its real
// plugin directories, since the runtime sets THEIA_DEFAULT_PLUGINS=local-dir:plugins and loads
// plugins/<name> from the release directory. release/state/plugin-set.json selects the enabled set
// when it exists, and every appRoot/plugins directory outside theiaPluginsExcludeIds is the fallback.
// The runtime reads plugins/, so plugins-enabled stays as copied.
function ideSourcePluginDirectories(appRoot) {
    const source = join(appRoot, 'plugins');
    let entries;
    try {
        entries = readdirSync(source, { withFileTypes: true });
    } catch {
        return [];
    }
    return entries
        .map(entry => entry.name)
        .filter(name => {
            try {
                return statSync(join(source, name)).isDirectory();
            } catch {
                return false;
            }
        })
        .sort();
}

function pluginSetPluginDirectories(appRoot, available) {
    const pluginSetPath = join(dirname(resolve(appRoot)), 'release', 'state', 'plugin-set.json');
    let value;
    try {
        value = JSON.parse(readFileSync(pluginSetPath, 'utf8'));
    } catch {
        return null;
    }
    if (!value || !Array.isArray(value.default)) return null;
    const availableSet = new Set(available);
    const lower = list => new Set((Array.isArray(list) ? list : [])
        .filter(name => typeof name === 'string')
        .map(name => name.toLowerCase()));
    const disabled = lower(value.disabled);
    const enabledExtras = lower(value.enabledExtras);
    const selected = [];
    for (const entry of value.default) {
        if (entry && typeof entry.dir === 'string' && availableSet.has(entry.dir) && !disabled.has(entry.dir.toLowerCase())) {
            selected.push(entry.dir);
        }
    }
    for (const entry of Array.isArray(value.optional) ? value.optional : []) {
        if (entry && typeof entry.dir === 'string' && availableSet.has(entry.dir) && enabledExtras.has(entry.dir.toLowerCase())) {
            selected.push(entry.dir);
        }
    }
    const unique = [...new Set(selected)].sort();
    return unique.length > 0 ? unique : null;
}

function stageIdePlugins(appRoot, stage) {
    const target = join(stage, 'plugins');
    let staged = [];
    try {
        staged = readdirSync(target);
    } catch {
        staged = [];
    }
    if (staged.length === 0) {
        const available = ideSourcePluginDirectories(appRoot);
        if (available.length > 0) {
            const source = join(appRoot, 'plugins');
            const excluded = new Set(
                excludedPluginDirectories(source, readPluginExcludeIds(join(appRoot, 'package.json')))
                    .map(name => name.toLowerCase())
            );
            const fallback = available.filter(name => !excluded.has(name.toLowerCase()));
            const selected = pluginSetPluginDirectories(appRoot, fallback) ?? fallback;
            rmSync(target, { recursive: true, force: true });
            mkdirSync(target, { recursive: true });
            for (const name of selected) {
                cpSync(join(source, name), join(target, name), { recursive: true, dereference: true });
            }
        }
    }
    let info;
    try {
        info = statSync(target);
    } catch (error) {
        throw new Error(`The IDE payload is missing its plugins directory ${target}: ${error.message}`);
    }
    if (!info.isDirectory()) {
        throw new Error(`The IDE payload plugins path is not a directory: ${target}`);
    }
    if (readdirSync(target).length === 0) {
        throw new Error(`The IDE payload has an empty plugins directory: ${target}. The runtime loads plugins from plugins/ through THEIA_DEFAULT_PLUGINS=local-dir:plugins.`);
    }
}

function archiveNameFor(spec, version, triple) {
    const extension = process.platform === 'win32' ? '.zip' : '.tar.gz';
    if (spec.platformArchive) {
        return `${spec.archivePrefix}-${version}-${triple.platform}-${triple.architecture}${extension}`;
    }
    return `${spec.archivePrefix}-${version}${extension}`;
}

async function writeArtifact({ appRoot, spec, version, sourceDirectory, manifest, feed, triple, direct, work, managed }) {
    const artifactDirectory = join(feed, spec.directory, version);
    if (managed) checkDirectory(dirname(resolve(appRoot)), artifactDirectory);
    const index = join(feed, 'index.json');
    const stage = join(work, 'payload');
    const name = archiveNameFor(spec, version, triple);
    const archive = join(artifactDirectory, name);
    const tempArchive = join(work, name);
    const skillsSource = join(appRoot, 'skills');
    const needsStagedSkills = spec.component === 'agent-service'
        && !existsSync(join(sourceDirectory, 'skills'))
        && existsSync(skillsSource)
        && statSync(skillsSource).isDirectory();
    // The IDE payload needs the bootstrap CLI inside bin/, so it always goes through the staged
    // copy path even when --from points at an explicit release directory.
    const legacyWebManifest = spec.component === 'agent-service'
        && existsSync(join(sourceDirectory, 'dist', 'agents-web', 'RELEASE.json'));
    const useDirect = direct && !needsStagedSkills && !legacyWebManifest && spec.component !== 'ide';
    const sourceRoot = realpathSync(sourceDirectory);
    const feedPath = existsSync(feed) ? realpathSync(feed) : resolve(feed);
    if (isInside(sourceRoot, feedPath)) {
        throw new Error(`The release feed ${feed} must be outside the release directory ${sourceDirectory}.`);
    }
    let payloadDirectory;
    if (useDirect) {
        await readReleaseManifest(sourceRoot, manifestExpectation(spec, version, triple));
        checkPayloadFiles(spec.component, sourceRoot, true);
        validatePayloadLinks(sourceRoot);
        payloadDirectory = sourceRoot;
    } else {
        mkdirSync(stage, { recursive: true });
        if (spec.component === 'ide') {
            copyIdeSnapshot(sourceDirectory, stage, appRoot);
            stageIdeElectronApp(sourceDirectory, stage);
            stageIdeBin(appRoot, stage);
            if (process.platform === 'win32') {
                patchElectronIcon(stage);
                buildWindowsIdeLauncher(appRoot, join(stage, 'bin'), work);
            }
            stageIdePlugins(appRoot, stage);
            validatePayloadLinks(stage);
        } else {
            // An explicit --from payload already owns its binaries. A source build always stages fresh ones.
            const skip = direct ? null : path => relative(sourceDirectory, path) === 'native';
            copyPayload(sourceDirectory, stage, null, skip);
            if (!direct) stageNativeComponents(appRoot, stage, 'agent-service');
        }
        if (spec.component === 'agent-service') {
            stageServiceWeb(appRoot, stage);
        }
        stageServiceSkills(appRoot, spec.component, stage);
        await writeManifest(stage, manifest);
        validateManifest(await readManifest(stage), manifestExpectation(spec, version, triple));
        checkPayloadFiles(spec.component, stage, true);
        payloadDirectory = stage;
    }
    checkNativeComponents(payloadDirectory, spec.component, { required: process.env.ARKCODE_BUILD_RUST === '1' });
    const archiveOptions = useDirect ? { members: archiveMembers(payloadDirectory) } : {};
    if (spec.component === 'ide') {
        archiveOptions.dereference = false;
    }
    await archiveDirectory(payloadDirectory, tempArchive, archiveOptions);
    const sums = await writeSha256Sums(work, [tempArchive]);
    const size = statSync(tempArchive).size;
    const value = readFeedIndex(index);
    const components = {};
    for (const name of COMPONENTS) {
        if (value.components[name] !== undefined) {
            components[name] = value.components[name].slice();
        }
    }
    const versions = components[spec.component] ??= [];
    if (!versions.includes(version)) versions.push(version);
    versions.sort(compareVersions);
    const sumsPath = join(artifactDirectory, 'SHA256SUMS');
    publishFiles(work, [[tempArchive, archive], [sums.path, sumsPath]], { path: index, value: { ...value, components } });
    return { artifactDirectory, archive, size, sha256: sums.entries[0].hash, sums: sumsPath, index };
}

/**
 * Builds one component artifact, writes SHA256SUMS and merges the local feed index.
 * The agent-service and agents-web package versions must match. The IDE uses app/package.json.
 * Prerelease versions such as 0.5.0-dev.1 are accepted, because stability belongs to the formal
 * release process.
 * The function writes local artifacts alone: a formal agent release runs through
 * `npm run release:prepare` and `npm run release:publish`.
 */
export async function releaseComponent(options) {
    const {
        appRoot,
        component,
        from = null,
        feed = null,
        publish = false,
        notes = null,
        build = null
    } = options;
    const spec = releaseSpec(component);
    if (publish) {
        throw new Error('releaseComponent writes local artifacts alone. Run npm run release:prepare and then npm run release:publish for a formal agent release.');
    }
    const triple = platformTriple();
    const versions = await readVersionsForRelease(appRoot);
    const version = component === 'ide' ? versions.ide : coordinatedVersion(versions);
    const paths = packagePaths(dirname(resolve(appRoot)), component, version);
    const releaseFeed = feed ? resolve(feed) : paths.feed;
    return withPackageWork(paths, 'feed', releaseFeed, async (work, managed) => {
        const prepared = await prepareReleaseSource({ appRoot, spec, component, from, build, version, triple });
        const artifact = await writeArtifact({
            appRoot, spec, version, triple, work, managed,
            sourceDirectory: prepared.directory,
            manifest: prepared.manifest,
            feed: releaseFeed,
            direct: Boolean(from)
        });
        return {
            component: spec.component,
            version,
            source: prepared.directory,
            built: prepared.built,
            ...artifact,
            tag: `${spec.tagPrefix}${version}`,
            title: `${spec.display} ${version}`,
            notes: notes ?? `Ark Code ${spec.display} ${version}`
        };
    });
}

// ---------------------------------------------------------------------------------------------
// CLI entry
// ---------------------------------------------------------------------------------------------

function fail(message) {
    process.stderr.write(`component-release: ${message}\n`);
    process.exit(1);
}

function parseOptions(args, valueNames, booleanNames = []) {
    const values = {};
    const positional = [];
    for (let index = 0; index < args.length; index += 1) {
        const argument = args[index];
        if (!argument.startsWith('--')) {
            positional.push(argument);
            continue;
        }
        const name = argument.slice(2);
        if (booleanNames.includes(name)) {
            values[name] = true;
            continue;
        }
        if (!valueNames.includes(name)) {
            throw new Error(`Unknown option --${name}.`);
        }
        const value = args[index + 1];
        if (value === undefined || value.startsWith('--')) {
            throw new Error(`Option --${name} needs a value.`);
        }
        values[name] = value;
        index += 1;
    }
    return { values, positional };
}

function parseServiceApiList(value) {
    if (value === undefined) {
        return [1, 2];
    }
    const parts = String(value).split(',').map(part => part.trim()).filter(part => part.length > 0);
    const result = parts.map(Number);
    if (result.length === 0 || result.some(entry => !Number.isInteger(entry) || entry < 1)) {
        throw new Error(`--requires-service-api needs whole numbers from 1, and got ${JSON.stringify(value)}.`);
    }
    return result;
}

async function runManifestCommand(args) {
    const { values, positional } = parseOptions(args, [
        'component', 'version', 'platform', 'architecture', 'service-api', 'requires-service-api',
        'agent-service', 'pi-core-version', 'source-commit', 'app-root', 'built-at'
    ], ['source-dirty']);
    const directory = positional[0];
    const component = values.component;
    const version = values.version;
    if (!directory) {
        throw new Error('manifest needs a release directory.');
    }
    if (!component || !version) {
        throw new Error('manifest needs --component and --version.');
    }
    validateVersion(version);
    const host = platformTriple();
    const manifest = {
        schemaVersion: 1,
        component,
        version,
        builtAt: values['built-at'] ?? new Date().toISOString(),
        platform: values.platform ?? host.platform,
        architecture: values.architecture ?? host.architecture,
        provides: {},
        requires: {}
    };
    if (component === 'agent-service') {
        const git = gitState(values['app-root'] ?? process.cwd());
        manifest.provides = { serviceApi: Number(values['service-api'] ?? 2) };
        manifest.piCoreVersion = values['pi-core-version'] ?? 'unknown';
        manifest.sourceCommit = values['source-commit'] ?? git.commit ?? 'unknown';
        manifest.sourceDirty = values['source-dirty'] === true || (values['source-commit'] === undefined && git.dirty);
    } else {
        manifest.requires = {
            serviceApi: parseServiceApiList(values['requires-service-api']),
            agentService: values['agent-service'] ?? agentServiceRange(version)
        };
    }
    const path = await writeManifest(directory, manifest);
    process.stdout.write(`${path}\n`);
}

async function runCli(args) {
    const [command, ...rest] = args;
    if (command === 'version') {
        const directory = rest[0];
        if (!directory || rest.length > 1) {
            throw new Error('Usage: component-release.mjs version <packageDir>');
        }
        process.stdout.write(`${await readPackageVersion(directory)}\n`);
        return;
    }
    if (command === 'git-state') {
        const appRoot = rest[0];
        if (!appRoot || rest.length > 1) {
            throw new Error('Usage: component-release.mjs git-state <appRoot>');
        }
        process.stdout.write(`${JSON.stringify(gitState(appRoot), null, 2)}\n`);
        return;
    }
    if (command === 'manifest') {
        await runManifestCommand(rest);
        return;
    }
    if (command === 'archive') {
        const [sourceDirectory, targetFile] = rest;
        if (!sourceDirectory || !targetFile || rest.length > 2) {
            throw new Error('Usage: component-release.mjs archive <sourceDir> <targetFile>');
        }
        process.stdout.write(`${await archiveDirectory(sourceDirectory, targetFile)}\n`);
        return;
    }
    if (command === 'sha256sums') {
        const [directory, ...files] = rest;
        if (!directory || files.length === 0) {
            throw new Error('Usage: component-release.mjs sha256sums <directory> <file...>');
        }
        const result = await writeSha256Sums(directory, files);
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        return;
    }
    throw new Error('Usage: component-release.mjs <version|git-state|manifest|archive|sha256sums> ...');
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : '';
if (invokedPath === import.meta.url) {
    try {
        await runCli(process.argv.slice(2));
    } catch (error) {
        fail(error.message);
    }
}
