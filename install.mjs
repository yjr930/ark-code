#!/usr/bin/env node
/**
 * Installs an extracted Ark Code release into a service prefix.
 *
 * Two release layouts are supported, selected by the component in <releaseRoot>/RELEASE.json:
 *
 *   - agent-service: the extracted agent-service release root holds the service payload (dist/,
 *     node_modules/, package.json, scripts/setup.mjs, RELEASE.json and, when the archive carries
 *     it, skills/), the Web UI build (dist/agents-web/ with index.html, arkcode.svg, assets/ and
 *     its RELEASE.json), the stable bootstrap CLI (bin/arkcode.mjs, bin/platform.mjs and
 *     bin/arkcode-ide.mjs) and this installer. When <releaseRoot>/ide holds an IDE payload, the
 *     same run also stages and registers the ide component.
 *   - ide: the extracted arkcode-ide release root holds package.json, RELEASE.json, lib/, plugins/,
 *     node_modules/ and the bootstrap CLI in bin/. Windows IDE payloads include bin/arkcode-ide.exe.
 *
 * The installer:
 *
 *   1. reads the release manifests and checks the version, the serviceApi, the platform and the
 *      host Node version;
 *   2. stages the service payload into <prefix>/releases/agent-service/<version>, the Web payload
 *      into the agent-web release directory and the IDE payload into <prefix>/releases/ide/<version>;
 *   3. copies the bootstrap CLI into <prefix>/bin and writes the arkcode and arkcode-ide launchers;
 *   4. creates the user-level launch entry for the IDE (a macOS application bundle or a Windows
 *      Start Menu shortcut);
 *   5. writes <prefix>/components.json and <ARKCODE_HOME>/install.json, merging existing component
 *      entries.
 *
 * Daily use is `<prefix>/bin/arkcode setup|start|stop|status|logs|restart`. The installer never
 * starts the service and never deletes an older release directory.
 *
 * CLI (run from the extracted release root):
 *   node install.mjs [--prefix <path>] [--bin-dir <dir>] [--no-link] [--force] [--no-system-entry]
 *
 * install.sh, install.ps1 and install.cmd forward their own directory to this module.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync } from 'node:fs';
import { chmod, copyFile, cp, lstat, mkdir, readFile, readdir, readlink, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    checkRequiredFiles,
    componentReleaseDir,
    copyWindowsIdeLauncher,
    createCommandShim,
    platformTriple,
    readComponents,
    readInstallRecord,
    readManifest,
    SCHEMA_VERSION,
    stageReleasePayload,
    WINDOWS_IDE_LAUNCHER,
    writeCommandWrapper,
    writeComponents,
    writeInstallRecord
} from './bin/platform.mjs';

const releaseRoot = dirname(fileURLToPath(import.meta.url));
const minimumNode = '22.19.0';

/** Service archive entries that make up the service release payload. */
const servicePayloadEntries = ['dist', 'node_modules', 'package.json', 'RELEASE.json'];
/**
 * Service archive entries copied only when the archive carries them.
 * The service reads its builtin skills from `<release>/skills`, so the skill travels with the
 * service release. A source tree without an `app/skills` directory installs without it.
 */
const optionalServicePayloadEntries = ['skills'];
/** agent-web entries copied from dist/agents-web into the Web release payload. */
const webPayloadEntries = ['index.html', 'arkcode.svg', 'assets', 'RELEASE.json'];
/** Bootstrap files copied from bin/ into <prefix>/bin. */
const bootstrapFiles = ['arkcode.mjs', 'platform.mjs', 'arkcode-ide.mjs'];
/** Files an agent-service installer needs before it can stage anything. */
const serviceRequiredEntries = [
    'RELEASE.json',
    'package.json',
    'dist/index.js',
    'dist/agents-web/index.html',
    'dist/agents-web/arkcode.svg',
    'dist/agents-web/assets',
    'dist/agents-web/RELEASE.json',
    'scripts/setup.mjs',
    'node_modules',
    'bin/arkcode.mjs',
    'bin/platform.mjs',
    'bin/arkcode-ide.mjs'
];
/** Files an extracted arkcode-ide release root needs before it can stage anything. */
const ideRequiredEntries = [
    'RELEASE.json',
    'package.json',
    'node_modules',
    'lib/backend/electron-main.js',
    'lib/backend/start.js',
    'plugins',
    'bin/arkcode.mjs',
    'bin/platform.mjs',
    'bin/arkcode-ide.mjs'
];

const usageLine = 'Usage: install.sh [options] on Linux and macOS, or install.ps1 [options] on Windows.';
const usageText = `Usage:
  install.sh [--prefix <path>] [--bin-dir <dir>] [--no-link] [--force] [--no-system-entry]   Linux and macOS
  install.ps1 [--prefix <path>] [--bin-dir <dir>] [--no-link] [--force] [--no-system-entry]  Windows PowerShell
  install.cmd [--prefix <path>] [--bin-dir <dir>] [--no-link] [--force] [--no-system-entry]  Windows Command Prompt`;

