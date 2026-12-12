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
 */
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
    atomicJson,
    compareVersions,
    isStableVersion,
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
        version: manifest?.version
    };
    if (manifest?.component === 'agent-web') {
        expectation.platform = 'any';
        expectation.architecture = 'any';
    } else {
        expectation.platform = manifest?.platform;
        expectation.architecture = manifest?.architecture;
    }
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

/**
 * Archives the contents of sourceDir at the archive root.
 * Windows uses PowerShell Compress-Archive; other platforms use tar -czf.
 */
export async function archiveDirectory(sourceDir, targetFile) {
    const source = resolve(sourceDir);
    if (!existsSync(source)) {
        throw new Error(`Cannot archive missing directory: ${source}`);
    }
    const target = resolve(targetFile);
    await mkdir(dirname(target), { recursive: true });
    let result;
    if (process.platform === 'win32') {
        const literal = value => `'${String(value).replaceAll("'", "''")}'`;
        const script = `$ErrorActionPreference = 'Stop'; Compress-Archive -Path ${literal(join(source, '*'))} -DestinationPath ${literal(target)} -Force`;
        result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
            encoding: 'utf8',
            timeout: 120000,
            windowsHide: true
        });
    } else {
        result = spawnSync('tar', ['-czf', target, '-C', source, '.'], {
            encoding: 'utf8',
            timeout: 120000
        });
    }
    if (result.error) {
        throw new Error(`Cannot create ${target}: ${result.error.message}`);
    }
    if (result.status !== 0) {
        const detail = (result.stderr || result.stdout || '').trim();
        throw new Error(`Cannot create ${target}: archive command exited with ${result.status}${detail ? `: ${detail}` : ''}`);
    }
    if (!existsSync(target)) {
        throw new Error(`Archive command reported success but ${target} does not exist.`);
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
        archivePrefix: 'arckode-service',
        platformArchive: true
    },
    web: {
        component: 'agent-web',
        display: 'agent-web',
        directory: 'agent-web',
        packageDirectory: 'packages/agents-web',
        buildScript: 'build:agents-web',
        tagPrefix: 'web-',
        archivePrefix: 'arckode-web',
        platformArchive: false
    },
    ide: {
        component: 'ide',
        display: 'ide',
        directory: 'ide',
        packageDirectory: null,
        buildScript: null,
        tagPrefix: 'ide-',
        archivePrefix: 'arckode-ide',
        platformArchive: true
    }
});

