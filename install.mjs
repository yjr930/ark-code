#!/usr/bin/env node
/**
 * Installs an extracted Ark Code agent release into a service prefix.
 *
 * The release root holds the service payload (dist/, node_modules/, package.json,
 * scripts/setup.mjs, RELEASE.json and, when the archive carries it, skills/), the Web UI build
 * (dist/agents-web/ with index.html, arkcode.svg, assets/ and its RELEASE.json), the stable
 * bootstrap CLI (bin/arkcode.mjs, bin/platform.mjs and bin/arkcode-ide.mjs) and this installer.
 * The installer:
 *
 *   1. reads both release manifests and checks the version, the serviceApi, the platform and the
 *      host Node version;
 *   2. stages the service payload into <prefix>/releases/agent-service/<version> and the Web payload
 *      into the agent-web release directory;
 *   3. copies the bootstrap CLI into <prefix>/bin and writes the arkcode and arkcode-ide launchers;
 *   4. writes <prefix>/components.json and <ARKCODE_HOME>/install.json.
 *
 * Daily use is `<prefix>/bin/arkcode setup|start|stop|status|logs|restart`. The installer never
 * starts the service and never deletes an older release directory.
 *
 * CLI (run from the extracted release root):
 *   node install.mjs [--prefix <path>] [--bin-dir <dir>] [--no-link] [--force]
 *
 * install.sh, install.ps1 and install.cmd forward their own directory to this module.
 */