const helpText = `Ark Code install

Installs an extracted agent-service or ide release into a service prefix. An agent-service archive
carries the agent-service and agent-web payloads, and may also carry an ide payload in ide/.

${usageText}

Options:
  --prefix <path>   Install prefix. Default: $HOME/.local/share/arkcode on Unix and
                    %LOCALAPPDATA%\\ArkCode on Windows.
  --bin-dir <dir>   Also link arkcode and arkcode-ide into this directory, which is expected to be
                    on PATH. The directory is created when it does not exist.
  --no-link         Skip the --bin-dir entries. Passing it together with --bin-dir is an error.
  --force           Replace a --bin-dir entry that does not belong to Ark Code.
  --no-system-entry Skip creating the user-level IDE launch entry (a macOS application bundle or a
                    Windows Start Menu shortcut).
  --help            Print this help.

Files:
  <prefix>/bin/arkcode, <prefix>/bin/arkcode-ide   Launchers on Unix
  <prefix>/bin/arkcode.cmd, <prefix>/bin/arkcode-ide.exe   Launchers on Windows with the IDE
  <prefix>/bin/arkcode.mjs, platform.mjs, arkcode-ide.mjs
  <prefix>/releases/agent-service/<version>
  <prefix>/releases/agents-web/<version>
  <prefix>/releases/ide/<version>
  <prefix>/components.json
  <ARKCODE_HOME>/install.json
`;

function fail(message) {
    throw new Error(message);
}

/** Parses the installer arguments. An unknown argument is an error, so typos cannot silently pass. */
function parseArguments(argv) {
    const options = { prefix: null, binDir: null, noLink: false, force: false, systemEntry: true, help: false };
    for (let index = 0; index < argv.length; index += 1) {
        const argument = argv[index];
        if (argument === '--help' || argument === '-h') {
            options.help = true;
            continue;
        }
        if (argument === '--no-link') {
            options.noLink = true;
            continue;
        }
        if (argument === '--force') {
            options.force = true;
            continue;
        }
        if (argument === '--no-system-entry') {
            options.systemEntry = false;
            continue;
        }
        if (argument === '--prefix' || argument.startsWith('--prefix=')) {
            const inline = argument.startsWith('--prefix=') ? argument.slice('--prefix='.length) : null;
            const value = inline ?? argv[index + 1];
            if (inline === null) {
                index += 1;
            }
            if (value === undefined || value.length === 0 || value.startsWith('--')) {
                fail(`--prefix needs a directory path. ${usageLine}`);
            }
            options.prefix = value;
            continue;
        }
        if (argument === '--bin-dir' || argument.startsWith('--bin-dir=')) {
            const inline = argument.startsWith('--bin-dir=') ? argument.slice('--bin-dir='.length) : null;
            const value = inline ?? argv[index + 1];
            if (inline === null) {
                index += 1;
            }
            if (value === undefined || value.length === 0 || value.startsWith('--')) {
                fail(`--bin-dir needs a directory path. ${usageLine}`);
            }
            options.binDir = value;
            continue;
        }
        fail(`Unknown argument: ${argument}. ${usageLine}`);
    }
    if (options.binDir !== null && options.noLink) {
        fail('--bin-dir and --no-link cannot be combined. Pass --bin-dir to link the commands, or --no-link to skip linking.');
    }
    return options;
}

/** Parses the numeric parts of a version string, so prerelease text does not break the comparison. */
function versionParts(value) {
    return String(value).split('.').map(part => Number.parseInt(part, 10) || 0);
}

function compareVersions(left, right) {
    const a = versionParts(left);
    const b = versionParts(right);
    for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
        const difference = (a[index] ?? 0) - (b[index] ?? 0);
        if (difference !== 0) {
            return difference < 0 ? -1 : 1;
        }
    }
    return 0;
}

/** Requires the host Node version. The current version and its path are part of the error. */
function assertNodeVersion() {
    const current = process.versions.node;
    if (compareVersions(current, minimumNode) < 0) {
        fail(`Ark Code needs Node ${minimumNode} or newer, and this process is Node ${current} (${process.execPath}). Install a newer Node and run the installer again.`);
    }
}

/** Default install prefix: $HOME/.local/share/arkcode on Unix and %LOCALAPPDATA%\\ArkCode on Windows. */
function defaultPrefix(platform = process.platform, env = process.env, homeDirectory = homedir()) {
    if (platform === 'win32') {
        const localAppData = typeof env.LOCALAPPDATA === 'string' && env.LOCALAPPDATA.trim() ? env.LOCALAPPDATA.trim() : join(homeDirectory, 'AppData', 'Local');
        return resolve(localAppData, 'ArkCode');
    }
    return resolve(homeDirectory, '.local', 'share', 'arkcode');
}

function arkcodeHome() {
    const configured = typeof process.env.ARKCODE_HOME === 'string' ? process.env.ARKCODE_HOME.trim() : '';
    return resolve(configured || join(homedir(), '.arkcode'));
}

/** Requires the listed entries under rootDirectory and reports every missing entry. */
function assertEntries(rootDirectory, entries, label) {
    const missing = entries.filter(entry => !existsSync(join(rootDirectory, entry)));
    if (missing.length > 0) {
        fail(`${label}: this directory has no ${missing.join(', ')}.`);
    }
}

async function readDirectoryManifest(directory, label) {
    try {
        return await readManifest(directory);
    } catch (error) {
        fail(`${label}: ${error.message}`);
    }
}

function hostTriple() {
    try {
        return platformTriple();
    } catch (error) {
        fail(`This host cannot run Ark Code: ${error.message}`);
    }
}