function releaseSpec(component) {
    const spec = RELEASE_SPECS[component];
    if (!spec) {
        throw new Error(`Unknown release component ${JSON.stringify(component)}. Use service, web or ide.`);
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

function coordinatedVersion(versions) {
    const entries = Object.entries(versions);
    const unique = new Set(entries.map(([, version]) => version));
    if (unique.size !== 1) {
        throw new Error(`release needs one coordinated version for ${entries.map(([name]) => name).join(', ')}, and found ${entries.map(([name, version]) => `${name} ${version}`).join(', ')}. Run finish to align the component versions.`);
    }
    return entries[0][1];
}

function requireStableVersion(version, allowPrerelease) {
    if (!allowPrerelease && !isStableVersion(version)) {
        throw new Error(`release requires a stable SemVer version, and ${version} has a prerelease suffix. Set ARKCODE_RELEASE_ALLOW_PRERELEASE=1 to release it.`);
    }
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

function checkPayloadFiles(component, directory, requireManifestFile = true) {
    if (component === 'agent-service') {
        requireFile(join(directory, 'dist', 'index.js'), 'Service entry');
        requireFile(join(directory, 'package.json'), 'Service package');
        requireDirectory(join(directory, 'node_modules'), 'Service node_modules');
    } else if (component === 'agent-web') {
        requireFile(join(directory, 'index.html'), 'Web entry');
        requireDirectory(join(directory, 'assets'), 'Web assets');
    } else if (component === 'ide') {
        requireFile(join(directory, 'lib', 'backend', 'electron-main.js'), 'IDE main entry');
        requireFile(join(directory, 'package.json'), 'IDE package');
        requireDirectory(join(directory, 'node_modules', 'electron'), 'IDE Electron runtime');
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
    const expectation = { component: spec.component, version };
    if (spec.component !== 'agent-web') {
        expectation.platform = triple.platform;
        expectation.architecture = triple.architecture;
    }
    return expectation;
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

function buildServiceManifest(appRoot, version, triple, serviceApi = 1) {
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

function buildWebManifest(version) {
    return {
        schemaVersion: 1,
        component: 'agent-web',
        version,
        builtAt: new Date().toISOString(),
        platform: 'any',
        architecture: 'any',
        provides: {},
        requires: {
            serviceApi: [1],
            agentService: agentServiceRange(version)
        }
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
            serviceApi: [1],
            agentService: agentServiceRange(version)
        }
    };
}

function ideVersionsRoot(appRoot) {
    return basename(appRoot).toLowerCase() === 'app' ? join(dirname(appRoot), 'versions') : join(appRoot, 'versions');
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
    if (typeof build !== 'function') {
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
        checkPayloadFiles(spec.component, directory, false);
        let manifest = buildServiceManifest(appRoot, version, triple);
        const existing = join(directory, 'RELEASE.json');
        if (existsSync(existing)) {
            manifest = await readReleaseManifest(directory, manifestExpectation(spec, version, triple));
        }
        return { directory, manifest, built: true };
    }
    if (spec.component === 'agent-web') {
        await build(spec.buildScript);
        const directory = join(appRoot, 'lib', 'agents-web');
        requireDirectory(directory, 'Web build directory');
        checkPayloadFiles(spec.component, directory, false);
        let manifest = buildWebManifest(version);
        if (existsSync(join(directory, 'RELEASE.json'))) {
            manifest = await readReleaseManifest(directory, manifestExpectation(spec, version, triple));
        }
        return { directory, manifest, built: true };
    }
    const versionsRoot = ideVersionsRoot(appRoot);
    const indexPath = join(versionsRoot, 'index.json');
    let index;
    try {
        index = JSON.parse(await readFile(indexPath, 'utf8'));
    } catch (error) {
        throw new Error(`Cannot read the IDE version index ${indexPath}: ${error.message}`);
    }
    const latest = index?.roles?.latest;
    if (typeof latest !== 'string' || latest.length === 0) {
        throw new Error(`The IDE version index ${indexPath} has no latest role. Run finish to build a snapshot.`);
    }
    if (latest !== version) {
        throw new Error(`The latest IDE snapshot is ${latest}, and the coordinated version is ${version}. Run finish to build the ${version} snapshot.`);
    }
    const directory = join(versionsRoot, latest);
    requireDirectory(directory, 'IDE snapshot');
    checkPayloadFiles(spec.component, directory, true);
    const manifest = await readReleaseManifest(directory, manifestExpectation(spec, version, triple));
    return { directory, manifest, built: false };
}

function isInside(root, candidate) {
    const normalize = value => (process.platform === 'win32' ? value.toLowerCase() : value);
    const path = relative(normalize(root), normalize(candidate));
    return path === '' || (!path.startsWith('..') && !isAbsolute(path));
}

function copyPayload(source, target) {
    const root = realpathSync(source);
    mkdirSync(target, { recursive: true });
    cpSync(source, target, {
        recursive: true,
        dereference: true,
        force: true,
        filter: (path) => {
            const name = basename(path);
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
                if (!isInside(root, real)) {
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

function moveStageToRecycle(stage, appRoot) {
    if (!existsSync(stage)) {
        return null;
    }
    const workspaceRoot = basename(appRoot).toLowerCase() === 'app' ? dirname(appRoot) : appRoot;
    const recycleRoot = join(workspaceRoot, '.recycle_bin');
    try {
        mkdirSync(recycleRoot, { recursive: true });
        const target = join(recycleRoot, `release-stage-${basename(stage)}`);
        renameSync(stage, target);
        return target;
    } catch {
        return null;
    }
}

function archiveNameFor(spec, version, triple) {
    const extension = process.platform === 'win32' ? '.zip' : '.tar.gz';
    if (spec.platformArchive) {
        return `${spec.archivePrefix}-${version}-${triple.platform}-${triple.architecture}${extension}`;
    }
    return `${spec.archivePrefix}-${version}${extension}`;
}

async function mergeFeedIndex(feed, component, version) {
    // One feed index lists every component. The service and web readers ignore the ide entry and
    // the desktop launcher reads it; the release stays a single, coordinated feed.
    const directory = feed;
    const indexPath = join(directory, 'index.json');
    let index = { schemaVersion: 1, components: {} };
    if (existsSync(indexPath)) {
        try {
            index = JSON.parse(await readFile(indexPath, 'utf8'));
        } catch (error) {
            throw new Error(`Cannot read the feed index ${indexPath}: ${error.message}`);
        }
        if (index?.schemaVersion !== 1) {
            throw new Error(`The feed index ${indexPath} schemaVersion must be 1, and got ${JSON.stringify(index?.schemaVersion)}.`);
        }
        if (!index.components || typeof index.components !== 'object' || Array.isArray(index.components)) {
            throw new Error(`The feed index ${indexPath} components must be an object.`);
        }
    }
    const versions = Array.isArray(index.components[component]) ? index.components[component].slice() : [];
    for (const entry of versions) {
        validateVersion(entry);
    }
    if (!versions.includes(version)) {
        versions.push(version);
    }
    versions.sort(compareVersions);
    index.components[component] = versions;
    await mkdir(directory, { recursive: true });
    await atomicJson(indexPath, index);
    return indexPath;
}

async function writeArtifact({ appRoot, spec, version, sourceDirectory, manifest, feed, triple }) {
    const artifactDirectory = join(feed, spec.directory, version);
    const stage = join(feed, '.staging', `${spec.directory}-${version}-${process.pid}-${Date.now()}`);
    try {
        const sourceRoot = realpathSync(sourceDirectory);
        const feedPath = existsSync(feed) ? realpathSync(feed) : resolve(feed);
        if (isInside(sourceRoot, feedPath)) {
            throw new Error(`The release feed ${feed} must be outside the release directory ${sourceDirectory}.`);
        }
        mkdirSync(stage, { recursive: true });
        copyPayload(sourceDirectory, stage);
        await writeManifest(stage, manifest);
        validateManifest(await readManifest(stage), manifestExpectation(spec, version, triple));
        checkPayloadFiles(spec.component, stage, true);
        mkdirSync(artifactDirectory, { recursive: true });
        const archive = join(artifactDirectory, archiveNameFor(spec, version, triple));
        await archiveDirectory(stage, archive);
        const hash = await sha256File(archive);
        const sums = await writeSha256Sums(artifactDirectory, [archive]);
        const index = await mergeFeedIndex(feed, spec.component, version);
        return {
            artifactDirectory,
            archive,
            size: statSync(archive).size,
            sha256: hash,
            sums: sums.path,
            index
        };
    } finally {
        moveStageToRecycle(stage, appRoot);
    }
}

function runPublishCommand(command, args, { appRoot = null, timeout = 120000 } = {}) {
    return spawnSync(command, args, {
        cwd: appRoot ?? undefined,
        encoding: 'utf8',
        timeout,
        windowsHide: true,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' }
    });
}

function commandFailure(result) {
    return (result.stderr || result.stdout || result.error?.message || '').trim();
}

function assertCleanGit(appRoot) {
    const result = runPublishCommand('git', ['-C', appRoot, 'status', '--porcelain'], { timeout: 30000 });
    if (result.error) {
        throw new Error(`publish step status failed: ${result.error.message}`);
    }
    if (result.status !== 0) {
        throw new Error(`publish step status failed: ${commandFailure(result)}`);
    }
    if (result.stdout.trim().length > 0) {
        throw new Error(`publish requires a clean git status in ${appRoot}. Commit or stash the changes, or run with --no-publish.`);
    }
}

function assertTagAbsent(appRoot, tag) {
    const result = runPublishCommand('git', ['-C', appRoot, 'rev-parse', '-q', '--verify', `refs/tags/${tag}`], { timeout: 30000 });
    if (result.error) {
        throw new Error(`publish step tag failed: ${result.error.message}`);
    }
    if (result.status === 0) {
        throw new Error(`publish step tag failed: the tag ${tag} already exists.`);
    }
}

function assertGhAvailable() {
    const result = runPublishCommand('gh', ['--version'], { timeout: 30000 });
    if (result.error || result.status !== 0) {
        const detail = commandFailure(result);
        throw new Error(`publish step release failed: the GitHub CLI (gh) is not available${detail ? `: ${detail}` : ''}. Install gh and sign in, or run with --no-publish.`);
    }
}

function publishRelease({ appRoot, spec, version, archive, sums, notes }) {
    const tag = `${spec.tagPrefix}${version}`;
    const title = `${spec.display} ${version}`;
    assertCleanGit(appRoot);
    assertTagAbsent(appRoot, tag);
    assertGhAvailable();
    const tagged = runPublishCommand('git', ['-C', appRoot, 'tag', tag], { timeout: 30000 });
    if (tagged.error || tagged.status !== 0) {
        throw new Error(`publish step tag failed for ${tag}: ${commandFailure(tagged)}`);
    }
    const pushed = runPublishCommand('git', ['-C', appRoot, 'push', 'origin', tag], { timeout: 120000 });
    if (pushed.error || pushed.status !== 0) {
        throw new Error(`publish step push failed for ${tag}: ${commandFailure(pushed)}`);
    }
    const created = runPublishCommand('gh', [
        'release', 'create', tag,
        '--title', title,
        '--notes', notes,
        archive, sums
    ], { appRoot, timeout: 300000 });
    if (created.error || created.status !== 0) {
        throw new Error(`publish step release failed for ${tag}: ${commandFailure(created)}`);
    }
    return { tag, title, published: true, steps: ['tag', 'push', 'release'] };
}

/**
 * Builds one component artifact and optionally publishes it.
 * The coordinated version comes from the three package.json files; a release is rejected when they
 * differ. With --from the release directory package.json and RELEASE.json must match that version.
 */
export async function releaseComponent(options) {
    const {
        appRoot,
        component,
        from = null,
        feed = null,
        publish = true,
        notes = null,
        allowPrerelease = false,
        build = null
    } = options;
    const spec = releaseSpec(component);
    const releaseFeed = feed ? resolve(feed) : resolve(appRoot, '..', 'data', 'releases');
    const triple = platformTriple();
    const versions = await readVersionsForRelease(appRoot);
    const version = coordinatedVersion(versions);
    requireStableVersion(version, allowPrerelease);
    if (publish) {
        assertCleanGit(appRoot);
    }
    const prepared = await prepareReleaseSource({ appRoot, spec, component, from, build, version, triple });
    const artifact = await writeArtifact({
        appRoot,
        spec,
        version,
        sourceDirectory: prepared.directory,
        manifest: prepared.manifest,
        feed: releaseFeed,
        triple
    });
    const tag = `${spec.tagPrefix}${version}`;
    const title = `${spec.display} ${version}`;
    const result = {
        component: spec.component,
        version,
        source: prepared.directory,
        built: prepared.built,
        ...artifact,
        tag,
        title,
        published: false,
        wouldPublish: true,
        notes: notes ?? `Ark Code ${spec.display} ${version}`
    };
    if (publish) {
        const published = publishRelease({
            appRoot,
            spec,
            version,
            archive: artifact.archive,
            sums: artifact.sums,
            notes: result.notes
        });
        Object.assign(result, published, { wouldPublish: false });
    }
    return result;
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
        return [1];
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
        platform: values.platform ?? (component === 'agent-web' ? 'any' : host.platform),
        architecture: values.architecture ?? (component === 'agent-web' ? 'any' : host.architecture),
        provides: {},
        requires: {}
    };
    if (component === 'agent-service') {
        const git = gitState(values['app-root'] ?? process.cwd());
        manifest.provides = { serviceApi: Number(values['service-api'] ?? 1) };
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