import { existsSync } from 'node:fs';
import { copyFile, cp, lstat, mkdir, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    checkRequiredFiles,
    componentReleaseDir,
    createCommandShim,
    platformTriple,
    readComponents,
    readInstallRecord,
    readManifest,
    SCHEMA_VERSION,
    stageReleasePayload,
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
/** Files the installer needs before it can stage anything. */
const requiredEntries = [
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

const usageLine = 'Usage: install.sh [options] on Linux and macOS, or install.ps1 [options] on Windows.';
const usageText = `Usage:
  install.sh [--prefix <path>] [--bin-dir <dir>] [--no-link] [--force]   Linux and macOS
  install.ps1 [--prefix <path>] [--bin-dir <dir>] [--no-link] [--force]  Windows PowerShell
  install.cmd [--prefix <path>] [--bin-dir <dir>] [--no-link] [--force]  Windows Command Prompt`;

const helpText = `Ark Code agent install

Installs the extracted agent-service release into a service prefix. Both the agent-service and the
agent-web payload come from this archive.

${usageText}

Options:
  --prefix <path>   Install prefix. Default: $HOME/.local/share/arkcode on Unix and
                    %LOCALAPPDATA%\\ArkCode on Windows.
  --bin-dir <dir>   Also link arkcode and arkcode-ide into this directory, which is expected to be
                    on PATH. The directory is created when it does not exist.
  --no-link         Skip the --bin-dir entries. Passing it together with --bin-dir is an error.
  --force           Replace a --bin-dir entry that does not belong to Ark Code.
  --help            Print this help.

Files:
  <prefix>/bin/arkcode, <prefix>/bin/arkcode-ide   Launchers (arkcode.cmd on Windows)
  <prefix>/bin/arkcode.mjs, platform.mjs, arkcode-ide.mjs
  <prefix>/releases/agent-service/<version>
  <prefix>/releases/agents-web/<version>
  <prefix>/components.json
  <ARKCODE_HOME>/install.json
`;

function fail(message) {
    throw new Error(message);
}

/** Parses the installer arguments. An unknown argument is an error, so typos cannot silently pass. */
function parseArguments(argv) {
    const options = { prefix: null, binDir: null, noLink: false, force: false, help: false };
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

/** Requires every entry the installer reads or copies. */
function assertReleaseLayout() {
    const missing = requiredEntries.filter(entry => !existsSync(join(releaseRoot, entry)));
    if (missing.length > 0) {
        fail(`Run the installer from the extracted release root: this directory has no ${missing.join(', ')}.`);
    }
}

async function readDirectoryManifest(directory, label) {
    try {
        return await readManifest(directory);
    } catch (error) {
        fail(`${label}: ${error.message}`);
    }
}

/**
 * Reads and checks both release manifests.
 * The service and Web versions must match, the service must provide an integer serviceApi, and the
 * archive platform and architecture must match this host.
 */
async function readAndCheckManifests() {
    const service = await readDirectoryManifest(releaseRoot, 'The archive root is not an agent-service release');
    if (service.component !== 'agent-service') {
        fail(`The archive root RELEASE.json declares ${service.component}; an agent-service release is required.`);
    }
    const web = await readDirectoryManifest(join(releaseRoot, 'dist', 'agents-web'), 'The archive has no agent-web release manifest');
    if (web.component !== 'agent-web') {
        fail(`dist/agents-web/RELEASE.json declares ${web.component}; an agent-web release is required.`);
    }
    if (service.version !== web.version) {
        fail(`The service version ${service.version} and the Web version ${web.version} must match. Download the archive again.`);
    }
    const serviceApi = service.provides?.serviceApi;
    if (!Number.isInteger(serviceApi) || serviceApi < 1) {
        fail(`RELEASE.json provides.serviceApi must be a whole number from 1, and got ${JSON.stringify(serviceApi)}.`);
    }
    let triple;
    try {
        triple = platformTriple();
    } catch (error) {
        fail(`This host cannot run Ark Code: ${error.message}`);
    }
    if (service.platform !== triple.platform || service.architecture !== triple.architecture) {
        fail(`This archive targets ${service.platform}-${service.architecture}, and this host is ${triple.name}. Download the arkcode-service-${service.version}-${triple.name} archive.`);
    }
    return { service, web, serviceApi, triple };
}

/** Copies one payload entry, following symbolic links so the staged release holds real files. */
async function copyPayloadEntry(source, destination) {
    if (!existsSync(source)) {
        fail(`The release archive is missing ${source}.`);
    }
    await cp(source, destination, { recursive: true, force: true, dereference: true });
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

/**
 * Copies the bootstrap CLI into <prefix>/bin and writes both launchers.
 * Returns the launcher paths.
 */
async function installBootstrap(prefix) {
    const binDirectory = join(prefix, 'bin');
    await mkdir(binDirectory, { recursive: true });
    for (const file of bootstrapFiles) {
        await copyFile(join(releaseRoot, 'bin', file), join(binDirectory, file));
    }
    const arkcode = await writeCommandWrapper({ directory: binDirectory, name: 'arkcode', target: join(binDirectory, 'arkcode.mjs') });
    const ide = await writeCommandWrapper({ directory: binDirectory, name: 'arkcode-ide', target: join(binDirectory, 'arkcode-ide.mjs') });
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

/** Writes <prefix>/components.json after both releases are staged. */
async function writeRegistry(prefix, { serviceVersion, serviceApi, serviceRelease, webVersion, webRelease }) {
    const existing = await readComponents(prefix);
    const components = {
        'agent-service': componentEntry(existing.components?.['agent-service'], { version: serviceVersion, serviceApi, current: serviceRelease }),
        'agent-web': componentEntry(existing.components?.['agent-web'], { version: webVersion, serviceApi: null, current: webRelease })
    };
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

function printSummary({ prefix, version, serviceApi, serviceRelease, webRelease, bootstrap, installRecord, binDirectory, shims }) {
    // With --bin-dir the commands are on PATH, so the next steps use the bare command name.
    const linkCommand = binDirectory ? 'arkcode' : bootstrap.arkcode;
    const lines = [
        'Ark Code installed.',
        `version      ${version} (serviceApi ${serviceApi})`,
        `prefix       ${prefix}`,
        `service      ${serviceRelease}`,
        `web          ${webRelease}`,
        `registry     ${join(prefix, 'components.json')}`,
        `install      ${installRecord}`,
        'commands',
        `  ${bootstrap.arkcode}`,
        `  ${bootstrap.ide}`
    ];
    if (binDirectory) {
        lines.push(`bin-dir      ${binDirectory}`);
        for (const shim of shims) {
            lines.push(`  ${shim.path} (${shim.action})`);
        }
    }
    lines.push('next');
    lines.push(`  ${linkCommand} setup --username <name> --password <password> --workspace <path>`);
    lines.push(`  ${linkCommand} start`);
    process.stdout.write(`${lines.join('\n')}\n`);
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
    // The IDE root belongs to the desktop launcher install. Keep a recorded value when it exists.
    const existingRecord = await readInstallRecord(home);
    const scratchRoot = await preparePrefix(prefix);
    try {
        // Stage both components before the registry changes, so a failed stage leaves the installed
        // prefix untouched.
        const serviceRelease = await stageServiceRelease(prefix, manifests.service, scratchRoot);
        const webRelease = await stageWebRelease(prefix, manifests.web, scratchRoot);
        const bootstrap = await installBootstrap(prefix);
        const shims = binDirectory === null ? [] : await installShims(binDirectory, bootstrap, options.force);
        await writeRegistry(prefix, {
            serviceVersion: manifests.service.version,
            serviceApi: manifests.serviceApi,
            serviceRelease,
            webVersion: manifests.web.version,
            webRelease
        });
        await writeInstallRecord(home, {
            servicePrefix: prefix,
            ideRoot: existingRecord?.ideRoot ?? null,
            writtenBy: 'install.sh'
        });
        printSummary({
            prefix,
            version: manifests.service.version,
            serviceApi: manifests.serviceApi,
            serviceRelease,
            webRelease,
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
        assertReleaseLayout();
        await install(options);
    }
} catch (error) {
    process.stderr.write(`install: ${error.message}\n`);
    process.exitCode = 1;
}