function assertManifestHost(manifest, triple, label) {
    if (manifest.platform !== triple.platform || manifest.architecture !== triple.architecture) {
        const archive = label === 'ide'
            ? `arkcode-ide-${manifest.version}-${triple.name}`
            : `arkcode-service-${manifest.version}-${triple.name}`;
        fail(`This archive targets ${manifest.platform}-${manifest.architecture}, and this host is ${triple.name}. Download the ${archive} archive.`);
    }
}

/**
 * Reads and checks the release manifests for the layout at the release root.
 * An agent-service root also carries the Web manifest and may carry an IDE manifest in ide/.
 */
async function readAndCheckManifests() {
    const root = await readDirectoryManifest(releaseRoot, 'The archive root is not a valid Ark Code release');
    if (root.component === 'agent-web') {
        fail('The archive root RELEASE.json declares agent-web, which installs only together with an agent-service release.');
    }
    const triple = hostTriple();
    if (root.component === 'ide') {
        assertEntries(releaseRoot, ideRequiredEntries, 'Run the installer from the extracted arkcode-ide release root');
        assertManifestHost(root, triple, 'ide');
        return { kind: 'ide', ide: root, triple };
    }
    if (root.component !== 'agent-service') {
        fail(`The archive root RELEASE.json declares ${root.component}; an agent-service or ide release is required.`);
    }
    assertEntries(releaseRoot, serviceRequiredEntries, 'Run the installer from the extracted release root');
    const web = await readDirectoryManifest(join(releaseRoot, 'dist', 'agents-web'), 'The archive has no agent-web release manifest');
    if (web.component !== 'agent-web') {
        fail(`dist/agents-web/RELEASE.json declares ${web.component}; an agent-web release is required.`);
    }
    if (root.version !== web.version) {
        fail(`The service version ${root.version} and the Web version ${web.version} must match. Download the archive again.`);
    }
    const serviceApi = root.provides?.serviceApi;
    if (!Number.isInteger(serviceApi) || serviceApi < 1) {
        fail(`RELEASE.json provides.serviceApi must be a whole number from 1, and got ${JSON.stringify(serviceApi)}.`);
    }
    assertManifestHost(root, triple, 'agent-service');
    let ide = null;
    const ideDirectory = join(releaseRoot, 'ide');
    let ideInfo = null;
    try {
        ideInfo = await lstat(ideDirectory);
    } catch (error) {
        if (error.code !== 'ENOENT') {
            fail(`Cannot inspect ${ideDirectory}: ${error.message}`);
        }
    }
    if (ideInfo) {
        if (!ideInfo.isDirectory()) {
            fail(`The release root ide entry ${ideDirectory} is not a directory.`);
        }
        ide = await readDirectoryManifest(ideDirectory, 'The combined release ide directory has no IDE release manifest');
        if (ide.component !== 'ide') {
            fail(`ide/RELEASE.json declares ${ide.component}; an ide release is required.`);
        }
        assertManifestHost(ide, triple, 'ide');
    }
    return { kind: 'service', service: root, web, serviceApi, triple, ide };
}

/** Copies one payload entry, following symbolic links so the staged release holds real files. */
async function copyPayloadEntry(source, destination) {
    if (!existsSync(source)) {
        fail(`The release archive is missing ${source}.`);
    }
    await cp(source, destination, { recursive: true, force: true, dereference: true });
}

/** Copies a payload tree and keeps symbolic links as links with their original target text. */
async function copyPayloadTreePreservingSymlinks(source, destination) {
    const info = await lstat(source);
    if (info.isSymbolicLink()) {
        const target = await readlink(source);
        let type = 'file';
        if (process.platform === 'win32') {
            const targetInfo = await lstat(resolve(dirname(source), target));
            if (targetInfo.isDirectory()) {
                type = isAbsolute(target) ? 'junction' : 'dir';
            }
        }
        await symlink(target, destination, type);
        return;
    }
    if (info.isDirectory()) {
        await mkdir(destination, { recursive: true });
        for (const name of await readdir(source)) {
            await copyPayloadTreePreservingSymlinks(join(source, name), join(destination, name));
        }
        await chmod(destination, info.mode & 0o7777).catch(() => {});
        return;
    }
    if (info.isFile()) {
        await copyFile(source, destination);
        await chmod(destination, info.mode & 0o7777).catch(() => {});
        return;
    }
    fail(`The release archive contains an unsupported entry at ${source}.`);
}

/** Identity of a release payload, used to decide whether a release directory can be reused. */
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

/** Returns true when the release directory already holds this payload and its runtime files. */
async function releaseIsStaged(directory, component, manifest) {
    if (!existsSync(directory)) {
        return false;
    }
    let existing;
    try {
        existing = await readManifest(directory);
        await checkRequiredFiles(component, directory);
    } catch {
        return false;
    }
    if (component === 'agent-service' && !existsSync(join(directory, 'scripts', 'setup.mjs'))) {
        return false;
    }
    return manifestIdentity(existing) === manifestIdentity(manifest);
}

/**
 * Stages one component payload.
 * An identical release directory is reused, so running the installer again for the same archive
 * only refreshes the registry and the launchers.
 */
async function stageComponent({ prefix, component, manifest, scratchRoot, buildPayload }) {
    const directory = componentReleaseDir(prefix, component, manifest.version);
    if (await releaseIsStaged(directory, component, manifest)) {
        return directory;
    }
    const payload = join(scratchRoot, `${component}-payload`);
    await mkdir(payload, { recursive: true });
    await buildPayload(payload);
    const staged = await stageReleasePayload({
        prefix,
        component,
        version: manifest.version,
        manifest,
        payloadPath: payload,
        tmpDir: join(scratchRoot, `stage-${component}`)
    });
    return staged.directory;
}

/** Stages the service payload into <prefix>/releases/agent-service/<version>. */
function stageServiceRelease(prefix, manifest, scratchRoot) {
    return stageComponent({
        prefix,
        component: 'agent-service',
        manifest,
        scratchRoot,
        buildPayload: async payload => {
            for (const entry of servicePayloadEntries) {
                await copyPayloadEntry(join(releaseRoot, entry), join(payload, entry));
            }
            for (const entry of optionalServicePayloadEntries) {
                if (existsSync(join(releaseRoot, entry))) {
                    await copyPayloadEntry(join(releaseRoot, entry), join(payload, entry));
                }
            }
            await mkdir(join(payload, 'scripts'), { recursive: true });
            await copyFile(join(releaseRoot, 'scripts', 'setup.mjs'), join(payload, 'scripts', 'setup.mjs'));
        }
    });
}

/** Stages the Web payload into the agent-web release directory. */
function stageWebRelease(prefix, manifest, scratchRoot) {
    return stageComponent({
        prefix,
        component: 'agent-web',
        manifest,
        scratchRoot,
        buildPayload: async payload => {
            for (const entry of webPayloadEntries) {
                await copyPayloadEntry(join(releaseRoot, 'dist', 'agents-web', entry), join(payload, entry));
            }
        }
    });
}

/** Stages the IDE payload into <prefix>/releases/ide/<version>, leaving bin/ out of the payload. */
function stageIdeRelease(prefix, manifest, scratchRoot, sourceRoot) {
    return stageComponent({
        prefix,
        component: 'ide',
        manifest,
        scratchRoot,
        buildPayload: async payload => {
            const entries = await readdir(sourceRoot, { withFileTypes: true });
            for (const entry of entries) {
                if (entry.name === 'bin') {
                    continue;
                }
                await copyPayloadTreePreservingSymlinks(join(sourceRoot, entry.name), join(payload, entry.name));
            }
        }
    });
}

/**
 * Copies the bootstrap CLI into <prefix>/bin and writes both launchers.
 * Returns the launcher paths.
 */
async function installBootstrap(prefix, ideLauncherSource) {
    const binDirectory = join(prefix, 'bin');
    await mkdir(binDirectory, { recursive: true });
    for (const file of bootstrapFiles) {
        await copyFile(join(releaseRoot, 'bin', file), join(binDirectory, file));
    }
    const arkcode = await writeCommandWrapper({ directory: binDirectory, name: 'arkcode', target: join(binDirectory, 'arkcode.mjs') });
    let ide = join(binDirectory, WINDOWS_IDE_LAUNCHER);
    if (ideLauncherSource) {
        await copyWindowsIdeLauncher(ideLauncherSource, ide);
    } else if (process.platform !== 'win32' || !lstatSync(ide, { throwIfNoEntry: false })?.isFile()) {
        // A service-only archive keeps an installed Windows launcher when available.
        ide = await writeCommandWrapper({ directory: binDirectory, name: 'arkcode-ide', target: join(binDirectory, 'arkcode-ide.mjs') });
    }
    return { binDirectory, arkcode, ide };
}

/**
 * Registry entry for one component.
 * When the version differs from the recorded version, the recorded current release becomes previous.
 * When the version stays the same, the recorded previous release stays in place.
 */
function componentEntry(existing, { version, serviceApi, current }) {
    const unchanged = existing?.version === version;
    return {
        version,
        serviceApi,
        current,
        previous: (unchanged ? existing?.previous : existing?.current) ?? null,
        installedAt: new Date().toISOString(),
        failed: null
    };
}

/**
 * Writes <prefix>/components.json, merging the installed components into the existing entries.
 * Components that this run did not install keep their recorded entries.
 */
async function writeRegistry(prefix, updates) {
    const existing = await readComponents(prefix);
    const components = { ...(existing.components ?? {}) };
    if (updates.service) {
        components['agent-service'] = componentEntry(existing.components?.['agent-service'], {
            version: updates.service.version,
            serviceApi: updates.service.serviceApi,
            current: updates.service.release
        });
    }
    if (updates.web) {
        components['agent-web'] = componentEntry(existing.components?.['agent-web'], {
            version: updates.web.version,
            serviceApi: null,
            current: updates.web.release
        });
    }
    if (updates.ide) {
        components.ide = componentEntry(existing.components?.ide, {
            version: updates.ide.version,
            serviceApi: null,
            current: updates.ide.release
        });
    }
    const now = new Date().toISOString();
    await writeComponents(prefix, {
        schemaVersion: SCHEMA_VERSION,
        servicePrefix: prefix,
        updatedAt: now,
        components,
        pending: null
    });
    return components;
}

/** Creates the optional PATH launchers in --bin-dir. */
async function installShims(binDirectory, { arkcode, ide }, force) {
    const results = [];
    for (const [name, wrapperPath] of [['arkcode', arkcode], ['arkcode-ide', ide]]) {
        if (process.platform === 'win32' && relative(dirname(wrapperPath), binDirectory) === '') {
            results.push({ path: wrapperPath, action: 'unchanged' });
            continue;
        }
        const result = await createCommandShim({
            directory: binDirectory,
            name,
            target: join(dirname(wrapperPath), `${name}.mjs`),
            wrapperPath,
            force
        });
        results.push(result);
    }
    return results;
}

function printSummary({ prefix, service, ide, bootstrap, installRecord, binDirectory, shims }) {
    // With --bin-dir the commands are on PATH, so the next steps use the bare command name.
    const linkCommand = binDirectory ? 'arkcode' : bootstrap.arkcode;
    const lines = ['Ark Code installed.'];
    if (service) {
        lines.push(`version      ${service.version} (serviceApi ${service.serviceApi})`);
    }
    lines.push(`prefix       ${prefix}`);
    if (service) {
        lines.push(`service      ${service.release}`);
        lines.push(`web          ${service.webRelease}`);
    }
    if (ide) {
        lines.push(`ide          ${ide.version}`);
        lines.push(`ide release  ${ide.release}`);
        if (ide.launcher) {
            lines.push(`ide launcher ${ide.launcher}`);
        }
    }
    lines.push(`registry     ${join(prefix, 'components.json')}`);
    lines.push(`install      ${installRecord}`);
    lines.push('commands');
    lines.push(`  ${bootstrap.arkcode}`);
    lines.push(`  ${bootstrap.ide}`);
    if (binDirectory) {
        lines.push(`bin-dir      ${binDirectory}`);
        for (const shim of shims) {
            lines.push(`  ${shim.path} (${shim.action})`);
        }
    }
    lines.push('next');
    if (service) {
        lines.push(`  ${linkCommand} setup --username <name> --password <password> --workspace <path>`);
        lines.push(`  ${linkCommand} start`);
    } else {
        lines.push(`  ${bootstrap.ide} launch`);
    }
    process.stdout.write(`${lines.join('\n')}\n`);
}

function isPathInside(parent, candidate) {
    const nested = relative(resolve(parent), resolve(candidate));
    return nested !== '' && nested !== '..' && !nested.startsWith(`..${sep}`);
}

function warn(message) {
    process.stderr.write(`install: warning: ${message}\n`);
}

/** Reads one string value from an application bundle Info.plist, or returns null. */
async function readBundlePlistValue(bundle, key) {
    const plistPath = join(bundle, 'Contents', 'Info.plist');
    let text;
    try {
        text = await readFile(plistPath, 'utf8');
    } catch {
        return null;
    }
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = new RegExp(`<key>\\s*${escaped}\\s*</key>\\s*<string>([^<]*)</string>`).exec(text);
    if (match) {
        return match[1].trim();
    }
    if (process.platform === 'darwin' && existsSync('/usr/libexec/PlistBuddy')) {
        const result = spawnSync('/usr/libexec/PlistBuddy', ['-c', `Print :${key}`, plistPath], { encoding: 'utf8' });
        if (!result.error && result.status === 0) {
            return result.stdout.trim();
        }
    }
    return null;
}

/**
 * Checks the macOS bundle path before the install changes anything.
 * Returns the bundle path, and fails when the existing path is not an Ark Code bundle.
 */
async function assertMacBundleTarget(homeDirectory) {
    const applications = join(homeDirectory, 'Applications');
    const bundle = join(applications, 'Ark Code.app');
    if (!isPathInside(applications, bundle)) {
        fail(`Refusing to manage the launcher bundle ${bundle}: it is outside ${applications}.`);
    }
    let info = null;
    try {
        info = await lstat(bundle);
    } catch (error) {
        if (error.code !== 'ENOENT') {
            fail(`Cannot inspect the launcher bundle ${bundle}: ${error.message}`);
        }
    }
    if (!info) {
        return bundle;
    }
    if (info.isSymbolicLink() || !info.isDirectory()) {
        fail(`Refusing to replace ${bundle}: the path exists and is not an Ark Code application bundle.`);
    }
    if (!existsSync(join(bundle, 'Contents', 'Info.plist'))) {
        fail(`Refusing to replace ${bundle}: it exists and has no Contents/Info.plist, so it is not an Ark Code application bundle.`);
    }
    const identifier = await readBundlePlistValue(bundle, 'CFBundleIdentifier');
    if (identifier !== 'com.arkcode.ide') {
        fail(`Refusing to replace ${bundle}: it exists and is not an Ark Code application bundle (CFBundleIdentifier is ${JSON.stringify(identifier)}).`);
    }
    const name = await readBundlePlistValue(bundle, 'CFBundleName');
    if (name !== 'Ark Code') {
        fail(`Refusing to replace ${bundle}: it exists and is not an Ark Code application bundle (CFBundleName is ${JSON.stringify(name)}).`);
    }
    return bundle;
}

function runTool(command, args) {
    const result = spawnSync(command, args, { encoding: 'utf8', timeout: 300000 });
    if (result.error) {
        return { ok: false, detail: result.error.message };
    }
    if (result.status !== 0) {
        const detail = `${result.stderr ?? ''}${result.stdout ?? ''}`.trim();
        return { ok: false, detail: detail || `exit ${result.status}` };
    }
    return { ok: true, detail: '' };
}

function runCodesign(args) {
    return runTool('/usr/bin/codesign', args);
}

function plistBuddyValue(value) {
    return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function runPlistBuddy(args) {
    const result = spawnSync('/usr/libexec/PlistBuddy', args, { encoding: 'utf8', timeout: 60000 });
    if (result.error) {
        return { ok: false, detail: result.error.message };
    }
    if (result.status !== 0) {
        const detail = `${result.stderr ?? ''}${result.stdout ?? ''}`.trim();
        return { ok: false, detail: detail || `exit ${result.status}` };
    }
    return { ok: true, detail: '', stdout: result.stdout };
}

function readPlistString(plistPath, key) {
    const result = runPlistBuddy(['-c', `Print :${key}`, plistPath]);
    return result.ok ? result.stdout.trim() : null;
}

function writePlistString(plistPath, key, value) {
    const exists = readPlistString(plistPath, key) !== null;
    const command = exists
        ? `Set :${key} ${plistBuddyValue(value)}`
        : `Add :${key} string ${plistBuddyValue(value)}`;
    const result = runPlistBuddy(['-c', command, plistPath]);
    if (!result.ok) {
        throw new Error(`PlistBuddy failed to set ${key} in ${plistPath}: ${result.detail}`);
    }
}

async function copyMacApplicationBundle(source, destination) {
    if (process.platform === 'darwin' && existsSync('/usr/bin/ditto')) {
        const result = runTool('/usr/bin/ditto', [source, destination]);
        if (result.ok) {
            return;
        }
        warn(`ditto could not copy ${source} to ${destination}: ${result.detail}; falling back to cp`);
        await rm(destination, { recursive: true, force: true }).catch(() => {});
    }
    await cp(source, destination, {
        recursive: true,
        force: true,
        dereference: false,
        verbatimSymlinks: true
    });
}

async function pathIsSymlink(path) {
    try {
        return (await lstat(path)).isSymbolicLink();
    } catch {
        return false;
    }
}

async function pathIsDirectory(path) {
    try {
        return (await lstat(path)).isDirectory();
    } catch {
        return false;
    }
}

/**
 * Restores the canonical framework symlinks when a staged release stored dereferenced copies.
 * An intact copy keeps its symlinks, so this pass changes nothing for a real Electron.app.
 */
async function repairFrameworkSymlinks(framework) {
    const versions = join(framework, 'Versions');
    if (!(await pathIsDirectory(versions))) {
        return;
    }
    const versionEntries = await readdir(versions, { withFileTypes: true });
    const actual = versionEntries.find(entry => entry.name !== 'Current' && entry.isDirectory());
    if (!actual) {
        return;
    }
    const currentPath = join(versions, 'Current');
    if (!(await pathIsSymlink(currentPath))) {
        await rm(currentPath, { recursive: true, force: true });
        await symlink(actual.name, currentPath);
    }
    const actualContents = new Set(await readdir(join(versions, actual.name)));
    for (const name of await readdir(framework)) {
        if (name === 'Versions' || !actualContents.has(name)) {
            continue;
        }
        const path = join(framework, name);
        if (await pathIsSymlink(path)) {
            continue;
        }
        await rm(path, { recursive: true, force: true });
        await symlink(`Versions/Current/${name}`, path);
    }
}

async function repairDereferencedFrameworkSymlinks(directory) {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
        const path = join(directory, entry.name);
        if (entry.name.endsWith('.framework')) {
            await repairFrameworkSymlinks(path);
        }
        if (entry.isDirectory()) {
            await repairDereferencedFrameworkSymlinks(path);
        }
    }
}

/** Sets the Ark Code identity and icon on the copied Electron bundle and keeps its signature valid. */
async function configureMacApplicationBundle(bundle) {
    const plistPath = join(bundle, 'Contents', 'Info.plist');
    if (!existsSync(plistPath)) {
        throw new Error(`The copied application bundle ${bundle} has no Contents/Info.plist.`);
    }
    let changed = false;
    const desiredValues = [
        ['CFBundleName', 'Ark Code'],
        ['CFBundleDisplayName', 'Ark Code'],
        ['CFBundleIdentifier', 'com.arkcode.ide']
    ];
    for (const [key, value] of desiredValues) {
        if (readPlistString(plistPath, key) !== value) {
            writePlistString(plistPath, key, value);
            changed = true;
        }
    }
    const resources = join(bundle, 'Contents', 'Resources');
    const currentIcon = readPlistString(plistPath, 'CFBundleIconFile');
    const iconExists = name => typeof name === 'string' && name.length > 0 && existsSync(join(resources, name));
    if (!iconExists(currentIcon)) {
        let icon = null;
        if (existsSync(join(resources, 'electron.icns'))) {
            icon = 'electron.icns';
        } else if (existsSync(join(resources, 'ArkCode.icns'))) {
            icon = 'ArkCode.icns';
        } else {
            try {
                const entries = await readdir(resources);
                const match = entries.find(name => name.toLowerCase().endsWith('.icns'));
                if (match) {
                    icon = match;
                }
            } catch {
                // A bundle without Resources keeps the existing plist value.
            }
        }
        if (icon && icon !== currentIcon) {
            writePlistString(plistPath, 'CFBundleIconFile', icon);
            changed = true;
        }
    }
    if (changed) {
        const sign = runCodesign(['--force', '--sign', '-', bundle]);
        if (!sign.ok) {
            warn(`cannot sign the application bundle ${bundle}: ${sign.detail}`);
        }
        const verify = runCodesign(['--verify', '--strict', bundle]);
        if (!verify.ok) {
            warn(`cannot verify the signature of the application bundle ${bundle}: ${verify.detail}`);
        }
        return;
    }
    const verify = runCodesign(['--verify', '--strict', bundle]);
    if (!verify.ok) {
        const sign = runCodesign(['--force', '--sign', '-', bundle]);
        if (!sign.ok) {
            warn(`cannot sign the application bundle ${bundle}: ${sign.detail}`);
        }
        const afterSign = runCodesign(['--verify', '--strict', bundle]);
        if (!afterSign.ok) {
            warn(`cannot verify the signature of the application bundle ${bundle}: ${afterSign.detail}`);
        }
    }
}

async function replaceMacApplicationBundle({ bundle, temporaryBundle }) {
    const applications = dirname(bundle);
    const previousBundle = join(applications, `.Ark Code.app.old-${process.pid}-${Date.now().toString(36)}`);
    let movedPrevious = false;
    try {
        if (existsSync(bundle)) {
            await rename(bundle, previousBundle);
            movedPrevious = true;
        }
        await rename(temporaryBundle, bundle);
    } catch (error) {
        if (movedPrevious && !existsSync(bundle)) {
            await rename(previousBundle, bundle).catch(() => {});
        }
        throw error;
    }
    if (movedPrevious) {
        await rm(previousBundle, { recursive: true, force: true, maxRetries: 3 }).catch(error => {
            warn(`cannot remove the replaced application bundle ${previousBundle}: ${error.message}`);
        });
    }
    return bundle;
}

/** Creates or updates the real Electron application bundle that launches the installed IDE. */
async function createMacBundle({ homeDirectory, prefix, version, releaseDirectory }) {
    const bundle = await assertMacBundleTarget(homeDirectory);
    const sourceBundle = join(releaseDirectory, 'node_modules', 'electron', 'dist', 'Electron.app');
    if (!existsSync(sourceBundle)) {
        warn(`cannot create the macOS application bundle ${bundle}: the IDE release has no Electron.app at ${sourceBundle}; skipping the system entry.`);
        return null;
    }
    const applications = dirname(bundle);
    await mkdir(applications, { recursive: true });
    const temporaryBundle = join(applications, `.Ark Code.tmp-${process.pid}-${Date.now().toString(36)}.app`);
    await rm(temporaryBundle, { recursive: true, force: true }).catch(() => {});
    try {
        await copyMacApplicationBundle(sourceBundle, temporaryBundle);
        await repairDereferencedFrameworkSymlinks(temporaryBundle);
        await configureMacApplicationBundle(temporaryBundle);
        const identifier = await readBundlePlistValue(temporaryBundle, 'CFBundleIdentifier');
        const name = await readBundlePlistValue(temporaryBundle, 'CFBundleName');
        if (identifier !== 'com.arkcode.ide' || name !== 'Ark Code') {
            throw new Error(`The copied application bundle ${temporaryBundle} did not record the Ark Code identity.`);
        }
        const verify = runCodesign(['--verify', '--strict', temporaryBundle]);
        if (!verify.ok) {
            throw new Error(`the copied application bundle cannot pass codesign verification: ${verify.detail}`);
        }
        return await replaceMacApplicationBundle({ bundle, temporaryBundle });
    } catch (error) {
        await rm(temporaryBundle, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
        throw error;
    }
}

function windowsLiteral(value) {
    return `'${String(value).replaceAll("'", "''")}'`;
}

/** Creates the Windows Start Menu shortcut that launches the installed IDE. */
async function createWindowsShortcut({ prefix, env = process.env, homeDirectory = homedir() }) {
    const appData = typeof env.APPDATA === 'string' && env.APPDATA.trim() ? env.APPDATA.trim() : join(homeDirectory, 'AppData', 'Roaming');
    const programs = join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs');
    const shortcut = join(programs, 'Ark Code.lnk');
    const target = join(prefix, 'bin', WINDOWS_IDE_LAUNCHER);
    await mkdir(programs, { recursive: true });
    const script = [
        "$ErrorActionPreference = 'Stop'",
        '$shell = New-Object -ComObject WScript.Shell',
        `$shortcut = $shell.CreateShortcut(${windowsLiteral(shortcut)})`,
        `$shortcut.TargetPath = ${windowsLiteral(target)}`,
        "$shortcut.Arguments = 'launch'",
        `$shortcut.WorkingDirectory = ${windowsLiteral(prefix)}`,
        `$shortcut.IconLocation = ${windowsLiteral(`${target},0`)}`,
        '$shortcut.Save()'
    ].join('\n');
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
        encoding: 'utf8',
        timeout: 120000,
        windowsHide: true
    });
    if (result.error || result.status !== 0) {
        const detail = result.error ? result.error.message : `${result.stderr ?? ''}${result.stdout ?? ''}`.trim() || `exit ${result.status}`;
        warn(`cannot create the Start Menu shortcut ${shortcut}: ${detail}`);
        return null;
    }
    return shortcut;
}

async function installIdeSystemEntry({ platform = process.platform, homeDirectory = homedir(), prefix, version, releaseDirectory }) {
    if (platform === 'darwin') {
        return await createMacBundle({ homeDirectory, prefix, version, releaseDirectory });
    }
    if (platform === 'win32') {
        return await createWindowsShortcut({ prefix, env: process.env, homeDirectory });
    }
    return null;
}

/** Ensures the prefix is a directory and returns the scratch directory for staging. */
async function preparePrefix(prefix) {
    let existing = null;
    try {
        existing = await lstat(prefix);
    } catch (error) {
        if (error.code !== 'ENOENT') {
            fail(`Cannot inspect the install prefix ${prefix}: ${error.message}`);
        }
    }
    if (existing && !existing.isDirectory()) {
        fail(`The install prefix ${prefix} exists and is not a directory.`);
    }
    const scratchRoot = join(prefix, '.tmp', `install-${process.pid}-${Date.now().toString(36)}`);
    await mkdir(scratchRoot, { recursive: true });
    return scratchRoot;
}

async function install(options) {
    const prefix = resolve(options.prefix ?? defaultPrefix());
    const binDirectory = options.binDir === null ? null : resolve(options.binDir);
    const home = arkcodeHome();
    const manifests = await readAndCheckManifests();
    const ideManifest = manifests.ide ?? null;
    const ideSourceRoot = manifests.kind === 'ide' ? releaseRoot : join(releaseRoot, 'ide');
    const ideLauncherSource = ideManifest && process.platform === 'win32' ? join(ideSourceRoot, 'bin', WINDOWS_IDE_LAUNCHER) : null;
    if (ideLauncherSource && !lstatSync(ideLauncherSource, { throwIfNoEntry: false })?.isFile()) {
        fail(`The Windows IDE release requires a regular file at ${ideLauncherSource}.`);
    }
    const systemEntryPlatform = process.platform === 'darwin' || process.platform === 'win32';
    const createSystemEntry = options.systemEntry && systemEntryPlatform && ideManifest !== null;
    if (createSystemEntry && process.platform === 'darwin') {
        await assertMacBundleTarget(homedir());
    }
    // The IDE root belongs to the desktop launcher install. Keep a recorded value when it exists.
    const existingRecord = await readInstallRecord(home);
    const scratchRoot = await preparePrefix(prefix);
    try {
        if (manifests.kind === 'service') {
            // Stage both components before the registry changes, so a failed stage leaves the
            // installed prefix untouched.
            const serviceRelease = await stageServiceRelease(prefix, manifests.service, scratchRoot);
            const webRelease = await stageWebRelease(prefix, manifests.web, scratchRoot);
            const ideRelease = manifests.ide
                ? await stageIdeRelease(prefix, manifests.ide, scratchRoot, ideSourceRoot)
                : null;
            const bootstrap = await installBootstrap(prefix, ideLauncherSource);
            const shims = binDirectory === null ? [] : await installShims(binDirectory, bootstrap, options.force);
            const launcher = ideRelease && createSystemEntry
                ? await installIdeSystemEntry({
                    platform: process.platform,
                    homeDirectory: homedir(),
                    prefix,
                    version: manifests.ide.version,
                    releaseDirectory: ideRelease
                })
                : null;
            await writeRegistry(prefix, {
                service: {
                    version: manifests.service.version,
                    serviceApi: manifests.serviceApi,
                    release: serviceRelease
                },
                web: { version: manifests.web.version, release: webRelease },
                ide: ideRelease ? { version: manifests.ide.version, release: ideRelease } : null
            });
            await writeInstallRecord(home, {
                servicePrefix: prefix,
                ideRoot: existingRecord?.ideRoot ?? null,
                writtenBy: 'install.sh'
            });
            printSummary({
                prefix,
                service: {
                    version: manifests.service.version,
                    serviceApi: manifests.serviceApi,
                    release: serviceRelease,
                    webRelease
                },
                ide: ideRelease
                    ? { version: manifests.ide.version, release: ideRelease, launcher }
                    : null,
                bootstrap,
                installRecord: join(home, 'install.json'),
                binDirectory,
                shims
            });
            return;
        }
        const ideRelease = await stageIdeRelease(prefix, manifests.ide, scratchRoot, ideSourceRoot);
        const bootstrap = await installBootstrap(prefix, ideLauncherSource);
        const shims = binDirectory === null ? [] : await installShims(binDirectory, bootstrap, options.force);
        const launcher = createSystemEntry
            ? await installIdeSystemEntry({
                platform: process.platform,
                homeDirectory: homedir(),
                prefix,
                version: manifests.ide.version,
                releaseDirectory: ideRelease
            })
            : null;
        await writeRegistry(prefix, {
            ide: { version: manifests.ide.version, release: ideRelease }
        });
        await writeInstallRecord(home, {
            servicePrefix: existingRecord?.servicePrefix ?? prefix,
            ideRoot: existingRecord?.ideRoot ?? null,
            writtenBy: 'install.sh'
        });
        printSummary({
            prefix,
            service: null,
            ide: { version: manifests.ide.version, release: ideRelease, launcher },
            bootstrap,
            installRecord: join(home, 'install.json'),
            binDirectory,
            shims
        });
    } finally {
        await rm(scratchRoot, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
    }
}

try {
    const options = parseArguments(process.argv.slice(2));
    if (options.help) {
        process.stdout.write(helpText);
    } else {
        assertNodeVersion();
        await install(options);
    }
} catch (error) {
    process.stderr.write(`install: ${error.message}\n`);
    process.exitCode = 1;
}
