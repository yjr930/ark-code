#!/usr/bin/env node
/**
 * Ark Code single-instance development launcher.
 *
 * Commands:
 *   create <name>                Create release/build/<name> from the current app/lib build.
 *   build [--label <name>] [--full] [--stable]
 *                                Run the app build in the background, then snapshot app/lib as
 *                                release/build/<name> or release/stable/ide/<name> with --stable.
 *                                --full adds rebuild:electron and download:plugins.
 *                                ARKCODE_BUILD_RUST=1 stages the host PTY binary and builds
 *                                source service workers for development snapshots.
 *   prerelease --component <ide|service|both> [--bump <major|minor|patch>] [--label <version>] [--dry-run]
 *                                Development stage 3 of the four stages: stage 1 develops and builds
 *                                a local test snapshot, stage 2 is the preview instance the operator
 *                                starts, stage 3 is this command, and stage 4 is the formal release
 *                                the operator runs through `npm run release:prepare` and
 *                                `npm run release:publish`. --component is required. The IDE label
 *                                starts from app/package.json and the service label starts from
 *                                packages/agent-service/package.json, so the two version axes keep
 *                                their own numbering. Without --bump the label increments the PATCH
 *                                component of the current version core and writes plain SemVer,
 *                                so 0.8.0-dev.40 becomes 0.8.1 and 0.8.0 becomes 0.8.1. --bump moves
 *                                the requested core component and writes plain SemVer; a major
 *                                bump stays an explicit operator choice. --label wins over both
 *                                and accepts any valid SemVer for preview or test labels such as
 *                                <core>-dev.<n>. The ide work
 *                                runs the fast build, snapshots release/prerelease/ide/<ide label>, writes the IDE
 *                                release manifest, marks the snapshot good, rotates latest and
 *                                backup, then applies retention. The service work builds
 *                                the Web UI and the service bundle and writes <feed>/agent-service/
 *                                <service label>/ through `arkcode release service`. One commit with
 *                                git add -A covers the whole run, and the command prints the
 *                                replacement commands for the operator. --dry-run prints
 *                                { current, label } per component and changes nothing. Running
 *                                instances keep running; an installed IDE updates through
 *                                Ark menu > About Ark Code or `arkcode update ide`, and the
 *                                service restarts with `arkcode service restart`. Retention
 *                                preserves live instances and the latest and backup roles.
 *   restart [<latest|backup|name>] [workspace] [--wait <seconds>] [--cdp <port>]
 *                                Stop every live instance, wait (default 5 seconds, skipped when
 *                                nothing was stopped), then start the target through the same path
 *                                as `start`. Retention runs after the restart.
 *   start <latest|backup|name> [workspace] [--cdp <port>]
 *                                Start the target version with the workspace directory.
 *   switch <name> [--cdp <port>]
 *                                Start the version through the same path as `start`.
 *   preview [workspace] [--cdp <port>] [--label <name>]
 *                                Snapshot the current app/lib build as release/preview/<label> and start it
 *                                as a second instance beside the running one. The default label is
 *                                <app version>-preview, for example 0.8.1-preview. The command
 *                                leaves the running instances in place and prints the stop command.
 *   rollback [--to <name>] [--cdp <port>]
 *                                Start the backup version (or the chosen version).
 *   update ide [--to <version>] [--check] [--allow-prerelease] [--wait] [--rollback]
 *                                Install an Ark Code IDE release from the release feed and restart
 *                                the recorded instances on the new latest. --check reports the
 *                                feed candidate, the serviceApi compatibility and the current latest
 *                                without taking release/state/update.lock or changing any file.
 *                                --rollback swaps latest and backup instead of installing a feed
 *                                release. Requires an IDE with a version index.
 *   rollback ide [--to <version>] [--wait]
 *                                Swap latest and backup and restart the recorded instances.
 *                                The plain `rollback` command still starts a version snapshot.
 *   mark-good <name>             Set status 'good' in release/state/index.json.
 *   mark-stable <name>           Set status 'good' and the single stable flag.
 *   focus <port>                 Bring a development instance window to the front over CDP.
 *   list                         List versions, roles and running instances.
 *   prune [--dry-run]            Apply or preview release retention. Alias: prune-archive.
 *   stop <name|pid>              Terminate a running instance and its child processes.
 *   plugins [list|sync] [--version <name>]
 *                                Print the default and optional plugin sets and the enabled count.
 *   plugins enable <name> [--version <name>]
 *   plugins disable <name> [--version <name>]
 *                                Update release/state/plugin-set.json and regenerate plugins-enabled.
 *   plugin-set [list|sync|enable <name>|disable <name>]
 *                                Alias of `plugins`.
 *
 * The script uses Node built-ins only. Every snapshot loads shared dependencies through a
 * junction to app/node_modules, and all instances use the default Agents home, so Agents session
 * data is shared between snapshots.
 *
 * Exactly one Ark Code instance runs at a time, across versions and workspaces. `start`, `switch`
 * and `rollback` report a live instance and start nothing; `restart` is the command that stops an
 * instance and starts another one.
 *
 * The user start path passes exactly two Electron arguments: the version directory (the app path)
 * and the workspace directory. The launcher writes release/state/running.json and waits for the ready
 * state in the launch log <snapshot>/run-logs/run-<timestamp>-<pid>.log, while
 * <snapshot>/run.log stays a symlink to the newest launch log.
 *
 * The `--cdp <port>` option serves development verification alone. When the operator gives it to
 * `start`, `restart`, `switch` or `rollback`, the launcher appends
 * `--remote-debugging-port=<port>` after the version directory and the workspace, and records
 * cdpPort in release/state/running.json so `list` shows it. Screenshots, DOM reads and key injection
 * then work over CDP. A missing option keeps the two-argument launch unchanged. The installed
 * launch path never passes it.
 *
 * The IDE root defaults to the workspace root. ARKCODE_IDE_ROOT points the launcher at another IDE
 * directory. External installations with versions/index.json retain their existing layout.
 *
 * `update ide` and `rollback ide` read the release feed from ARKCODE_RELEASE_FEED (a local
 * directory or an HTTP base URL) or from the GitHub Releases of ARKCODE_RELEASE_REPOSITORY
 * (default yjr930/ark-code, tag ide-<version>), verify the archive with SHA256SUMS, check
 * RELEASE.json against the reachable or installed agent service serviceApi, stage the payload
 * under release/.install-<jobId>, run the node-pty load check with the payload Electron in
 * ELECTRON_RUN_AS_NODE mode, then switch release/state/index.json. The launcher stops the instances
 * that belong to this installation, restarts `latest` for their workspaces and waits for the
 * ready marker. A failed start restores the previous roles and records the failure in
 * release/state/index.json. ARKCODE_IDE_SKIP_NATIVE_CHECK=1 skips the node-pty load check for fake
 * payload tests alone.
 *
 * An installed IDE launches from ~/Applications/Ark Code.app on macOS or the Start menu shortcut
 * on Windows, which runs `arkcode-ide launch`. Its update path is Ark menu > About Ark Code, or
 * `arkcode update ide`, `arkcode rollback ide` and `arkcode __switch --job <jobId>`. Source
 * checkouts keep using the development launcher commands in this script.
 *
 * Platform specifics: Windows builds through a .cmd script, stops process trees with taskkill and
 * raises the window through user32. macOS and Linux build through a POSIX shell script and stop
 * the process group of the detached Electron launcher; macOS raises the window with `open -a`.
 * Directory junctions become plain directory symbolic links outside Windows.
 *
 * All 93 plugins stay installed in app/plugins. Each start regenerates <version>/plugins-enabled
 * with one directory junction per enabled plugin, and the junctions target app/plugins/<plugin>.
 * <version>/plugins is a junction to <version>/plugins-enabled. The Electron entry shim sets
 * THEIA_DEFAULT_PLUGINS=local-dir:plugins, and the launcher working directory is the version
 * directory, so the app loads the version plugin set without a launch parameter.
 * release/state/plugin-set.json holds the default set (enabled at startup) and the optional set
 * (installed, enabled through `plugins enable`).
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { appendFileSync, closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { cp } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentServiceRange, writeManifest } from '../component-release.mjs';
import { excludedPluginDirectories, pruneExcludedPlugins, readPluginExcludeIds } from '../plugin-excludes.mjs';
import { patchElectronAppName } from '../patch-electron-app-name.mjs';
import { patchElectronDefaultApp } from '../patch-electron-default-app.mjs';
import { patchElectronIcon } from '../patch-electron-icon.mjs';
import { checkDirectory } from '../feed-retention.mjs';
import { stageNativeComponents } from '../native-components.mjs';
import { layoutFor } from './workspace-layout.mjs';
import {
    MAX_LOCK_AGE_MS,
    compareVersions,
    downloadToFile,
    extractArchive,
    isStableVersion,
    jobIdFor,
    materializeReleaseArchive,
    parseSha256Sums,
    platformTriple,
    readComponents,
    readInstallRecord,
    readManifest,
    readManifestFromArchive,
    releaseFeedSettings,
    sha256File,
    validateManifest,
    validateVersion
} from '../../bin/platform.mjs';

const isWindows = process.platform === 'win32';
const isMac = process.platform === 'darwin';

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(scriptDirectory, '..', '..');
const workspaceRoot = resolve(appRoot, '..');
// Only an explicitly selected external installation can use the old versions/ layout.
const ideRoot = process.env.ARKCODE_IDE_ROOT ? resolve(process.env.ARKCODE_IDE_ROOT) : workspaceRoot;
const releaseLayout = layoutFor(ideRoot, {
    legacy: ideRoot !== workspaceRoot && existsSync(join(ideRoot, 'versions', 'index.json'))
});
const { base: versionsRoot, state: stateRoot } = releaseLayout;
const indexPath = join(stateRoot, 'index.json');
const runningPath = join(stateRoot, 'running.json');
const electronCli = join(appRoot, 'node_modules', 'electron', 'cli.js');
const serviceRoot = join(workspaceRoot, 'release', 'prerelease', 'service');
const pluginsRoot = join(appRoot, 'plugins');
const pluginSetPath = pluginSetFile();
const snapshotProtection = new Set();

function pluginSetFile() {
    const installed = join(stateRoot, 'plugin-set.json');
    if (!releaseLayout.legacy) {
        return installed;
    }
    // build-plugin-set uses release/state even when an external IDE still stores versions in versions/.
    const generated = join(ideRoot, 'release', 'state', 'plugin-set.json');
    checkDirectory(ideRoot, dirname(generated));
    const file = lstatSync(generated, { throwIfNoEntry: false });
    if (file && !file.isFile()) {
        throw new Error(`Expected a regular plugin set file: ${generated}`);
    }
    return file || !existsSync(installed) ? generated : installed;
}

// Unwind transactions and run retention even on a CLI error or an already-running instance.
class LauncherExit extends Error {}

function fail(message) {
    throw new LauncherExit(message);
}

function readJson(path, fallback) {
    if (!existsSync(path)) {
        return fallback;
    }
    try {
        return JSON.parse(readFileSync(path, 'utf8'));
    } catch (error) {
        // A temporary read failure must not turn a live instance or a role into an empty state.
        if (path === runningPath || path === indexPath) {
            throw error;
        }
        return fallback;
    }
}

function writeJson(path, value) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function delay(milliseconds) {
    return new Promise(resolvePromise => setTimeout(resolvePromise, milliseconds));
}

/**
 * release/state/plugin-set.json schema.
 *
 * {
 *   createdAt: string,
 *   updatedAt: string,
 *   pluginsRoot: string,
 *   source: string,
 *   description: string,
 *   counts: { installed: number, default: number, optional: number },
 *   default: PluginDescriptor[],
 *   optional: PluginDescriptor[],
 *   enabledExtras: string[],
 *   disabled: string[],
 *   notes: string[]
 * }
 *
 * PluginDescriptor: { dir, id, displayName, categories, version, description, mb, installed }.
 * A default plugin is enabled unless its directory appears in disabled.
 * An optional plugin is enabled only while its directory appears in enabledExtras.
 */
function readPluginSet() {
    const value = readJson(pluginSetPath, null);
    if (!value || !Array.isArray(value.default)) {
        return null;
    }
    value.default = value.default.filter(entry => entry && typeof entry.dir === 'string');
    value.optional = (value.optional ?? []).filter(entry => entry && typeof entry.dir === 'string');
    value.enabledExtras = (value.enabledExtras ?? []).filter(name => typeof name === 'string');
    value.disabled = (value.disabled ?? []).filter(name => typeof name === 'string');
    return value;
}

function writePluginSet(value) {
    const installed = new Set(installedPluginDirectories());
    value.counts = {
        installed: installed.size,
        default: (value.default ?? []).length,
        optional: (value.optional ?? []).length
    };
    for (const entry of value.default ?? []) {
        entry.installed = installed.has(entry.dir);
    }
    for (const entry of value.optional ?? []) {
        entry.installed = installed.has(entry.dir);
    }
    value.updatedAt = new Date().toISOString();
    writeJson(pluginSetPath, value);
}

function installedPluginDirectories() {
    const directories = [];
    let entries = [];
    try {
        entries = readdirSync(pluginsRoot);
    } catch {
        return directories;
    }
    for (const entry of entries) {
        try {
            if (statSync(join(pluginsRoot, entry)).isDirectory()) {
                directories.push(entry);
            }
        } catch {
            // A dangling link is not an installed plugin.
        }
    }
    return directories.sort();
}

function versionPluginExcludeIds(versionDirectory) {
    const versionIds = readPluginExcludeIds(join(versionDirectory, 'package.json'));
    if (versionIds.length > 0) {
        return versionIds;
    }
    return readPluginExcludeIds(join(appRoot, 'package.json'));
}

function pluginPackage(directory) {
    for (const candidate of [join(directory, 'extension', 'package.json'), join(directory, 'package.json')]) {
        const value = readJson(candidate, null);
        if (value) {
            return value;
        }
    }
    return null;
}

function describePlugin(directory) {
    const pck = pluginPackage(join(pluginsRoot, directory));
    const publisher = pck?.publisher;
    const name = pck?.name;
    return {
        dir: directory,
        id: publisher && name ? `${publisher}.${name}` : directory,
        displayName: pck?.displayName ?? name ?? directory,
        categories: Array.isArray(pck?.categories) ? pck.categories : [],
        version: pck?.version ?? null,
        description: typeof pck?.description === 'string' ? pck.description.replace(/\s+/g, ' ').trim() : '',
        mb: null,
        installed: true
    };
}

function resolvePluginDirectory(name, installed) {
    if (!name) {
        return undefined;
    }
    const lower = String(name).toLowerCase();
    const byDirectory = installed.find(directory => directory.toLowerCase() === lower);
    if (byDirectory) {
        return byDirectory;
    }
    const matches = installed.filter(directory => {
        const pck = pluginPackage(join(pluginsRoot, directory));
        const id = pck?.publisher && pck?.name ? `${pck.publisher}.${pck.name}` : '';
        return id.toLowerCase() === lower || String(pck?.name ?? '').toLowerCase() === lower;
    });
    return matches.length === 1 ? matches[0] : undefined;
}

function enabledPluginDirectories(set) {
    const disabled = new Set(set.disabled ?? []);
    const directories = [];
    for (const entry of set.default ?? []) {
        if (!disabled.has(entry.dir) && !directories.includes(entry.dir)) {
            directories.push(entry.dir);
        }
    }
    for (const directory of set.enabledExtras ?? []) {
        if (!disabled.has(directory) && !directories.includes(directory)) {
            directories.push(directory);
        }
    }
    return directories;
}

function resolveEnabledPlugins(set, installed = installedPluginDirectories()) {
    const installedSet = new Set(installed);
    const enabled = [];
    const missing = [];
    for (const directory of enabledPluginDirectories(set)) {
        if (installedSet.has(directory)) {
            enabled.push(directory);
        } else {
            missing.push(directory);
        }
    }
    return { enabled, missing };
}

function linkEntry(path) {
    try {
        const entry = lstatSync(path);
        return entry.isSymbolicLink() ? readlinkSync(path) : null;
    } catch {
        return null;
    }
}

function pathEntryExists(path) {
    try {
        lstatSync(path);
        return true;
    } catch {
        return false;
    }
}

function samePath(left, right) {
    return resolve(left).toLowerCase() === resolve(right).toLowerCase();
}

/**
 * Rebuild <version>/plugins-enabled as a directory of directory junctions to the enabled
 * plugins in app/plugins. Only the links are replaced; every plugin folder stays in app/plugins.
 */
function prepareEnabledPlugins(versionDirectory, set, excludeDirectories = []) {
    const enabledDirectory = join(versionDirectory, 'plugins-enabled');
    mkdirSync(enabledDirectory, { recursive: true });
    const excluded = new Set(excludeDirectories.map(name => String(name).toLowerCase()));
    const enabled = [];
    const missing = [];
    for (const directory of enabledPluginDirectories(set)) {
        if (excluded.has(directory.toLowerCase())) {
            continue;
        }
        if (existsSync(join(pluginsRoot, directory))) {
            enabled.push(directory);
        } else {
            missing.push(directory);
        }
    }
    for (const entry of readdirSync(enabledDirectory)) {
        if (enabled.includes(entry)) {
            continue;
        }
        const link = join(enabledDirectory, entry);
        try {
            if (lstatSync(link).isSymbolicLink()) {
                unlinkSync(link);
            }
        } catch {
            // Leave entries that are not links untouched.
        }
    }
    let created = 0;
    let reused = 0;
    const conflicts = [];
    for (const directory of enabled) {
        const link = join(enabledDirectory, directory);
        const target = join(pluginsRoot, directory);
        const current = linkEntry(link);
        if (current && samePath(current, target)) {
            reused += 1;
            continue;
        }
        if (current) {
            unlinkSync(link);
        } else if (pathEntryExists(link)) {
            conflicts.push(directory);
            continue;
        }
        symlinkSync(target, link, 'junction');
        created += 1;
    }
    return { enabled: enabled.length, directories: enabled, directory: enabledDirectory, targetRoot: pluginsRoot, created, reused, missing, conflicts };
}

/**
 * Make <version>/plugins a junction to <version>/plugins-enabled. An older link that points to
 * app/plugins is moved to a backup name inside the version directory.
 */
function ensurePluginLayout(versionDirectory) {
    const enabledDirectory = join(versionDirectory, 'plugins-enabled');
    const pluginsLink = join(versionDirectory, 'plugins');
    mkdirSync(enabledDirectory, { recursive: true });
    const current = linkEntry(pluginsLink);
    if (current && samePath(current, enabledDirectory)) {
        return { link: pluginsLink, target: current, moved: null };
    }
    if (!current && pathEntryExists(pluginsLink)) {
        fail(`${pluginsLink} is a real directory. Move it away before starting the version.`);
    }
    let moved = null;
    if (current) {
        let counter = 0;
        do {
            counter += 1;
            moved = join(versionDirectory, counter === 1 ? 'plugins.before-enabled' : `plugins.before-enabled.${counter}`);
        } while (pathEntryExists(moved));
        renameSync(pluginsLink, moved);
    }
    symlinkSync(enabledDirectory, pluginsLink, 'junction');
    return { link: pluginsLink, target: enabledDirectory, moved };
}

function pluginSetReport(set) {
    const installed = installedPluginDirectories();
    const resolved = resolveEnabledPlugins(set, installed);
    const describe = entry => ({ dir: entry.dir, displayName: entry.displayName ?? entry.dir, categories: entry.categories ?? [] });
    return {
        pluginSet: pluginSetPath,
        pluginsRoot,
        installed: installed.length,
        defaultCount: (set.default ?? []).length,
        optionalCount: (set.optional ?? []).length,
        enabledCount: resolved.enabled.length,
        enabled: resolved.enabled,
        missing: resolved.missing,
        default: (set.default ?? []).map(describe),
        optional: (set.optional ?? []).map(describe),
        enabledExtras: set.enabledExtras ?? [],
        disabled: set.disabled ?? []
    };
}

function pluginSetTargetVersions(options) {
    if (options.version) {
        const directory = releaseLayout.dir(requireSemver(options.version, '--version'));
        if (!existsSync(directory)) {
            fail(`Version ${options.version} does not exist under ${versionsRoot}.`);
        }
        return [directory];
    }
    const index = readJson(indexPath, { versions: [] });
    return (index.versions ?? [])
        .map(entry => releaseLayout.dir(entry.name))
        .filter(directory => existsSync(directory) && existsSync(join(directory, 'plugins-enabled')));
}

function regenerateEnabledPlugins(set, options) {
    const directories = pluginSetTargetVersions(options);
    return directories.map(directory => ({ version: basename(directory), ...prepareEnabledPlugins(directory, set) }));
}

function setPluginEnabled(name, enable, options) {
    const installed = installedPluginDirectories();
    const directory = resolvePluginDirectory(name, installed);
    if (!directory) {
        fail(`No installed plugin matches ${name}. Installed directories live in ${pluginsRoot}.`);
    }
    const set = readPluginSet();
    if (!set) {
        fail(`Plugin set not found at ${pluginSetPath}. Build it with node app/scripts/arkcode-dev/build-plugin-set.mjs from the workspace directory.`);
    }
    const isDefault = (set.default ?? []).some(entry => entry.dir === directory);
    if (!isDefault && !(set.optional ?? []).some(entry => entry.dir === directory)) {
        set.optional.push(describePlugin(directory));
    }
    if (enable) {
        set.disabled = set.disabled.filter(entry => entry !== directory);
        if (!isDefault && !set.enabledExtras.includes(directory)) {
            set.enabledExtras.push(directory);
        }
    } else {
        set.enabledExtras = set.enabledExtras.filter(entry => entry !== directory);
        if (isDefault && !set.disabled.includes(directory)) {
            set.disabled.push(directory);
        }
    }
    writePluginSet(set);
    const regenerated = regenerateEnabledPlugins(set, options);
    const resolved = resolveEnabledPlugins(set);
    process.stdout.write(`${JSON.stringify({
        action: enable ? 'enabled' : 'disabled',
        plugin: directory,
        origin: isDefault ? 'default' : 'optional',
        pluginSet: pluginSetPath,
        enabledCount: resolved.enabled.length,
        enabled: resolved.enabled,
        missing: resolved.missing,
        enabledExtras: set.enabledExtras,
        disabled: set.disabled,
        regenerated,
        restart: regenerated.length === 0 ? 'No version had a generated plugins-enabled directory; the next start, switch or rollback applies the change.' : 'Restart the running instance to load the new plugin set.'
    }, null, 2)}\n`);
}

function runPluginCommand(action, name, options) {
    const set = readPluginSet();
    if (!set) {
        fail(`Plugin set not found at ${pluginSetPath}. Build it with node app/scripts/arkcode-dev/build-plugin-set.mjs from the workspace directory.`);
    }
    if (!action || action === 'list' || action === 'status') {
        process.stdout.write(`${JSON.stringify(pluginSetReport(set), null, 2)}\n`);
        return;
    }
    if (action === 'sync') {
        const regenerated = regenerateEnabledPlugins(set, options);
        const resolved = resolveEnabledPlugins(set);
        process.stdout.write(`${JSON.stringify({ action: 'sync', enabledCount: resolved.enabled.length, enabled: resolved.enabled, missing: resolved.missing, regenerated }, null, 2)}\n`);
        return;
    }
    if (action === 'enable' || action === 'disable') {
        if (!name) {
            fail(`Provide the plugin to ${action}.`);
        }
        setPluginEnabled(name, action === 'enable', options);
        return;
    }
    fail('Usage: arkcode.mjs plugins [list|sync|enable <name>|disable <name>] [--version <name>]');
}

const semverPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

const booleanOptionNames = new Set(['from-lib', 'full', 'dry-run', 'stable']);

/** Turns an option name such as dry-run into the camelCase option key dryRun. */
function optionKey(name) {
    return name.replace(/-([a-z])/g, (match, letter) => letter.toUpperCase());
}

function isSemver(value) {
    return typeof value === 'string' && semverPattern.test(value);
}

function requireSemver(value, usage) {
    if (!isSemver(value)) {
        fail(`${usage} needs a SemVer label like 0.1.0.`);
    }
    return value;
}

function appVersion() {
    const packageJson = readJson(join(appRoot, 'package.json'), null);
    if (!packageJson || !isSemver(packageJson.version)) {
        fail(`app/package.json has no SemVer version: ${packageJson?.version}`);
    }
    return packageJson.version;
}

/** Reads the agent-service version. The agents-web package follows this label. */
function serviceVersion() {
    const packageJson = readJson(join(appRoot, 'packages', 'agent-service', 'package.json'), null);
    if (!packageJson || !isSemver(packageJson.version)) {
        fail(`packages/agent-service/package.json has no SemVer version: ${packageJson?.version}`);
    }
    return packageJson.version;
}

/** Returns the current label of one version axis. */
function componentVersion(component) {
    return component === 'ide' ? appVersion() : serviceVersion();
}

function nextSemver(version, bump = null) {
    const parsed = parseSemver(version);
    const component = bump ?? 'patch';
    if (component === 'major') {
        return `${parsed.major + 1}.0.0`;
    }
    if (component === 'minor') {
        return `${parsed.major}.${parsed.minor + 1}.0`;
    }
    return `${parsed.major}.${parsed.minor}.${parsed.patch + 1}`;
}

/** Splits a SemVer version into numbers plus the prerelease and build identifiers. */
function parseSemver(version) {
    const match = semverPattern.exec(version);
    if (!match) {
        fail(`Cannot read the SemVer version ${JSON.stringify(version)}.`);
    }
    return {
        major: Number(match[1]),
        minor: Number(match[2]),
        patch: Number(match[3]),
        prerelease: match[4] ?? null,
        build: match[5] ?? null
    };
}

function readPackageLock() {
    const lockPath = join(appRoot, 'package-lock.json');
    return { lockPath, lock: readJson(lockPath, null) };
}

function writePackageVersion(packagePath, version) {
    const packageJson = readJson(packagePath, null);
    if (!packageJson) {
        fail(`Cannot read ${packagePath} to write the ${version} version.`);
    }
    packageJson.version = version;
    writeJson(packagePath, packageJson);
}

/**
 * Writes the IDE version. The IDE axis owns app/package.json alone; the root package-lock entry
 * mirrors it, so the lock stays consistent with the package manifest.
 */
function writeIdeVersion(version) {
    writePackageVersion(join(appRoot, 'package.json'), version);
    const { lockPath, lock } = readPackageLock();
    if (!lock) {
        return;
    }
    lock.version = version;
    if (lock.packages && lock.packages['']) {
        lock.packages[''].version = version;
    }
    writeJson(lockPath, lock);
}

/**
 * Writes the service version. packages/agent-service/package.json carries the service axis and
 * packages/agents-web/package.json follows the same label; both workspace lock entries mirror them.
 * The root package version stays untouched.
 */
function writeServiceVersions(version) {
    const { lockPath, lock } = readPackageLock();
    for (const directory of ['agent-service', 'agents-web']) {
        writePackageVersion(join(appRoot, 'packages', directory, 'package.json'), version);
        const lockKey = `packages/${directory}`;
        if (lock?.packages?.[lockKey]) {
            lock.packages[lockKey].version = version;
        }
    }
    if (lock) {
        writeJson(lockPath, lock);
    }
}

function moveVersionToArchive(name) {
    const source = releaseLayout.dir(name);
    if (!pathEntryExists(source)) {
        return null;
    }
    const archiveRoot = join(versionsRoot, 'archive');
    mkdirSync(archiveRoot, { recursive: true });
    let target = join(archiveRoot, name);
    let counter = 0;
    while (pathEntryExists(target)) {
        counter += 1;
        target = join(archiveRoot, `${name}.${counter}`);
    }
    renameSync(source, target);
    return target;
}

function gitCommand(args) {
    return spawnSync('git', ['-C', appRoot, ...args], {
        encoding: 'utf8',
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' }
    });
}

function submitVersion(label) {
    const result = { ok: false, committed: false, pushed: false, commit: null, step: 'status', error: null };
    const status = gitCommand(['status', '--porcelain']);
    if (status.status !== 0) {
        result.error = (status.stderr || status.stdout).trim();
        return result;
    }
    if (status.stdout.trim()) {
        const add = gitCommand(['add', '-A']);
        if (add.status !== 0) {
            result.step = 'add';
            result.error = (add.stderr || add.stdout).trim();
            return result;
        }
        const commit = gitCommand(['commit', '-m', label]);
        if (commit.status !== 0) {
            result.step = 'commit';
            result.error = (commit.stderr || commit.stdout).trim();
            return result;
        }
        result.committed = true;
    }
    const head = gitCommand(['rev-parse', 'HEAD']);
    result.commit = head.status === 0 ? head.stdout.trim() : null;
    const branch = gitCommand(['rev-parse', '--abbrev-ref', 'HEAD']);
    const branchName = branch.status === 0 ? branch.stdout.trim() : 'main';
    const push = gitCommand(['push', 'origin', branchName]);
    if (push.status !== 0) {
        result.step = 'push';
        result.error = (push.stderr || push.stdout).trim();
        return result;
    }
    result.ok = true;
    result.pushed = true;
    result.step = 'done';
    return result;
}

function gitInfo() {
    const read = args => {
        try {
            return execFileSync('git', ['-C', appRoot, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
        } catch {
            return '';
        }
    };
    const commit = read(['rev-parse', 'HEAD']);
    const branch = read(['rev-parse', '--abbrev-ref', 'HEAD']);
    const status = read(['status', '--porcelain']);
    return { commit: commit || 'unknown', branch: branch || 'unknown', dirty: status.length > 0 };
}

function isAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) {
        return false;
    }
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return error.code !== 'ESRCH';
    }
}

function parseOptions(args) {
    const positional = [];
    const options = {};
    for (let index = 0; index < args.length; index += 1) {
        const argument = args[index];
        if (!argument.startsWith('--')) {
            positional.push(argument);
            continue;
        }
        const name = argument.slice(2);
        if (booleanOptionNames.has(name)) {
            options[optionKey(name)] = true;
            continue;
        }
        const value = args[index + 1];
        if (value === undefined || value.startsWith('--')) {
            fail(`Option --${name} needs a value.`);
        }
        options[name] = value;
        index += 1;
    }
    return { positional, options };
}

function readLogTail(path, lineCount = 30) {
    try {
        const text = readFileSync(path, 'utf8').trimEnd();
        if (!text) {
            return '';
        }
        return text.split(/\r?\n/).slice(-lineCount).join('\n');
    } catch {
        return '';
    }
}

async function fetchJson(url, timeoutMilliseconds = 3000) {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMilliseconds) });
    if (!response.ok) {
        throw new Error(`HTTP ${response.status} from ${url}`);
    }
    return await response.json();
}

async function cdpReachable(port) {
    try {
        await fetchJson(`http://127.0.0.1:${port}/json/version`, 1500);
        return true;
    } catch {
        return false;
    }
}

function snapshotTarget(name, stage) {
    requireSemver(name, 'The version name');
    const target = releaseLayout.dir(name, stage);
    const existing = releaseLayout.dir(name);
    if (!samePath(existing, target) && pathEntryExists(existing)) {
        fail(`Version ${name} already exists at ${existing}. Choose a different label for ${stage}.`);
    }
    const roles = readJson(indexPath, {}).roles ?? {};
    if ([roles.latest, roles.backup].some(role => role === name || (role && samePath(releaseLayout.dir(role), target)))) {
        fail(`Version ${name} holds the latest or backup role. Choose a different label.`);
    }
    if (ideInstanceUsesVersion(name)) {
        fail(`Version ${name} is running. Stop it before replacing ${target}.`);
    }
    return target;
}

async function writeSnapshotManifest(versionDirectory, label) {
    if (readJson(join(versionDirectory, 'package.json'), null)?.version !== label) {
        fail(`The snapshot package version must match the IDE release label ${label}.`);
    }
    for (const required of [join('lib', 'backend', 'electron-main.js'), 'package.json']) {
        if (!existsSync(join(versionDirectory, required))) {
            fail(`The ${label} snapshot is missing ${required}, so the IDE release manifest was not written.`);
        }
    }
    // The advisory service range follows the release label: 0.x uses >=label <0.(minor+3).0,
    // and 1.x and later uses >=label <(major+1).0.0. The helper documents the derivation.
    const ideTriple = platformTriple(process.platform, process.arch);
    await writeManifest(versionDirectory, {
        schemaVersion: 1,
        component: 'ide',
        version: label,
        builtAt: new Date().toISOString(),
        platform: ideTriple.platform,
        architecture: ideTriple.architecture,
        provides: {},
        requires: {
            serviceApi: [1, 2],
            agentService: agentServiceRange(label)
        }
    });
}

async function prepareSnapshot(versionDirectory, libSource, stage, metadata) {
    process.stdout.write(`Copying ${libSource} -> ${versionDirectory}/lib\n`);
    await cp(libSource, join(versionDirectory, 'lib'), { recursive: true });
    await cp(join(appRoot, 'package.json'), join(versionDirectory, 'package.json'));
    // create and preview copy existing JS only. The build path owns native compilation.
    if (metadata.buildMode) {
        stageNativeComponents(appRoot, versionDirectory, 'ide', { development: stage === 'build' });
    }
    try {
        const pruned = pruneExcludedPlugins({
            pluginsRoot,
            packageJsonPath: join(versionDirectory, 'package.json'),
            recycleRoot: join(ideRoot, '.recycle_bin')
        });
        for (const moved of pruned.moved) {
            process.stdout.write(`Moved excluded plugin ${moved.directory} to ${moved.to}\n`);
        }
    } catch (error) {
        process.stderr.write(`Pruning excluded plugins failed: ${error.message}\n`);
    }
    symlinkSync(join(appRoot, 'node_modules'), join(versionDirectory, 'node_modules'), 'junction');
    mkdirSync(join(versionDirectory, 'plugins-enabled'));
    if (stage === 'stable/ide' || stage === 'prerelease/ide') {
        await writeSnapshotManifest(versionDirectory, metadata.name);
    }
    writeJson(join(versionDirectory, 'version.json'), metadata);
}

function snapshotRecyclePath(name) {
    const recycle = join(ideRoot, '.recycle_bin');
    checkDirectory(ideRoot, recycle);
    mkdirSync(recycle, { recursive: true });
    return join(mkdtempSync(join(recycle, 'snapshot-')), name);
}

// Stage in the destination filesystem. The old snapshot remains usable throughout the copy.
// Only the final, synchronous publication step may change the destination and its index.
async function snapshotVersion(name, stage, metadataOverrides = {}) {
    const versionDirectory = snapshotTarget(name, stage);
    snapshotProtection.add(name);
    const libSource = join(appRoot, 'lib');
    if (!existsSync(join(libSource, 'backend', 'electron-main.js'))) {
        fail(`No build found at ${libSource}. Run the Theia build first.`);
    }
    const inspect = path => lstatSync(path, { bigint: true, throwIfNoEntry: false });
    const original = inspect(versionDirectory);
    if (original && readJson(join(versionDirectory, 'version.json'), null)?.name !== name) {
        fail(`Cannot replace an unrecognized snapshot at ${versionDirectory}.`);
    }
    checkDirectory(ideRoot, join(ideRoot, '.recycle_bin'));
    mkdirSync(dirname(versionDirectory), { recursive: true });
    const metadata = {
        name,
        version: name,
        path: versionDirectory,
        createdAt: new Date().toISOString(),
        source: libSource,
        ...metadataOverrides,
        git: gitInfo()
    };
    const staged = mkdtempSync(join(dirname(versionDirectory), '.snapshot-'));
    const owned = inspect(staged);
    function ownsDirectory(path) {
        const info = inspect(path);
        return info?.dev === owned.dev && info.ino === owned.ino && checkDirectory(ideRoot, path);
    }
    let previous;
    let work = staged;
    try {
        await prepareSnapshot(staged, libSource, stage, metadata);
        snapshotTarget(name, stage);
        if (!ownsDirectory(staged)) {
            fail(`Staging directory changed during creation: ${staged}`);
        }
        checkDirectory(ideRoot, stateRoot);
        const current = inspect(versionDirectory);
        if (current?.dev !== original?.dev || current?.ino !== original?.ino) {
            fail(`Snapshot changed during creation: ${versionDirectory}`);
        }
        const index = readJson(indexPath, { versions: [] });
        index.versions = (index.versions ?? []).filter(entry => entry.name !== name);
        index.versions.push(metadata);
        mkdirSync(stateRoot, { recursive: true });
        // The temporary index travels with this attempt, including on a failed write.
        writeFileSync(join(staged, '.index.tmp'), `${JSON.stringify(index, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
        if (original) {
            const destination = snapshotRecyclePath(name);
            renameSync(versionDirectory, destination);
            previous = destination;
        }
        renameSync(staged, versionDirectory);
        work = versionDirectory;
        symlinkSync(join(work, 'plugins-enabled'), join(work, 'plugins'), 'junction');
        renameSync(join(work, '.index.tmp'), indexPath);
        return metadata;
    } catch (error) {
        try {
            if (ownsDirectory(work)) {
                renameSync(work, snapshotRecyclePath(name));
            }
        } finally {
            if (previous && !inspect(versionDirectory)) {
                renameSync(previous, versionDirectory);
            }
        }
        throw error;
    }
}

async function createVersion(name) {
    const metadata = await snapshotVersion(name, 'build');
    process.stdout.write(`${JSON.stringify(metadata, null, 2)}\n`);
}

/** The Electron entry shim step that follows every build, with the echo text the scripts print. */
const electronEntryStep = {
    echo: 'copy the Electron entry shim',
    shell: 'node scripts/copy-electron-start.mjs',
    windows: 'node scripts\\copy-electron-start.mjs'
};

/** One npm script build step; the Windows script needs the call prefix and both echo the script. */
function npmBuildStep(script) {
    return { echo: `npm run ${script}`, shell: `npm run ${script}`, windows: `call npm run ${script}` };
}

/** Build steps shared by the Windows and POSIX build scripts. */
function buildSteps(full) {
    if (full) {
        return [npmBuildStep('build'), electronEntryStep];
    }
    return [
        npmBuildStep('build:references'),
        npmBuildStep('build:palette'),
        npmBuildStep('build:app-bar'),
        npmBuildStep('build:ide-themes'),
        npmBuildStep('build:editor-app'),
        npmBuildStep('build:markdown-editor'),
        npmBuildStep('build:agents'),
        npmBuildStep('build:agents-web'),
        npmBuildStep('build:agent-service'),
        { echo: 'npx theia build --mode development', shell: 'npx theia build --mode development', windows: 'call npx theia build --mode development' },
        electronEntryStep
    ];
}

/** The two bundle builds that the service prerelease shares with the fast build. */
function serviceBuildSteps() {
    return [npmBuildStep('build:agents-web'), npmBuildStep('build:agent-service')];
}

function buildShellScript(steps, mode) {
    const quote = value => `'${value.replace(/'/g, `'\\''`)}'`;
    const lines = [
        '#!/bin/sh',
        'set -e',
        // npm and npx run on the Node.js that runs the launcher, which may differ from the first node on PATH.
        `export PATH=${quote(dirname(process.execPath))}:"$PATH"`,
        `cd ${quote(appRoot)}`,
        `echo "[arkcode] ${mode} build started"`
    ];
    for (const step of steps) {
        lines.push(`echo "[arkcode] ${step.echo ?? step.shell}"`);
        lines.push(step.shell);
    }
    lines.push('echo "[arkcode] build finished"');
    lines.push('');
    return lines.join('\n');
}

function buildCommandScript(steps, mode) {
    const lines = [
        '@echo off',
        'setlocal',
        `cd /d "${appRoot}"`,
        `echo [arkcode] ${mode} build started`
    ];
    for (const step of steps) {
        lines.push(`echo [arkcode] ${step.echo ?? step.windows}`);
        lines.push(step.windows);
        lines.push('if errorlevel 1 exit /b %errorlevel%');
    }
    lines.push('echo [arkcode] build finished');
    lines.push('exit /b 0');
    lines.push('');
    return lines.join('\r\n');
}

/**
 * Writes the build script and its log under the stage logs directory, runs the script and fails on a
 * nonzero exit. Returns the log path and the duration in seconds.
 */
async function runBuildScript({ steps, name, mode, stageRoot }) {
    const logs = join(stageRoot, 'logs');
    mkdirSync(logs, { recursive: true });
    const logPath = join(logs, `build-${name}.log`);
    const scriptPath = join(logs, `build-${name}${isWindows ? '.cmd' : '.sh'}`);
    writeFileSync(logPath, '');
    writeFileSync(scriptPath, isWindows ? buildCommandScript(steps, mode) : buildShellScript(steps, mode));
    const logHandle = openSync(logPath, 'a');
    process.stdout.write(`Build ${name} (${mode} path) started in ${appRoot}\n`);
    process.stdout.write(`Build log: ${logPath}\n`);
    const [shell, shellArguments] = isWindows
        ? [process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', scriptPath]]
        : ['/bin/sh', [scriptPath]];
    const child = spawn(shell, shellArguments, {
        cwd: appRoot,
        windowsHide: true,
        stdio: ['ignore', logHandle, logHandle]
    });
    closeSync(logHandle);
    const startedAt = Date.now();
    let lastReport = 0;
    const progress = setInterval(() => {
        const elapsed = Math.round((Date.now() - startedAt) / 1000);
        if (elapsed - lastReport < 15) {
            return;
        }
        lastReport = elapsed;
        const tail = readLogTail(logPath, 1);
        process.stdout.write(`[build ${elapsed}s] ${tail}\n`);
    }, 1000);
    let exit;
    try {
        exit = await new Promise((resolveExit, rejectExit) => {
            child.once('error', rejectExit);
            child.once('exit', (code, signal) => resolveExit({ code, signal }));
        });
    } finally {
        clearInterval(progress);
    }
    const durationSeconds = Math.round((Date.now() - startedAt) / 1000);
    const code = exit.code;
    appendFileSync(logPath, `\nBUILD_EXIT:${code === null ? `signal:${exit.signal}` : code}\n`);
    process.stdout.write(`Build finished in ${durationSeconds}s with exit code ${code === null ? `signal:${exit.signal}` : code}.\n`);
    if (code !== 0) {
        const tail = readLogTail(logPath, 40);
        process.stderr.write(`Build failed. Last log lines:\n${tail}\n`);
        fail(`Build failed with ${code === null ? `signal ${exit.signal}` : `exit code ${code}`}. See ${logPath}.`);
    }
    return { logPath, durationSeconds };
}

async function runBuild(options, stage = options.stable ? 'stable/ide' : 'build') {
    const name = options.label ?? (options.stable ? appVersion() : nextSemver(appVersion(), 'patch'));
    requireSemver(name, 'The build label');
    if (stage === 'stable/ide' && !isStableVersion(name)) {
        fail('build --stable needs a stable SemVer label like 0.1.0.');
    }
    if (stage === 'stable/ide' && name !== appVersion()) {
        fail('build --stable requires a label matching app/package.json.');
    }
    // Check before writing logs, then recheck immediately before replacing a snapshot.
    const stageRoot = dirname(snapshotTarget(name, stage));
    const full = options.full === true;
    const mode = full ? 'full' : 'fast';
    const { logPath, durationSeconds } = await runBuildScript({ steps: buildSteps(full), name, mode, stageRoot });
    const entryPoint = join(appRoot, 'lib', 'backend', 'start.js');
    if (!existsSync(entryPoint)) {
        fail(`Build reported success but ${entryPoint} is missing. See ${logPath}.`);
    }
    const metadata = await snapshotVersion(name, stage, {
        status: stage === 'prerelease/ide' ? 'good' : 'new',
        buildLog: logPath,
        buildMode: mode
    });
    process.stdout.write(`${JSON.stringify({ build: { name, exitCode: 0, log: logPath, mode, durationSeconds }, version: metadata }, null, 2)}\n`);
}

const prereleaseUsage = 'Usage: arkcode.mjs prerelease --component <ide|service|both> [--bump <major|minor|patch>] [--label <version>] [--dry-run]';
const prereleaseComponents = ['ide', 'service', 'both'];

/** Validates the prerelease options and rejects every option this command does not take. */
function parsePrereleaseOptions(options) {
    if (options.component === undefined) {
        fail(`prerelease needs --component <ide|service|both>. ${prereleaseUsage}`);
    }
    if (!prereleaseComponents.includes(options.component)) {
        fail(`prerelease --component takes ide, service or both, and got ${JSON.stringify(options.component)}. ${prereleaseUsage}`);
    }
    if (options.bump !== undefined && !['major', 'minor', 'patch'].includes(options.bump)) {
        fail(`prerelease --bump takes major, minor or patch. ${prereleaseUsage}`);
    }
    const knownOptions = ['component', 'bump', 'label', 'dryRun'];
    const unknownOptions = Object.keys(options).filter(key => !knownOptions.includes(key));
    if (unknownOptions.length > 0) {
        const printed = unknownOptions.map(key => `--${key}`);
        fail(`prerelease does not take ${printed.join(', ')}. ${prereleaseUsage}`);
    }
    return {
        component: options.component,
        bump: options.bump ?? null,
        label: options.label ?? null,
        dryRun: options.dryRun === true
    };
}

/**
 * Computes the next prerelease label of one version axis from that axis package.json. Without a
 * bump the label increments the PATCH component of the current version core and writes plain
 * SemVer, so 0.8.0-dev.40 becomes 0.8.1 and 0.8.0 becomes 0.8.1. A bump moves the requested core
 * component and writes plain SemVer. --label wins over both and accepts any valid SemVer for
 * preview or test labels such as <core>-dev.<n>.
 */
function nextComponentLabel(component, { bump, label }) {
    const current = componentVersion(component);
    const next = label ? requireSemver(label, 'prerelease --label') : nextSemver(current, bump);
    return { component, current, label: next };
}

/** The operator commands that replace one released component. */
function prereleaseCommands({ ideLabel, serviceLabel, feed }) {
    const commands = [];
    if (serviceLabel) {
        // A source checkout runs the service from app/packages/agent-service/dist, so a build and a
        // restart replace it. An installed prefix takes the feed release instead.
        commands.push({ component: 'service', scope: 'source', command: 'arkcode service restart' });
        commands.push({
            component: 'service',
            scope: 'installed',
            command: `arkcode update service --to ${serviceLabel} --allow-prerelease`,
            environment: { ARKCODE_RELEASE_FEED: feed }
        });
    }
    if (ideLabel) {
        // The installed IDE takes the prerelease from its local feed through the in-app update
        // path, which the About dialog also offers.
        commands.push({
            component: 'ide',
            scope: 'installed',
            command: `arkcode update ide --to ${ideLabel} --allow-prerelease --no-restart --wait`
        });
    }
    return commands;
}

/**
 * IDE branch of a prerelease: fast build, snapshot, manifest, good status and role rotation.
 * Retention runs after the command; legacy installations archive the previous backup inline.
 */
async function prereleaseIde(label) {
    const before = readJson(indexPath, { versions: [], roles: {} });
    const oldLatest = before.roles?.latest ?? null;
    const oldBackup = before.roles?.backup ?? null;
    const stage = 'prerelease/ide';
    const versionDirectory = snapshotTarget(label, stage);
    writeIdeVersion(label);
    await runBuild({ label, full: false }, stage);
    const index = readJson(indexPath, { versions: [], roles: {} });
    const archived = [];
    const archiveSkipped = [];
    if (releaseLayout.legacy && oldBackup && oldBackup !== label && oldBackup !== oldLatest) {
        if (ideInstanceUsesVersion(oldBackup)) {
            // The running instance holds versions/<oldBackup> open. `restart` archives that version
            // once the instances are stopped.
            archiveSkipped.push({ name: oldBackup, reason: 'running' });
            process.stderr.write(`Version ${oldBackup} is running, so it stays in ${versionsRoot}. Run restart to archive it after the instance stops.\n`);
        } else {
            try {
                const archivedPath = moveVersionToArchive(oldBackup);
                if (archivedPath) {
                    archived.push(oldBackup);
                }
            } catch (error) {
                // A locked or protected directory is an environment condition. The release still
                // rotates the roles and submits the version; the archive happens on the next restart.
                archiveSkipped.push({ name: oldBackup, reason: 'error', code: error.code ?? null, message: error.message });
                process.stderr.write(`Archiving ${oldBackup} failed: ${error.message}. The release continues and restart archives the version later.\n`);
            }
        }
    }
    const backup = oldLatest && oldLatest !== label ? oldLatest : null;
    if (releaseLayout.legacy) {
        index.versions = (index.versions ?? []).filter(candidate => candidate.name === label || candidate.name === backup);
    }
    index.roles = { latest: label, backup, archived: [] };
    writeJson(indexPath, index);
    let packaging = { packaged: false };
    if (!releaseLayout.legacy) {
        const feed = join(ideRoot, 'release', 'prerelease', 'ide', 'feed');
        const ideCli = join(appRoot, 'bin', 'arkcode.mjs');
        // `arkcode release ide` packs the snapshot with its bootstrap CLI, writes the archive and
        // SHA256SUMS into <feed>/ide/<label>/ and merges the feed index. It also injects the
        // artifact into an installed prefix whose components.json lists ide.
        const release = spawnSync(process.execPath, [ideCli, 'release', 'ide', '--from', versionDirectory, '--feed', feed], {
            cwd: appRoot,
            stdio: 'inherit'
        });
        if (release.error) {
            fail(`arkcode release ide failed: ${release.error.message}`);
        }
        if (release.status !== 0) {
            fail(`arkcode release ide failed with ${release.status === null ? 'a signal' : `exit code ${release.status}`}.`);
        }
        const releaseDirectory = join(feed, 'ide', label);
        const sumsPath = join(releaseDirectory, 'SHA256SUMS');
        if (!existsSync(sumsPath)) {
            fail(`arkcode release ide did not write ${sumsPath}.`);
        }
        const archiveName = readdirSync(releaseDirectory).find(name => /\.(tar\.gz|zip)$/.test(name)) ?? null;
        if (!archiveName) {
            fail(`arkcode release ide wrote no archive into ${releaseDirectory}.`);
        }
        const sums = parseSha256Sums(readFileSync(sumsPath, 'utf8'), sumsPath);
        const recordedHash = sums.get(archiveName) ?? null;
        if (recordedHash === null) {
            fail(`${sumsPath} lists no entry for ${archiveName}.`);
        }
        const actualHash = await sha256File(join(releaseDirectory, archiveName));
        if (actualHash !== recordedHash) {
            fail(`${archiveName} hashes to ${actualHash}, and ${sumsPath} records ${recordedHash}.`);
        }
        const feedIndexPath = join(feed, 'index.json');
        const feedIndex = readJson(feedIndexPath, null);
        if (!(feedIndex?.components?.ide ?? []).includes(label)) {
            fail(`The feed index ${feedIndexPath} does not list ide ${label}.`);
        }
        packaging = {
            packaged: true,
            feed,
            release: releaseDirectory,
            archive: join(releaseDirectory, archiveName),
            sha256Sums: sumsPath,
            index: feedIndexPath
        };
    }
    return {
        snapshot: versionDirectory,
        manifest: join(versionDirectory, 'RELEASE.json'),
        roles: index.roles,
        archived,
        archiveSkipped,
        ...packaging
    };
}

/**
 * Service branch of a prerelease: write the service and Web package versions, build the Web UI and
 * the service bundle with the fast build steps for those two packages, stage a complete release
 * payload, then let `arkcode release service --from <staged directory>` write
 * <feed>/agent-service/<label>/ with the archive, SHA256SUMS and the merged feed index.
 *
 * The version write comes first, because both the release builder and `arkcode release service` name
 * the staged directory and the release directory from packages/agent-service/package.json.
 *
 * The builder receives release/prerelease/service/stage/<label> as its output directory.
 * --no-archive skips a redundant archive; the final stdout line identifies the staged payload.
 *
 * The builder runs with --no-smoke and --allow-dirty: the smoke check installs into a temporary
 * prefix and starts a service, which belongs to verification and not to a prerelease run, and the
 * prerelease command writes the package versions before building.
 */
async function prereleaseService(label) {
    writeServiceVersions(label);
    const { logPath } = await runBuildScript({ steps: serviceBuildSteps(), name: `service-${label}`, mode: 'service', stageRoot: serviceRoot });
    const webEntry = join(appRoot, 'lib', 'agents-web', 'index.html');
    if (!existsSync(webEntry)) {
        fail(`The Web build did not write ${webEntry}. See ${logPath}.`);
    }
    const serviceEntry = join(appRoot, 'packages', 'agent-service', 'dist', 'index.js');
    if (!existsSync(serviceEntry)) {
        fail(`The service build did not write ${serviceEntry}. See ${logPath}.`);
    }
    const feed = join(serviceRoot, 'feed');
    const stageRoot = join(serviceRoot, 'stage', label);
    const releaseBuilder = join(appRoot, 'scripts', 'build-release.mjs');
    const staging = spawnSync(process.execPath, [releaseBuilder, '--component', 'service', '--output', stageRoot, '--no-smoke', '--no-archive', '--allow-dirty'], {
        cwd: appRoot,
        encoding: 'utf8'
    });
    if (staging.stdout) {
        process.stdout.write(staging.stdout);
    }
    if (staging.stderr) {
        process.stderr.write(staging.stderr);
    }
    if (staging.error) {
        fail(`node scripts/build-release.mjs --component service failed: ${staging.error.message}`);
    }
    if (staging.status !== 0) {
        fail(`node scripts/build-release.mjs --component service failed with ${staging.status === null ? 'a signal' : `exit code ${staging.status}`}.`);
    }
    const printedStage = (staging.stdout ?? '').split(/\r?\n/).map(line => line.trim()).filter(Boolean).pop() ?? '';
    if (!printedStage) {
        fail('node scripts/build-release.mjs printed no staged directory path, so the staged release directory is unknown.');
    }
    const stageDirectory = isAbsolute(printedStage) ? printedStage : resolve(appRoot, printedStage);
    if (!existsSync(join(stageDirectory, 'RELEASE.json'))) {
        fail(`The staged release directory ${stageDirectory} has no RELEASE.json.`);
    }
    const serviceCli = join(appRoot, 'bin', 'arkcode.mjs');
    // `arkcode release service` reads both component package versions, writes the archive and
    // SHA256SUMS into <feed>/agent-service/<label>/ and merges the feed index. With --from it takes
    // the payload and RELEASE.json from the staged directory.
    const release = spawnSync(process.execPath, [serviceCli, 'release', 'service', '--from', stageDirectory, '--feed', feed], {
        cwd: appRoot,
        stdio: 'inherit'
    });
    if (release.error) {
        fail(`arkcode release service failed: ${release.error.message}`);
    }
    if (release.status !== 0) {
        fail(`arkcode release service failed with ${release.status === null ? 'a signal' : `exit code ${release.status}`}.`);
    }
    const releaseDirectory = join(feed, 'agent-service', label);
    const sumsPath = join(releaseDirectory, 'SHA256SUMS');
    if (!existsSync(sumsPath)) {
        fail(`arkcode release service did not write ${sumsPath}.`);
    }
    const archiveName = readdirSync(releaseDirectory).find(name => /\.(tar\.gz|zip)$/.test(name)) ?? null;
    if (!archiveName) {
        fail(`arkcode release service wrote no archive into ${releaseDirectory}.`);
    }
    // `arkcode release service` keeps RELEASE.json inside this archive rather than beside it, so the
    // check reads the SHA256SUMS entry and hashes the published archive instead. The manifest
    // helper is unusable here: it lists a 53 MB service archive through a pipe and overruns the
    // buffer of that command.
    const sums = parseSha256Sums(readFileSync(sumsPath, 'utf8'), sumsPath);
    const recordedHash = sums.get(archiveName) ?? null;
    if (recordedHash === null) {
        fail(`${sumsPath} lists no entry for ${archiveName}.`);
    }
    const actualHash = await sha256File(join(releaseDirectory, archiveName));
    if (actualHash !== recordedHash) {
        fail(`${archiveName} hashes to ${actualHash}, and ${sumsPath} records ${recordedHash}.`);
    }
    const feedIndexPath = join(feed, 'index.json');
    const feedIndex = readJson(feedIndexPath, null);
    if (!(feedIndex?.components?.['agent-service'] ?? []).includes(label)) {
        fail(`The feed index ${feedIndexPath} does not list agent-service ${label}.`);
    }
    return {
        feed,
        stage: stageDirectory,
        release: releaseDirectory,
        archive: join(releaseDirectory, archiveName),
        sha256Sums: join(releaseDirectory, 'SHA256SUMS'),
        index: feedIndexPath,
        buildLog: logPath
    };
}

/**
 * Development stage 3: create one development version per component, build that component
 * deliverable, then commit and push the whole run as one commit.
 */
async function prereleaseCommand(rawOptions) {
    const options = parsePrereleaseOptions(rawOptions);
    const targets = [];
    if (options.component !== 'service') {
        targets.push(nextComponentLabel('ide', options));
    }
    if (options.component !== 'ide') {
        targets.push(nextComponentLabel('service', options));
    }
    for (const target of targets) {
        if (target.label === target.current) {
            fail(`prerelease needs a label different from the current ${target.component} version ${target.current}.`);
        }
    }
    const ideTarget = targets.find(target => target.component === 'ide') ?? null;
    const serviceTarget = targets.find(target => target.component === 'service') ?? null;
    const commitMessage = ideTarget && serviceTarget
        ? `prerelease(ide+service): ${ideTarget.label} / ${serviceTarget.label}`
        : ideTarget
            ? `prerelease(ide): ${ideTarget.label}`
            : `prerelease(service): ${serviceTarget.label}`;
    const feed = join(serviceRoot, 'feed');
    const commands = prereleaseCommands({ ideLabel: ideTarget?.label, serviceLabel: serviceTarget?.label, feed });
    let ideReport = ideTarget
        ? { current: ideTarget.current, label: ideTarget.label, writes: ['app/package.json'], lockMirrors: ['app/package-lock.json'] }
        : null;
    let serviceReport = serviceTarget
        ? {
            current: serviceTarget.current,
            label: serviceTarget.label,
            writes: ['app/packages/agent-service/package.json', 'app/packages/agents-web/package.json'],
            lockMirrors: ['app/package-lock.json']
        }
        : null;
    if (options.dryRun) {
        process.stdout.write(`${JSON.stringify({
            prerelease: { component: options.component, commitMessage, dryRun: true },
            ide: ideReport,
            service: serviceReport,
            roles: readJson(indexPath, { versions: [], roles: {} }).roles ?? {},
            archived: [],
            archiveSkipped: [],
            feed,
            commands,
            submission: null
        }, null, 2)}\n`);
        return;
    }
    if (ideTarget) {
        ideReport = { ...ideReport, ...(await prereleaseIde(ideTarget.label)) };
    }
    if (serviceTarget) {
        serviceReport = { ...serviceReport, ...(await prereleaseService(serviceTarget.label)) };
    }
    const submission = submitVersion(commitMessage);
    if (!submission.ok) {
        fail(`The prerelease of ${options.component} failed at the git ${submission.step} step: ${submission.error}`);
    }
    process.stdout.write(`${JSON.stringify({
        prerelease: { component: options.component, commitMessage },
        ide: ideReport,
        service: serviceReport,
        roles: readJson(indexPath, { versions: [], roles: {} }).roles ?? {},
        archived: ideReport?.archived ?? [],
        archiveSkipped: ideReport?.archiveSkipped ?? [],
        feed,
        commands,
        submission
    }, null, 2)}\n`);
}

function listState() {
    const index = readJson(indexPath, { versions: [] });
    const roles = index.roles ?? {};
    const running = readJson(runningPath, { instances: [] });
    const versions = (index.versions ?? []).map(entry => ({
        name: entry.name,
        createdAt: entry.createdAt,
        status: entry.status ?? null,
        stable: entry.stable === true,
        buildMode: entry.buildMode ?? null,
        buildLog: entry.buildLog ?? null,
        commit: entry.git?.commit,
        branch: entry.git?.branch,
        dirty: entry.git?.dirty,
        exists: existsSync(releaseLayout.dir(entry.name))
    }));
    const instances = (running.instances ?? []).map(entry => ({
        ...entry,
        alive: isAlive(entry.pid)
    }));
    process.stdout.write(`${JSON.stringify({ versionsRoot, roles, versions, instances }, null, 2)}\n`);
}

function aliveInstances() {
    const running = readJson(runningPath, { instances: [] });
    return (running.instances ?? []).filter(entry => isAlive(entry.pid));
}

let cdpMessageId = 0;

async function openCdpSocket(url, timeoutMilliseconds = 5000) {
    const socket = new WebSocket(url);
    await new Promise((resolvePromise, rejectPromise) => {
        const timer = setTimeout(() => {
            try {
                socket.close();
            } catch {
                // The socket may already be closed.
            }
            rejectPromise(new Error(`Timed out opening ${url}.`));
        }, timeoutMilliseconds);
        socket.addEventListener('open', () => {
            clearTimeout(timer);
            resolvePromise();
        }, { once: true });
        socket.addEventListener('error', () => {
            clearTimeout(timer);
            rejectPromise(new Error(`Failed to open ${url}.`));
        }, { once: true });
    });
    return socket;
}

async function sendCdpCommand(socket, method, params = {}, timeoutMilliseconds = 5000) {
    const id = ++cdpMessageId;
    return await new Promise((resolvePromise, rejectPromise) => {
        const onMessage = event => {
            let message;
            try {
                message = JSON.parse(String(event.data));
            } catch {
                return;
            }
            if (message.id !== id) {
                return;
            }
            clearTimeout(timer);
            socket.removeEventListener('message', onMessage);
            if (message.error) {
                rejectPromise(new Error(`${method}: ${message.error.message}`));
            } else {
                resolvePromise(message.result);
            }
        };
        const timer = setTimeout(() => {
            socket.removeEventListener('message', onMessage);
            rejectPromise(new Error(`Timed out on ${method}.`));
        }, timeoutMilliseconds);
        socket.addEventListener('message', onMessage);
        socket.send(JSON.stringify({ id, method, params }));
    });
}

function activateWindow(pid) {
    // macOS activates the app bundle and needs no pid.
    if (process.platform === 'darwin') {
        return activateMacWindow();
    }
    if (!isWindows || !Number.isInteger(pid) || pid <= 0) {
        return null;
    }
    // CDP Page.bringToFront focuses the target page, but Windows can keep another
    // application in the foreground because the launcher is a background process.
    // This best-effort activation raises the Electron window that belongs to the
    // launcher pid. The ALT key unlocks SetForegroundWindow for a background process.
    const script = [
        "$ErrorActionPreference = 'SilentlyContinue'",
        'Add-Type @"',
        'using System;',
        'using System.Runtime.InteropServices;',
        'using System.Text;',
        'public class ArkFocus {',
        '    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);',
        '    [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);',
        '    [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int command);',
        '    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);',
        '    [DllImport("user32.dll")] public static extern void keybd_event(byte virtualKey, byte scanCode, uint flags, UIntPtr extraInfo);',
        '    [DllImport("user32.dll")] public static extern bool SwitchToThisWindow(IntPtr hWnd, bool altTab);',
        '    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();',
        '    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);',
        '    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);',
        '}',
        '"@',
        `$targetPid = ${pid}`,
        '$target = Get-Process electron | Where-Object { $_.MainWindowHandle -ne 0 } | Where-Object { (Get-CimInstance Win32_Process -Filter "ProcessId = $($_.Id)").ParentProcessId -eq $targetPid } | Select-Object -First 1',
        'if (-not $target) { Write-Output "no-window"; exit 0 }',
        '$handle = $target.MainWindowHandle',
        'if ([ArkFocus]::IsIconic($handle)) { [void][ArkFocus]::ShowWindowAsync($handle, 9) }',
        '[ArkFocus]::keybd_event(0x12, 0, 0, [UIntPtr]::Zero)',
        '[ArkFocus]::keybd_event(0x12, 0, 2, [UIntPtr]::Zero)',
        '[void][ArkFocus]::SetForegroundWindow($handle)',
        '[void][ArkFocus]::BringWindowToTop($handle)',
        '[void][ArkFocus]::SwitchToThisWindow($handle, $true)',
        'Start-Sleep -Milliseconds 200',
        '$foreground = [ArkFocus]::GetForegroundWindow()',
        '$foregroundPid = 0',
        '[void][ArkFocus]::GetWindowThreadProcessId($foreground, [ref]$foregroundPid)',
        '$builder = New-Object System.Text.StringBuilder 512',
        '[void][ArkFocus]::GetWindowText($foreground, $builder, 512)',
        'Write-Output (ConvertTo-Json @{ windowPid = $target.Id; foregroundPid = $foregroundPid; foregroundTitle = $builder.ToString() } -Compress)'
    ].join('\n');
    try {
        const result = spawnSync('powershell.exe', [
            '-NoProfile',
            '-NonInteractive',
            '-ExecutionPolicy', 'Bypass',
            '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')
        ], { encoding: 'utf8', timeout: 15000 });
        const lines = (result.stdout ?? '').trim().split('\n').map(line => line.trim()).filter(Boolean);
        const output = lines.at(-1) ?? '';
        if (!output || output === 'no-window') {
            return output ? { status: output } : null;
        }
        return JSON.parse(output);
    } catch {
        return null;
    }
}

/**
 * Raises the development Electron app on macOS. `open -a` activates the running bundle without
 * the Accessibility permission that System Events needs; every window of the bundle comes forward,
 * which matches the single-instance rule of the launcher.
 */
function activateMacWindow() {
    const bundle = join(appRoot, 'node_modules', 'electron', 'dist', 'Electron.app');
    if (!existsSync(bundle)) {
        return { status: 'no-bundle' };
    }
    const result = spawnSync('open', ['-a', bundle], { encoding: 'utf8', timeout: 15000 });
    return { status: result.status === 0 ? 'activated' : 'failed', bundle, error: (result.stderr ?? '').trim() || undefined };
}

/** Lists the descendants of a process, read from the process table before any process exits. */
function descendantPids(rootPid) {
    const result = spawnSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' });
    const children = new Map();
    for (const line of (result.stdout ?? '').split('\n')) {
        const [pid, ppid] = line.trim().split(/\s+/).map(Number);
        if (!Number.isInteger(pid) || !Number.isInteger(ppid)) {
            continue;
        }
        if (!children.has(ppid)) {
            children.set(ppid, []);
        }
        children.get(ppid).push(pid);
    }
    const descendants = [];
    const pending = [rootPid];
    while (pending.length > 0) {
        for (const child of children.get(pending.pop()) ?? []) {
            descendants.push(child);
            pending.push(child);
        }
    }
    return descendants;
}

/**
 * Stops a launched instance with its child processes and returns the tool output.
 *
 * Windows ends the process tree with taskkill. Elsewhere the process tree is collected first,
 * because the Theia backend runs detached in its own process group and outlives the Electron main
 * process. Every process and its group receive SIGTERM, and SIGKILL after a grace period.
 */
function killProcessTree(pid) {
    if (isWindows) {
        const result = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { encoding: 'utf8' });
        return `${result.stdout ?? ''}${result.stderr ?? ''}`.trim();
    }
    const tree = [pid, ...descendantPids(pid)];
    const signalAll = signal => {
        for (const target of tree) {
            for (const id of [-target, target]) {
                try {
                    process.kill(id, signal);
                } catch {
                    // The process or the group is already gone, or the process leads no group.
                }
            }
        }
    };
    if (!tree.some(isAlive)) {
        return `Process ${pid} is not running.`;
    }
    signalAll('SIGTERM');
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && tree.some(isAlive)) {
        spawnSync('sleep', ['0.2']);
    }
    if (tree.some(isAlive)) {
        signalAll('SIGKILL');
        return `Process tree ${pid} (${tree.length} processes) killed after the SIGTERM grace period.`;
    }
    return `Process tree ${pid} (${tree.length} processes) terminated.`;
}

async function waitForRenderablePage(port, timeoutMilliseconds = 60000) {
    const deadline = Date.now() + timeoutMilliseconds;
    let lastError = '';
    while (Date.now() < deadline) {
        try {
            const targets = await fetchJson(`http://127.0.0.1:${port}/json/list`, 1500);
            const page = targets.find(target => target.type === 'page' && target.url && target.url !== 'about:blank');
            if (page) {
                return page;
            }
        } catch (error) {
            lastError = error.message;
        }
        await delay(250);
    }
    fail(`CDP port ${port} did not expose a loaded page within ${Math.round(timeoutMilliseconds / 1000)}s. ${lastError}`);
}

async function focusPort(port, pid) {
    const page = await waitForRenderablePage(port, 15000);
    const socket = await openCdpSocket(page.webSocketDebuggerUrl);
    let windowActivation = null;
    let state;
    try {
        await sendCdpCommand(socket, 'Page.bringToFront');
        windowActivation = activateWindow(pid);
        await delay(250);
        const evaluation = await sendCdpCommand(socket, 'Runtime.evaluate', {
            expression: '({ visibilityState: document.visibilityState, hasFocus: document.hasFocus(), href: location.href, title: document.title })',
            returnByValue: true
        }).catch(() => undefined);
        state = evaluation?.result?.value;
    } finally {
        try {
            socket.close();
        } catch {
            // The socket may already be closed.
        }
    }
    return {
        port,
        title: page.title,
        url: page.url,
        visibilityState: state?.visibilityState ?? null,
        hasFocus: state?.hasFocus ?? null,
        windowActivation
    };
}

function instanceSummary(entry) {
    return {
        name: entry.name,
        pid: entry.pid,
        versionPath: entry.versionPath,
        workspace: entry.workspace,
        log: entry.log,
        startedAt: entry.startedAt,
        plugins: entry.plugins?.enabled ?? null
    };
}

function resolveVersionTarget(target) {
    if (!target) {
        fail('Provide latest, backup, or a version name.');
    }
    const roles = readJson(indexPath, { versions: [], roles: {} }).roles ?? {};
    const name = target === 'latest' || target === 'backup' ? roles[target] : target;
    if (!name) {
        fail(`Role ${target} is not set in ${indexPath}.`);
    }
    return requireSemver(name, 'The version target');
}

function readLogText(path) {
    try {
        return readFileSync(path, 'utf8');
    } catch {
        return '';
    }
}

function parsePluginCounts(logText) {
    const sync = /Sync of (\d+) plugins/.exec(logText);
    const start = /Start of (\d+) plugins/.exec(logText);
    return {
        syncPlugins: sync ? Number(sync[1]) : null,
        startPlugins: start ? Number(start[1]) : null
    };
}

async function waitForReady(logPath, pid, timeoutMilliseconds = 180000) {
    const deadline = Date.now() + timeoutMilliseconds;
    while (Date.now() < deadline) {
        const logText = readLogText(logPath);
        if (logText.includes("Changed application state from 'initialized_layout' to 'ready'")) {
            return { ready: true, ...parsePluginCounts(logText) };
        }
        if (!isAlive(pid)) {
            return { ready: false, reason: 'exited', ...parsePluginCounts(logText) };
        }
        await delay(500);
    }
    return { ready: false, reason: 'timeout', ...parsePluginCounts(readLogText(logPath)) };
}

function requireWorkspaceDirectory(workspaceDirectory, abort = fail) {
    if (workspaceDirectory === '') {
        abort('Workspace directory cannot be empty.');
    }
    const workspace = resolve(workspaceDirectory ?? workspaceRoot);
    let info;
    try {
        info = statSync(workspace, { throwIfNoEntry: false });
    } catch (error) {
        abort(`Cannot inspect workspace directory ${workspace}: ${error.message}`);
    }
    if (!info) {
        abort(`Workspace does not exist: ${workspace}`);
    }
    if (!info.isDirectory()) {
        abort(`Workspace must be a directory: ${workspace}`);
    }
    return workspace;
}

/** Returns the Theia configuration directory, honoring a trimmed THEIA_CONFIG_DIR override. */
function theiaConfigDirectory() {
    const override = typeof process.env.THEIA_CONFIG_DIR === 'string' ? process.env.THEIA_CONFIG_DIR.trim() : '';
    return override || join(arkHomeDirectory(), 'theia');
}

/**
 * Reads recentworkspace.json and returns the first recorded file URI whose path is an existing
 * directory, or undefined when no recorded workspace is usable. A read or parse failure counts
 * as no usable workspace.
 */
function lastRecentWorkspaceDirectory() {
    let entries;
    try {
        const parsed = JSON.parse(readFileSync(join(theiaConfigDirectory(), 'recentworkspace.json'), 'utf8'));
        entries = Array.isArray(parsed?.recentRoots) ? parsed.recentRoots : [];
    } catch {
        return undefined;
    }
    for (const entry of entries) {
        if (typeof entry !== 'string') {
            continue;
        }
        let url;
        try {
            url = new URL(entry);
        } catch {
            continue;
        }
        if (url.protocol !== 'file:') {
            continue;
        }
        let directory;
        try {
            directory = fileURLToPath(url);
        } catch {
            continue;
        }
        try {
            if (statSync(directory, { throwIfNoEntry: false })?.isDirectory() === true) {
                return directory;
            }
        } catch {
            // A path the process cannot inspect is skipped.
        }
    }
    return undefined;
}

async function startUserVersion(target, workspaceDirectory, cdpPort, settings = {}) {
    const exitOnFailure = settings.exitOnFailure !== false;
    const allowOtherInstances = settings.allowOtherInstances === true;
    // The IDE update restarts every recorded workspace after it stopped those instances, so it
    // needs a variant that reports a failed start instead of exiting inside the transaction.
    const abort = message => {
        if (exitOnFailure) {
            fail(message);
        }
        throw new Error(message);
    };
    const requestedWorkspace = workspaceDirectory === undefined
        ? (lastRecentWorkspaceDirectory() ?? workspaceRoot)
        : workspaceDirectory;
    const workspace = requireWorkspaceDirectory(requestedWorkspace, abort);
    const name = resolveVersionTarget(target);
    const versionDirectory = releaseLayout.dir(name);
    const entryPoint = join(versionDirectory, 'lib', 'backend', 'electron-main.js');
    if (!existsSync(entryPoint)) {
        abort(`Version ${name} has no lib/backend/electron-main.js at ${entryPoint}.`);
    }
    const cliPath = electronCliFor(versionDirectory);
    if (!existsSync(cliPath)) {
        abort(`Electron CLI not found at ${cliPath}.`);
    }
    const live = aliveInstances();
    if (live.length > 0 && !allowOtherInstances) {
        const targetInstance = live.find(entry => entry.name === name);
        if (targetInstance) {
            if (exitOnFailure) {
                process.stdout.write(`${JSON.stringify({ action: 'already-running', ...instanceSummary(targetInstance) }, null, 2)}\n`);
                throw new LauncherExit();
            }
            abort(`Version ${name} is already running (pid ${targetInstance.pid}).`);
        }
        const running = live.map(instanceSummary);
        if (exitOnFailure) {
            process.stdout.write(`${JSON.stringify({ action: 'blocked', target: name, running }, null, 2)}\n`);
            fail(`Version ${running.map(entry => entry.name).join(', ')} is running. Close it, run \`arkcode update ide --to ${name}\` to switch to ${name}, or run preview to start a second instance.`);
        }
        abort(`Version ${running.map(entry => entry.name).join(', ')} is running. Close it before starting ${name}.`);
    }
    const layout = ensurePluginLayout(versionDirectory);
    // Excluded plugin directories are pruned before the enabled links are regenerated, so a
    // version package.json that excludes a plugin never links it into plugins-enabled.
    const excludeIds = versionPluginExcludeIds(versionDirectory);
    const excludedDirectories = excludedPluginDirectories(pluginsRoot, excludeIds);
    let movedExcludedPlugins = [];
    try {
        const pruned = pruneExcludedPlugins({
            pluginsRoot,
            packageJsonPath: join(versionDirectory, 'package.json'),
            recycleRoot: join(ideRoot, '.recycle_bin')
        });
        movedExcludedPlugins = pruned.moved;
    } catch (error) {
        process.stderr.write(`Pruning excluded plugins failed: ${error.message}\n`);
    }
    for (const moved of movedExcludedPlugins) {
        process.stderr.write(`Moved excluded plugin ${moved.directory} to ${moved.to}\n`);
        if (!excludedDirectories.includes(moved.directory)) {
            excludedDirectories.push(moved.directory);
        }
    }
    const excludedSet = new Set(excludedDirectories.map(name => String(name).toLowerCase()));
    // All 93 plugins stay installed in app/plugins. plugins-enabled holds one junction per
    // enabled plugin to app/plugins/<plugin> and is regenerated on every start so plugin-set
    // changes take effect.
    const pluginSet = readPluginSet();
    if (!pluginSet) {
        process.stderr.write(`Plugin set not found at ${pluginSetPath}; enabling every installed plugin.\n`);
    }
    const pluginState = prepareEnabledPlugins(versionDirectory, pluginSet ?? {
        default: installedPluginDirectories()
            .filter(directory => !excludedSet.has(directory.toLowerCase()))
            .map(directory => ({ dir: directory })),
        optional: [],
        enabledExtras: [],
        disabled: []
    }, excludedDirectories);
    if (pluginState.missing.length > 0) {
        process.stderr.write(`Plugin set entries without an installed folder: ${pluginState.missing.join(', ')}\n`);
    }
    if (pluginState.conflicts.length > 0) {
        process.stderr.write(`plugins-enabled entries that are real directories and were left as they are: ${pluginState.conflicts.join(', ')}\n`);
    }
    // The version directory must be the first Electron argument (the app path). The workspace
    // directory is the second argument; the entry shim supplies the plugin location. Only a
    // development start appends the approved remote debugging port, so the user start path keeps
    // exactly two arguments.
    const argumentsForElectron = [versionDirectory, workspace];
    if (cdpPort !== undefined) {
        argumentsForElectron.push(`--remote-debugging-port=${cdpPort}`);
    }
    const command = [process.execPath, cliPath, ...argumentsForElectron].map(part => (part.includes(' ') ? `"${part}"` : part)).join(' ');
    // Each launch opens its own log file under run-logs, named by UTC timestamp and launcher
    // pid, so two launches of the same version directory never share a descriptor and never
    // truncate each other's output. Retention keeps the newest 3 launch logs and moves older
    // ones to the recycle directory. run.log stays as a symlink to the newest launch log, so
    // external tooling and running.json keep resolving it.
    const logDirectory = join(versionDirectory, 'run-logs');
    mkdirSync(logDirectory, { recursive: true });
    const logName = `run-${logFileTimestamp(new Date())}-${process.pid}.log`;
    const logPath = join(logDirectory, logName);
    const logHandle = openSync(logPath, 'w');
    publishRunLogLink(versionDirectory, logName);
    retainRunLogs(versionDirectory, logDirectory, logName);
    // Theia keeps its configuration under ARKCODE_HOME/theia. A caller-provided
    // THEIA_CONFIG_DIR wins, so an explicit override keeps working.
    const theiaConfig = theiaConfigDirectory();
    if (typeof process.env.THEIA_CONFIG_DIR !== 'string' || process.env.THEIA_CONFIG_DIR.trim() === '') {
        mkdirSync(theiaConfig, { recursive: true });
    }
    // macOS takes the application menu title from the CFBundleName of the bundle Electron runs
    // from. The version directory shares the app node_modules tree, so patching the Electron
    // bundle here covers every launch. A failure stays in the launch log and the launch goes on.
    if (isMac) {
        try {
            const patched = patchElectronAppName(versionDirectory);
            if (patched.changed) {
                appendFileSync(logHandle, `Patched Electron.app app name in ${patched.bundle}\n`);
            }
        } catch (error) {
            appendFileSync(logHandle, `Electron.app app name patch failed: ${error.message}\n`);
        }
        try {
            const patched = patchElectronDefaultApp(versionDirectory);
            if (patched.changed) {
                appendFileSync(logHandle, `Patched Electron.app default app in ${patched.bundle}\n`);
            }
        } catch (error) {
            appendFileSync(logHandle, `Electron.app default app patch failed: ${error.message}\n`);
        }
    }
    // The Electron dist resources hold the window icon on Windows and Linux, and the macOS bundle
    // icon lives inside Electron.app, so the icon patch runs on every platform. A failure stays in
    // the launch log and the launch goes on.
    try {
        const patched = patchElectronIcon(versionDirectory);
        if (patched.changed) {
            appendFileSync(logHandle, `Patched Electron icon in ${patched.bundle}\n`);
        }
    } catch (error) {
        appendFileSync(logHandle, `Electron icon patch failed: ${error.message}\n`);
    }
    const child = spawn(process.execPath, [cliPath, ...argumentsForElectron], {
        cwd: versionDirectory,
        detached: true,
        stdio: ['ignore', logHandle, logHandle],
        env: { ...process.env, THEIA_CONFIG_DIR: theiaConfig }
    });
    child.unref();
    closeSync(logHandle);
    const running = readJson(runningPath, { instances: [] });
    running.instances = (running.instances ?? []).filter(entry => isAlive(entry.pid));
    const record = {
        pid: child.pid,
        name,
        versionPath: versionDirectory,
        workspace,
        agentsHome: process.env.ARKCODE_HOME ?? 'default (~/.arkcode)',
        startedAt: new Date().toISOString(),
        log: logPath,
        command,
        plugins: {
            enabled: pluginState.enabled,
            directories: pluginState.directories,
            directory: pluginState.directory,
            targetRoot: pluginState.targetRoot,
            created: pluginState.created,
            reused: pluginState.reused,
            missing: pluginState.missing,
            conflicts: pluginState.conflicts,
            excludedIds: excludeIds,
            excludedDirectories
        },
        pluginsLayout: layout
    };
    if (cdpPort !== undefined) {
        record.cdpPort = cdpPort;
    }
    running.instances.push(record);
    writeJson(runningPath, running);
    const readyState = await waitForReady(logPath, child.pid);
    record.ready = readyState.ready;
    record.syncPlugins = readyState.syncPlugins;
    record.startPlugins = readyState.startPlugins;
    writeJson(runningPath, running);
    if (!readyState.ready) {
        killProcessTree(child.pid);
        running.instances = running.instances.filter(entry => entry.pid !== child.pid || isAlive(entry.pid));
        writeJson(runningPath, running);
        record.readyFailure = readyState.reason;
        if (exitOnFailure) {
            fail(`Version ${name} did not reach the ready state (${readyState.reason}). Log: ${logPath}\n${readLogTail(logPath, 20)}`);
        }
    }
    return record;
}

/** Formats a UTC timestamp as yyyyMMddTHHmmssSSS, so log file names sort chronologically. */
function logFileTimestamp(date) {
    const pad = (value, width) => String(value).padStart(width, '0');
    const year = date.getUTCFullYear();
    const month = pad(date.getUTCMonth() + 1, 2);
    const day = pad(date.getUTCDate(), 2);
    const hours = pad(date.getUTCHours(), 2);
    const minutes = pad(date.getUTCMinutes(), 2);
    const seconds = pad(date.getUTCSeconds(), 2);
    const milliseconds = pad(date.getUTCMilliseconds(), 3);
    return `${year}${month}${day}T${hours}${minutes}${seconds}${milliseconds}`;
}

/**
 * Points <versionDirectory>/run.log at the given launch log through a temporary link and a rename,
 * so a reader never sees a missing or partial link. A failure leaves the previous link in place
 * and the launch keeps the real log path, so a missing symlink never fails the launch.
 */
function publishRunLogLink(versionDirectory, logName) {
    const latestPath = join(versionDirectory, 'run.log');
    const temporaryPath = join(versionDirectory, `run.log.tmp-${process.pid}`);
    const removeTemporary = () => {
        try {
            unlinkSync(temporaryPath);
        } catch {
            // The temporary link is absent or already renamed onto run.log.
        }
    };
    try {
        removeTemporary();
        symlinkSync(join('run-logs', logName), temporaryPath);
        try {
            renameSync(temporaryPath, latestPath);
        } catch {
            unlinkSync(latestPath);
            renameSync(temporaryPath, latestPath);
        }
        return true;
    } catch (error) {
        removeTemporary();
        process.stderr.write(`Updating ${latestPath} failed: ${error.message}\n`);
        return false;
    }
}

const RUN_LOG_NAME = /^run-(\d{8}T\d{9})-(\d+)\.log$/;
const RUN_LOG_RETENTION = 3;

/** Returns basePath, or basePath with a numeric suffix when an entry already exists there. */
function uniqueRunLogPath(basePath) {
    if (lstatSync(basePath, { throwIfNoEntry: false }) === undefined) return basePath;
    let suffix = 2;
    while (lstatSync(`${basePath}-${suffix}`, { throwIfNoEntry: false }) !== undefined) suffix += 1;
    return `${basePath}-${suffix}`;
}

/**
 * Keeps the newest 3 launch logs in logDirectory and moves older ones into the recycle directory,
 * sorted by the UTC timestamp inside the file name. The log of the current launch and the newest
 * log always stay in place.
 */
function retainRunLogs(versionDirectory, logDirectory, currentLogName) {
    const candidates = readdirSync(logDirectory)
        .filter(name => RUN_LOG_NAME.test(name))
        .map(name => ({ name, timestamp: RUN_LOG_NAME.exec(name)[1], pid: Number(RUN_LOG_NAME.exec(name)[2]) }))
        .sort((left, right) => {
            if (left.timestamp !== right.timestamp) return left.timestamp < right.timestamp ? -1 : 1;
            if (left.pid !== right.pid) return left.pid - right.pid;
            return left.name < right.name ? -1 : 1;
        });
    const keep = new Set(candidates.slice(-RUN_LOG_RETENTION).map(entry => entry.name));
    keep.add(currentLogName);
    const moveOut = candidates.filter(entry => !keep.has(entry.name));
    if (moveOut.length === 0) return [];
    const recycleRoot = join(ideRoot, '.recycle_bin');
    const recycleBase = join(recycleRoot, `run-logs-${basename(versionDirectory)}`);
    let recycleDirectory;
    const moved = [];
    for (const entry of moveOut) {
        const from = join(logDirectory, entry.name);
        try {
            if (!recycleDirectory) {
                checkDirectory(ideRoot, recycleRoot);
                mkdirSync(recycleRoot, { recursive: true });
                recycleDirectory = uniqueRunLogPath(recycleBase);
                mkdirSync(recycleDirectory, { recursive: true });
            }
            const to = uniqueRunLogPath(join(recycleDirectory, entry.name));
            renameSync(from, to);
            moved.push({ from, to });
        } catch (error) {
            process.stderr.write(`Moving the old launch log ${entry.name} failed: ${error.message}\n`);
        }
    }
    return moved;
}

/**
 * Resolves the Electron CLI for a version directory. An installed IDE release carries its own
 * Electron under node_modules/electron; a source snapshot links app/node_modules, so both resolve
 * to the app Electron CLI.
 */
function electronCliFor(versionDirectory) {
    const versionCli = join(versionDirectory, 'node_modules', 'electron', 'cli.js');
    return existsSync(versionCli) ? versionCli : electronCli;
}

async function switchVersion(target, cdpPort) {
    const record = await startUserVersion(target, workspaceRoot, cdpPort);
    process.stdout.write(`${JSON.stringify({ action: 'started', switchedTo: record.name, ...instanceSummary(record), ready: record.ready, syncPlugins: record.syncPlugins, startPlugins: record.startPlugins }, null, 2)}\n`);
}

/**
 * Starts the current app/lib build as an extra instance beside the running ones.
 * The default label carries the -preview suffix, so a preview never becomes the latest or backup
 * role. A live instance with the same label answers already-running; otherwise snapshotVersion
 * moves an older release/preview/<label> aside, which keeps repeated preview runs working.
 */
async function previewVersion(workspaceDirectory, cdpPort, label) {
    const workspace = requireWorkspaceDirectory(workspaceDirectory);
    const previewLabel = requireSemver(label ?? `${appVersion()}-preview`, 'preview --label');
    const live = aliveInstances();
    const existing = live.find(entry => entry.name === previewLabel);
    if (existing) {
        process.stdout.write(`${JSON.stringify({ action: 'already-running', ...instanceSummary(existing) }, null, 2)}\n`);
        return;
    }
    if (live.length > 0) {
        process.stderr.write(`Version ${live.map(entry => entry.name).join(', ')} is running. preview starts ${previewLabel} as a second instance and leaves them running.\n`);
    }
    await snapshotVersion(previewLabel, 'preview', { preview: true });
    const record = await startUserVersion(previewLabel, workspace, cdpPort, { allowOtherInstances: true });
    process.stdout.write(`${JSON.stringify(record, null, 2)}\n`);
    process.stdout.write(`node ${join(scriptDirectory, 'arkcode.mjs')} stop ${previewLabel}\n`);
}

function parseWaitSeconds(value) {
    if (value === undefined) {
        return 5;
    }
    if (!/^\d+$/.test(String(value))) {
        fail('restart --wait takes a whole number of seconds.');
    }
    return Number(value);
}

/**
 * The CDP port comes from a development command line only. It has to be a whole number in the
 * TCP port range, and the launcher reports a bad value before it stops or starts any process.
 */
function parseCdpPort(value) {
    if (value === undefined) {
        return undefined;
    }
    if (!/^\d+$/.test(String(value))) {
        fail(`--cdp takes a whole port number from 1 to 65535, and got ${value}.`);
    }
    const port = Number(value);
    if (port < 1 || port > 65535) {
        fail(`--cdp takes a whole port number from 1 to 65535, and got ${value}.`);
    }
    return port;
}

/**
 * Move every version directory that holds neither the latest role, the backup role, nor the
 * version being started into versions/archive. `prerelease` leaves a version in place when the
 * running instance holds its directory, and this cleanup archives it after the instances are
 * stopped. Best effort: a failed rename prints a warning and the restart continues.
 */
function archiveOrphanVersions(keepName) {
    const roles = readJson(indexPath, { versions: [], roles: {} }).roles ?? {};
    const keep = new Set([roles.latest, roles.backup, keepName].filter(Boolean));
    const archiveRoot = join(versionsRoot, 'archive');
    let entries;
    try {
        entries = readdirSync(versionsRoot, { withFileTypes: true });
    } catch (error) {
        process.stderr.write(`Cannot read ${versionsRoot} to archive old versions: ${error.message}\n`);
        return [];
    }
    const archived = [];
    const liveNames = new Set(aliveInstances().map(instance => instance.name));
    for (const entry of entries) {
        if (!entry.isDirectory() || !isSemver(entry.name) || keep.has(entry.name)) {
            continue;
        }
        if (pathEntryExists(join(archiveRoot, entry.name))) {
            continue;
        }
        if (liveNames.has(entry.name)) {
            process.stderr.write(`Version ${entry.name} is still running, so it stays out of the archive.\n`);
            continue;
        }
        try {
            if (moveVersionToArchive(entry.name)) {
                archived.push(entry.name);
            }
        } catch (error) {
            process.stderr.write(`Archiving ${entry.name} failed: ${error.message}\n`);
        }
    }
    return archived;
}

async function restartVersion(options, positional) {
    const unknownOptions = Object.keys(options).filter(key => key !== 'wait' && key !== 'cdp');
    if (unknownOptions.length > 0) {
        fail(`restart does not take --${unknownOptions[0]}.`);
    }
    if (positional.length > 2) {
        fail('Usage: arkcode.mjs restart [<latest|backup|name>] [workspace] [--wait <seconds>] [--cdp <port>]');
    }
    const target = positional[0] ?? 'latest';
    const waitSeconds = parseWaitSeconds(options.wait);
    // The port check runs before the stop step, so a bad value leaves the live instance alone.
    const cdpPort = parseCdpPort(options.cdp);
    const name = resolveVersionTarget(target);
    // The live instances are known before the workspace is resolved, so a restart without an
    // explicit workspace reopens the workspace a running instance already uses.
    const live = aliveInstances();
    let requestedWorkspace = positional[1];
    if (requestedWorkspace === undefined) {
        const liveWithWorkspace = live.find(entry => typeof entry.workspace === 'string' && entry.workspace !== '');
        requestedWorkspace = liveWithWorkspace?.workspace ?? lastRecentWorkspaceDirectory() ?? workspaceRoot;
    }
    const workspace = requireWorkspaceDirectory(requestedWorkspace);
    const stopped = live.length > 0 ? stopInstances(live.map(entry => entry.name)) : [];
    if (stopped.length > 0) {
        process.stdout.write(`Stopped ${stopped.map(entry => `${entry.name} (pid ${entry.pid})`).join(', ')}. Waiting ${waitSeconds}s before starting ${name}.\n`);
        await delay(waitSeconds * 1000);
    } else {
        process.stdout.write(`No live instance to stop. Starting ${name} without a wait.\n`);
    }
    const archived = releaseLayout.legacy ? archiveOrphanVersions(name) : [];
    const record = await startUserVersion(name, workspace, cdpPort);
    process.stdout.write(`${JSON.stringify({ action: 'started', restartedTo: record.name, ...instanceSummary(record), ready: record.ready, syncPlugins: record.syncPlugins, startPlugins: record.startPlugins, stopped, archived }, null, 2)}\n`);
}

function versionCandidates() {
    const index = readJson(indexPath, { versions: [] });
    return (index.versions ?? []).filter(entry => existsSync(join(releaseLayout.dir(entry.name), 'lib', 'backend', 'electron-main.js')));
}

async function rollbackVersion(options) {
    const cdpPort = parseCdpPort(options.cdp);
    const candidates = versionCandidates();
    if (candidates.length === 0) {
        fail('No existing version snapshots to roll back to.');
    }
    const roles = readJson(indexPath, { versions: [], roles: {} }).roles ?? {};
    let target;
    let reason;
    if (options.to) {
        target = candidates.find(entry => entry.name === options.to);
        if (!target) {
            fail(`Version ${options.to} is not an existing snapshot.`);
        }
        reason = 'explicit --to';
    } else if (roles.backup && candidates.some(entry => entry.name === roles.backup)) {
        target = candidates.find(entry => entry.name === roles.backup);
        reason = 'backup role';
    } else {
        target = candidates.find(entry => entry.stable === true);
        reason = 'stable';
        if (!target) {
            const good = candidates
                .filter(entry => entry.status === 'good')
                .sort((left, right) => String(right.createdAt ?? '').localeCompare(String(left.createdAt ?? '')));
            target = good[0];
            reason = 'most recent good';
        }
        if (!target) {
            target = [...candidates].sort((left, right) => String(left.createdAt ?? '').localeCompare(String(right.createdAt ?? '')))[0];
            reason = 'oldest existing';
        }
    }
    const record = await startUserVersion(target.name, workspaceRoot, cdpPort);
    process.stdout.write(`${JSON.stringify({ action: 'started', rollbackTo: record.name, reason, ...instanceSummary(record), ready: record.ready, syncPlugins: record.syncPlugins, startPlugins: record.startPlugins }, null, 2)}\n`);
}

function markVersion(name, kind) {
    if (!name) {
        fail(`Provide the version name to mark as ${kind}.`);
    }
    const index = readJson(indexPath, { versions: [] });
    const entry = (index.versions ?? []).find(candidate => candidate.name === name);
    if (!entry) {
        fail(`Version ${name} is not in ${indexPath}.`);
    }
    entry.status = 'good';
    if (kind === 'stable') {
        for (const candidate of index.versions) {
            delete candidate.stable;
        }
        entry.stable = true;
    }
    writeJson(indexPath, index);
    process.stdout.write(`${JSON.stringify({ marked: kind, version: entry, stableEntries: index.versions.filter(candidate => candidate.stable === true).map(candidate => candidate.name) }, null, 2)}\n`);
}

async function focusTarget(target) {
    if (!target || !/^\d+$/.test(String(target))) {
        fail('Provide the CDP port of a development instance to focus.');
    }
    const port = Number(target);
    if (!await cdpReachable(port)) {
        fail(`No CDP endpoint at port ${port}.`);
    }
    const focus = await focusPort(port);
    process.stdout.write(`${JSON.stringify({ focused: `port:${port}`, cdpPort: port, pid: null, pageUrl: focus.url, pageTitle: focus.title, visibilityState: focus.visibilityState, hasFocus: focus.hasFocus, windowActivation: focus.windowActivation }, null, 2)}\n`);
}

function stopInstances(names) {
    const running = readJson(runningPath, { instances: [] });
    const instances = running.instances ?? [];
    const matches = instances.filter(entry => names.includes(entry.name) && isAlive(entry.pid));
    for (const entry of matches) {
        killProcessTree(entry.pid);
    }
    running.instances = instances.filter(entry => !matches.includes(entry) || isAlive(entry.pid));
    writeJson(runningPath, running);
    return matches.map(entry => ({ name: entry.name, pid: entry.pid }));
}

function stopInstance(target) {
    if (!target) {
        fail('Provide a version name or pid to stop.');
    }
    const running = readJson(runningPath, { instances: [] });
    const instances = running.instances ?? [];
    const matches = instances.filter(entry => String(entry.pid) === String(target) || entry.name === target);
    if (matches.length === 0) {
        fail(`No running instance matches ${target}.`);
    }
    for (const entry of matches) {
        const output = killProcessTree(entry.pid);
        process.stdout.write(output ? `${output}\n` : '');
    }
    running.instances = instances.filter(entry => !matches.includes(entry) || isAlive(entry.pid));
    writeJson(runningPath, running);
    process.stdout.write(`Stopped ${matches.map(entry => entry.pid).join(', ')}\n`);
}

// ---------------------------------------------------------------------------------------------
// IDE component updates (design section 7.4)
//
// `update ide` installs and validates a snapshot, stops instances from this installation, switches
// the latest and backup roles, writes <snapshot>/version.json and restarts recorded workspaces.
// `rollback ide` swaps latest and backup instead. Both commands hold <state>/update.lock, write
// <state>/logs/update-<jobId>.log, and record pending, update and failed fields in <state>/index.json.
// Sessions stay on the agent service and the restarted IDE connects to it again.
// ---------------------------------------------------------------------------------------------

const IDE_COMPONENT = 'ide';
const IDE_FEED_SCHEMA_VERSION = 1;
const IDE_GITHUB_API_ORIGIN = 'https://api.github.com';
const IDE_UPDATE_LOCK_PATH = join(stateRoot, 'update.lock');
const IDE_UPDATE_LOGS_ROOT = join(stateRoot, 'logs');
const IDE_STOP_TIMEOUT_MS = 30000;
/** Skips the node-pty load check for fake payload tests alone. */
const IDE_NATIVE_CHECK_SKIP_ENV = 'ARKCODE_IDE_SKIP_NATIVE_CHECK';

function requireInstalledIdeRoot(usage) {
    if (!existsSync(indexPath)) {
        fail(`${usage} requires an installed Ark Code IDE release: ${indexPath} is missing. Run the command from an installed IDE root, or set ARKCODE_IDE_ROOT to that root.`);
    }
}

function arkHomeDirectory() {
    const configured = typeof process.env.ARKCODE_HOME === 'string' ? process.env.ARKCODE_HOME.trim() : '';
    return configured ? resolve(configured) : join(homedir(), '.arkcode');
}

function isPathInsideDirectory(parent, candidate) {
    const relativePath = relative(resolve(parent), resolve(candidate));
    return relativePath !== '' && !relativePath.startsWith('..') && !isAbsolute(relativePath);
}

/** Probes /api/health. The service uses a self-signed certificate, so the probe accepts it. */
function probeServiceHealth({ host, port, useTls, timeoutMilliseconds = 2000 }) {
    return new Promise(resolvePromise => {
        let settled = false;
        const finish = value => {
            if (!settled) {
                settled = true;
                resolvePromise(value);
            }
        };
        const client = useTls ? https : http;
        const request = client.request({
            host,
            port,
            path: '/api/health',
            method: 'GET',
            rejectUnauthorized: false,
            timeout: timeoutMilliseconds
        }, response => {
            let body = '';
            response.setEncoding('utf8');
            response.on('data', chunk => {
                body += chunk;
            });
            response.on('end', () => {
                let parsed = null;
                try {
                    parsed = JSON.parse(body);
                } catch {
                    parsed = null;
                }
                finish({ reachable: response.statusCode === 200 && parsed?.status === 'ok', statusCode: response.statusCode ?? 0, body: parsed });
            });
            response.on('error', () => finish({ reachable: false, statusCode: 0, body: null }));
        });
        request.on('timeout', () => {
            request.destroy();
            finish({ reachable: false, statusCode: 0, body: null });
        });
        request.on('error', () => finish({ reachable: false, statusCode: 0, body: null }));
        request.end();
    });
}

/**
 * Resolves the serviceApi of the agent service an IDE release has to work with. The reachable
 * service wins; when it does not answer /api/health the installed release recorded in
 * components.json provides the value. Throws when neither source reports an integer.
 */
async function resolveAgentServiceApi() {
    const home = arkHomeDirectory();
    const config = readJson(join(home, 'config.json'), null);
    const configuredHost = typeof config?.listen?.host === 'string' && config.listen.host.trim() ? config.listen.host.trim() : '127.0.0.1';
    // A wildcard listen address is probed on the loopback address the client uses.
    const host = configuredHost === '0.0.0.0' || configuredHost === '::' ? '127.0.0.1' : configuredHost;
    const port = Number.isInteger(config?.listen?.port) ? config.listen.port : 8444;
    const useTls = Boolean(config?.tls && typeof config.tls === 'object');
    const health = await probeServiceHealth({ host, port, useTls });
    const context = {
        home,
        host,
        port,
        useTls,
        prefix: null,
        serviceApi: null,
        serviceVersion: null,
        servicePath: null,
        source: null,
        reachable: health.reachable,
        installError: null,
        registryError: null
    };
    let install = null;
    try {
        install = await readInstallRecord(home);
    } catch (error) {
        context.installError = error.message;
    }
    context.prefix = install?.servicePrefix ? resolve(install.servicePrefix) : null;
    if (health.reachable && Number.isInteger(health.body?.serviceApi)) {
        context.serviceApi = health.body.serviceApi;
        context.serviceVersion = typeof health.body.version === 'string' ? health.body.version : null;
        context.source = 'service';
        return context;
    }
    if (context.prefix) {
        const registry = await readComponents(context.prefix);
        const entry = registry.components?.['agent-service'];
        if (entry && typeof entry.current === 'string') {
            try {
                const manifest = await readManifest(entry.current);
                if (Number.isInteger(manifest.provides?.serviceApi)) {
                    context.serviceApi = manifest.provides.serviceApi;
                    context.serviceVersion = manifest.version;
                    context.servicePath = entry.current;
                    context.source = 'registry';
                    return context;
                }
            } catch (error) {
                context.registryError = error.message;
            }
        }
    }
    const serviceUrl = `${useTls ? 'https' : 'http'}://${host}:${port}/api/health`;
    const reasons = [];
    if (health.reachable) {
        reasons.push(`the service at ${serviceUrl} does not report serviceApi`);
    } else {
        reasons.push(`the service at ${serviceUrl} is not reachable`);
    }
    if (!context.prefix) {
        reasons.push(`install.json is missing${context.installError ? ` (${context.installError})` : ''}`);
    } else if (context.registryError) {
        reasons.push(`the installed agent-service release cannot be read: ${context.registryError}`);
    } else {
        reasons.push(`components.json in ${context.prefix} has no current agent-service release`);
    }
    const error = new Error(`Cannot determine the agent service serviceApi: ${reasons.join('; ')}. Start the agent service, then run the IDE update again.`);
    error.preflight = true;
    throw error;
}

/** Returns the rejection message for a candidate that does not support the service serviceApi. */
function ideServiceApiRejection(manifest, context) {
    const supported = manifest?.requires?.serviceApi ?? [];
    if (supported.includes(context.serviceApi)) {
        return null;
    }
    const serviceLabel = context.source === 'service' ? 'reachable' : 'installed';
    const versionText = context.serviceVersion ? ` ${context.serviceVersion}` : '';
    return `Ark Code IDE ${manifest.version} requires serviceApi [${supported.join(', ')}], but the ${serviceLabel} agent service${versionText} provides serviceApi ${context.serviceApi}. Update the agent service first.`;
}

// ---------------------------------------------------------------------------------------------
// Release feed readers for the ide component
//
// The platform feed helpers select agent-service and ide releases; the IDE reader applies the
// same archive naming rules to arkcode-ide-<version>-<platform>-<arch> archives and the
// ide-<version> GitHub tag.
// ---------------------------------------------------------------------------------------------

async function fetchFeedText(url, { headers = {}, allowHttp = true, timeoutMilliseconds = 30000 } = {}) {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && allowHttp)) {
        throw new Error(`Refusing to read ${url}: the release feed uses HTTPS or a local directory.`);
    }
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMilliseconds) });
    if (!response.ok) {
        throw new Error(`HTTP ${response.status} from ${url}.`);
    }
    return await response.text();
}

async function fetchFeedJson(url, options = {}) {
    const text = await fetchFeedText(url, options);
    try {
        return JSON.parse(text);
    } catch (error) {
        throw new Error(`Invalid JSON from ${url}: ${error.message}`);
    }
}

/** Like fetchFeedJson, and returns null for HTTP 404. */
async function fetchFeedJsonOrNull(url, options = {}) {
    try {
        return await fetchFeedJson(url, options);
    } catch (error) {
        if (/^HTTP 404\b/.test(error.message)) {
            return null;
        }
        throw error;
    }
}

function ideGithubHeaders(feed, extra = {}) {
    const headers = {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'arkcode-ide-updater',
        'X-GitHub-Api-Version': '2022-11-28',
        ...extra
    };
    if (feed.token) {
        headers.Authorization = `Bearer ${feed.token}`;
    }
    return headers;
}

async function ideGithubJson(feed, path) {
    const url = `${IDE_GITHUB_API_ORIGIN}/repos/${feed.repository}${path}`;
    const response = await fetch(url, { headers: ideGithubHeaders(feed), signal: AbortSignal.timeout(30000) });
    if (response.status === 404) {
        return null;
    }
    if (!response.ok) {
        throw new Error(`GitHub API ${url} returned HTTP ${response.status}.`);
    }
    try {
        return await response.json();
    } catch (error) {
        throw new Error(`Invalid JSON from GitHub API ${url}: ${error.message}`);
    }
}

/** Download request for a release asset; a token switches to the asset API URL. */
function ideAssetRequest(feed, asset) {
    if (feed.token && typeof asset.url === 'string') {
        return { url: asset.url, headers: ideGithubHeaders(feed, { Accept: 'application/octet-stream' }) };
    }
    return { url: asset.browser_download_url, headers: null };
}

function ideVersionsFromIndex(index, origin) {
    if (!index || typeof index !== 'object') {
        throw new Error(`Invalid release feed index at ${origin}.`);
    }
    if (index.schemaVersion !== IDE_FEED_SCHEMA_VERSION) {
        throw new Error(`Feed index ${origin} schemaVersion must be ${IDE_FEED_SCHEMA_VERSION}, and got ${JSON.stringify(index.schemaVersion)}.`);
    }
    const components = index.components ?? {};
    const versions = components[IDE_COMPONENT];
    if (versions === undefined) {
        return [];
    }
    if (!Array.isArray(versions)) {
        throw new Error(`Feed index ${origin} components.ide must be an array.`);
    }
    const seen = new Set();
    const result = [];
    for (const version of versions) {
        validateVersion(version);
        if (seen.has(version)) {
            throw new Error(`Feed index ${origin} lists ide ${version} twice.`);
        }
        seen.add(version);
        result.push({ version, prerelease: !isStableVersion(version) });
    }
    return result;
}

async function listIdeFeedVersions(feed) {
    if (feed.source === 'local') {
        const path = join(feed.location, 'index.json');
        const index = readJson(path, null);
        if (!index) {
            throw new Error(`Cannot read the local release feed index ${path}.`);
        }
        return ideVersionsFromIndex(index, path);
    }
    if (feed.source === 'http') {
        const url = `${feed.location}/index.json`;
        return ideVersionsFromIndex(await fetchFeedJson(url), url);
    }
    const releases = [];
    for (let page = 1; page <= 5; page += 1) {
        const batch = await ideGithubJson(feed, `/releases?per_page=100&page=${page}`);
        if (!Array.isArray(batch)) {
            throw new Error(`GitHub did not return a release list for ${feed.repository}.`);
        }
        releases.push(...batch);
        if (batch.length < 100) {
            break;
        }
    }
    const seen = new Map();
    for (const release of releases) {
        const tag = typeof release.tag_name === 'string' ? release.tag_name : '';
        if (!tag.startsWith('ide-')) {
            continue;
        }
        const version = tag.slice('ide-'.length);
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

function ideArchiveNames(version, triple) {
    return [
        `arkcode-ide-${version}-${triple.platform}-${triple.architecture}.zip`,
        `arkcode-ide-${version}-${triple.platform}-${triple.architecture}.tar.gz`
    ];
}

function pickIdeArchiveName(sums, version, triple, exists) {
    for (const name of ideArchiveNames(version, triple)) {
        if (sums.has(name) && exists(name)) {
            return name;
        }
    }
    const archives = [...sums.keys()].filter(name => /\.(zip|tar\.gz)$/i.test(name) && exists(name));
    if (archives.length === 1) {
        return archives[0];
    }
    if (archives.length === 0) {
        throw new Error(`No IDE archive listed in SHA256SUMS exists for ide ${version} (${triple.name}).`);
    }
    throw new Error(`SHA256SUMS for ide ${version} lists several archives for ${triple.name}: ${archives.join(', ')}.`);
}

async function readLocalIdeCandidate(feed, version, triple, inspectionRoot) {
    const versionDirectory = resolve(feed.location, IDE_COMPONENT, version);
    if (!isPathInsideDirectory(feed.location, versionDirectory)) {
        throw new Error(`The feed path for ide ${version} escapes the feed directory.`);
    }
    const sumsPath = join(versionDirectory, 'SHA256SUMS');
    let sumsText;
    try {
        sumsText = readFileSync(sumsPath, 'utf8');
    } catch (error) {
        throw new Error(`Cannot read ${sumsPath}: ${error.message}`);
    }
    const sums = parseSha256Sums(sumsText, sumsPath);
    const archiveName = pickIdeArchiveName(sums, version, triple, name => existsSync(join(versionDirectory, name)));
    const archivePath = join(versionDirectory, archiveName);
    const archiveInfo = statSync(archivePath);
    if (!archiveInfo.isFile()) {
        throw new Error(`The local feed archive ${archivePath} must be a regular file.`);
    }
    const manifestPath = join(versionDirectory, 'RELEASE.json');
    let manifest;
    if (existsSync(manifestPath)) {
        const raw = readJson(manifestPath, null);
        if (!raw) {
            throw new Error(`Cannot parse ${manifestPath}.`);
        }
        manifest = validateManifest(raw);
    } else {
        manifest = await readManifestFromArchive(archivePath, inspectionRoot);
    }
    return {
        component: IDE_COMPONENT,
        version,
        manifest,
        archiveName,
        archivePath,
        downloadUrl: null,
        downloadHeaders: null,
        sha256: sums.get(archiveName),
        size: archiveInfo.size,
        source: 'local'
    };
}

async function readHttpIdeCandidate(feed, version, triple, tmpRoot) {
    const directory = `${feed.location}/${IDE_COMPONENT}/${version}`;
    const sumsUrl = `${directory}/SHA256SUMS`;
    const sums = parseSha256Sums(await fetchFeedText(sumsUrl), sumsUrl);
    const archiveName = pickIdeArchiveName(sums, version, triple, name => sums.has(name));
    const downloadUrl = `${directory}/${archiveName}`;
    const sha256 = sums.get(archiveName);
    const manifestUrl = `${directory}/RELEASE.json`;
    let manifest = null;
    const rawManifest = await fetchFeedJsonOrNull(manifestUrl);
    if (rawManifest !== null) {
        manifest = validateManifest(rawManifest);
    }
    if (!manifest) {
        mkdirSync(tmpRoot, { recursive: true });
        const archivePath = join(tmpRoot, archiveName);
        if (!existsSync(archivePath)) {
            await downloadToFile(downloadUrl, archivePath, { expectedSha256: sha256, allowHttp: true, timeout: 600000 });
        }
        manifest = await readManifestFromArchive(archivePath, join(tmpRoot, 'inspect'));
        return { component: IDE_COMPONENT, version, manifest, archiveName, archivePath, downloadUrl, downloadHeaders: null, sha256, size: null, source: 'http' };
    }
    return { component: IDE_COMPONENT, version, manifest, archiveName, archivePath: null, downloadUrl, downloadHeaders: null, sha256, size: null, source: 'http' };
}

async function readGithubIdeCandidate(feed, version, triple, tmpRoot) {
    const tag = `ide-${version}`;
    const release = await ideGithubJson(feed, `/releases/tags/${encodeURIComponent(tag)}`);
    if (!release) {
        throw new Error(`The GitHub release tag ${tag} was not found in ${feed.repository}.`);
    }
    const assets = Array.isArray(release.assets) ? release.assets : [];
    const sumsAsset = assets.find(asset => asset.name === 'SHA256SUMS' && typeof asset.browser_download_url === 'string');
    if (!sumsAsset) {
        throw new Error(`GitHub release ${tag} has no SHA256SUMS asset.`);
    }
    const sumsRequest = ideAssetRequest(feed, sumsAsset);
    const sums = parseSha256Sums(await fetchFeedText(sumsRequest.url, { headers: sumsRequest.headers ?? {} }), `${tag}/SHA256SUMS`);
    let archiveAsset = ideArchiveNames(version, triple).map(name => assets.find(asset => asset.name === name)).find(Boolean);
    if (!archiveAsset) {
        const archives = assets.filter(asset => /\.(zip|tar\.gz)$/i.test(asset.name) && sums.has(asset.name) && typeof asset.browser_download_url === 'string');
        if (archives.length === 1) {
            archiveAsset = archives[0];
        }
    }
    if (!archiveAsset) {
        throw new Error(`GitHub release ${tag} has no IDE archive for ${triple.name}.`);
    }
    const sha256 = sums.get(archiveAsset.name);
    const archiveRequest = ideAssetRequest(feed, archiveAsset);
    if (!archiveRequest.url) {
        throw new Error(`GitHub release ${tag} asset ${archiveAsset.name} has no download URL.`);
    }
    const downloadUrl = archiveRequest.url;
    const downloadHeaders = archiveRequest.headers;
    const manifestAsset = assets.find(asset => asset.name === 'RELEASE.json' && typeof asset.browser_download_url === 'string');
    let manifest = null;
    let archivePath = null;
    if (manifestAsset) {
        const manifestRequest = ideAssetRequest(feed, manifestAsset);
        manifest = validateManifest(await fetchFeedJson(manifestRequest.url, { headers: manifestRequest.headers ?? {} }));
    } else {
        mkdirSync(tmpRoot, { recursive: true });
        archivePath = join(tmpRoot, archiveAsset.name);
        if (!existsSync(archivePath)) {
            await downloadToFile(downloadUrl, archivePath, {
                headers: downloadHeaders ?? {},
                expectedSha256: sha256,
                expectedSize: Number.isInteger(archiveAsset.size) ? archiveAsset.size : undefined,
                timeout: 600000
            });
        }
        manifest = await readManifestFromArchive(archivePath, join(tmpRoot, 'inspect'));
    }
    return {
        component: IDE_COMPONENT,
        version,
        manifest,
        archiveName: archiveAsset.name,
        archivePath,
        downloadUrl,
        downloadHeaders,
        sha256,
        size: Number.isInteger(archiveAsset.size) ? archiveAsset.size : null,
        source: 'github'
    };
}

async function loadIdeCandidate(feed, version, triple, tmpRoot) {
    if (feed.source === 'local') {
        return await readLocalIdeCandidate(feed, version, triple, join(tmpRoot, 'inspect'));
    }
    if (feed.source === 'http') {
        return await readHttpIdeCandidate(feed, version, triple, tmpRoot);
    }
    return await readGithubIdeCandidate(feed, version, triple, tmpRoot);
}

async function verifyIdeCandidate({ feed, version, triple, context, tmpRoot, writeLog }) {
    const candidate = await loadIdeCandidate(feed, version, triple, tmpRoot);
    validateManifest(candidate.manifest, { component: IDE_COMPONENT, version, platform: triple.platform, architecture: triple.architecture });
    const rejection = ideServiceApiRejection(candidate.manifest, context);
    if (rejection) {
        const error = new Error(rejection);
        error.candidateVersion = version;
        error.requiresServiceApi = candidate.manifest.requires?.serviceApi ?? [];
        throw error;
    }
    writeLog(`resolved ide ${version}: ${candidate.archiveName}, platform ${triple.name}, sha256 ${candidate.sha256}, requires serviceApi [${(candidate.manifest.requires?.serviceApi ?? []).join(', ')}]`);
    return candidate;
}

/**
 * Selects the release to install: strictly newer than the current latest, stable unless
 * allowPrerelease, matching the host platform and architecture, and compatible with the service
 * serviceApi. An explicit version must exist in the feed and pass the same checks.
 */
async function selectIdeCandidate({ feed, currentLatest, explicitVersion, allowPrerelease, context, triple, tmpRoot, writeLog }) {
    const versions = await listIdeFeedVersions(feed);
    if (versions.length === 0) {
        throw new Error(`The release feed lists no ide versions.`);
    }
    const ordered = versions.slice().sort((left, right) => compareVersions(right.version, left.version));
    if (explicitVersion) {
        validateVersion(explicitVersion);
        if (!ordered.some(entry => entry.version === explicitVersion)) {
            throw new Error(`Release ide ${explicitVersion} was not found in the feed.`);
        }
        if (compareVersions(explicitVersion, currentLatest) <= 0) {
            throw new Error(`Release ide ${explicitVersion} is not newer than the installed latest ${currentLatest}.`);
        }
        if (!allowPrerelease && !isStableVersion(explicitVersion)) {
            throw new Error(`Release ide ${explicitVersion} is a prerelease. Pass --allow-prerelease to install it.`);
        }
        return await verifyIdeCandidate({ feed, version: explicitVersion, triple, context, tmpRoot, writeLog });
    }
    const rejections = [];
    for (const entry of ordered) {
        if (compareVersions(entry.version, currentLatest) <= 0) {
            continue;
        }
        if (!allowPrerelease && entry.prerelease) {
            continue;
        }
        try {
            return await verifyIdeCandidate({ feed, version: entry.version, triple, context, tmpRoot, writeLog });
        } catch (error) {
            rejections.push(error.message);
            writeLog(`skipped ide ${entry.version}: ${error.message}`);
        }
    }
    const channel = allowPrerelease ? '' : 'stable ';
    const detail = rejections.length > 0 ? ` ${rejections[rejections.length - 1]}` : '';
    const error = new Error(`No ${channel}Ark Code IDE release newer than ${currentLatest} is compatible with serviceApi ${context.serviceApi}.${detail}`);
    error.noCandidate = true;
    throw error;
}

// ---------------------------------------------------------------------------------------------
// Payload validation
// ---------------------------------------------------------------------------------------------

function requirePayloadFile(path, description) {
    let info;
    try {
        info = statSync(path);
    } catch (error) {
        throw new Error(`The Ark Code IDE payload is missing ${description}: ${error.message}`);
    }
    if (!info.isFile()) {
        throw new Error(`The Ark Code IDE payload has no ${description}: ${path} is not a regular file.`);
    }
}

/** Validates the extracted payload: manifest, entry point, package.json and Electron. */
async function validateIdePayload(directory, { version, triple }) {
    const manifest = await readManifest(directory);
    validateManifest(manifest, { component: IDE_COMPONENT, version, platform: triple.platform, architecture: triple.architecture });
    requirePayloadFile(join(directory, 'lib', 'backend', 'electron-main.js'), 'lib/backend/electron-main.js');
    requirePayloadFile(join(directory, 'package.json'), 'package.json');
    const electronDirectory = join(directory, 'node_modules', 'electron');
    const electronPackage = join(electronDirectory, 'package.json');
    const electronCliPath = join(electronDirectory, 'cli.js');
    if (!existsSync(electronPackage) && !existsSync(electronCliPath)) {
        throw new Error(`The Ark Code IDE payload has no Electron runtime: ${electronPackage} and ${electronCliPath} are missing.`);
    }
    return manifest;
}

function ideElectronBinary(electronDirectory) {
    const candidates = process.platform === 'win32'
        ? [join(electronDirectory, 'dist', 'electron.exe')]
        : process.platform === 'darwin'
            ? [join(electronDirectory, 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron')]
            : [join(electronDirectory, 'dist', 'electron')];
    return candidates.find(candidate => existsSync(candidate)) ?? null;
}

/**
 * Loads node-pty with the payload Electron in ELECTRON_RUN_AS_NODE mode. The check catches native
 * modules that were built for another ABI before the version directory is put into service.
 */
function runIdeNativeCheck(directory, writeLog) {
    if (process.env[IDE_NATIVE_CHECK_SKIP_ENV] === '1') {
        writeLog(`native node-pty check skipped (${IDE_NATIVE_CHECK_SKIP_ENV}=1); the payload test environment sets this variable`);
        return;
    }
    const electronDirectory = join(directory, 'node_modules', 'electron');
    const cliPath = join(electronDirectory, 'cli.js');
    const binary = existsSync(cliPath) ? null : ideElectronBinary(electronDirectory);
    const command = existsSync(cliPath) ? process.execPath : binary;
    if (!command) {
        throw new Error(`The Ark Code IDE payload has no Electron CLI at ${cliPath} and no Electron binary under ${join(electronDirectory, 'dist')}.`);
    }
    const argumentsList = existsSync(cliPath) ? [cliPath, '-e', "require('node-pty')"] : ['-e', "require('node-pty')"];
    const result = spawnSync(command, argumentsList, {
        cwd: directory,
        encoding: 'utf8',
        timeout: 120000,
        windowsHide: true,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', NODE_PATH: join(directory, 'node_modules') }
    });
    const detail = `${result.stderr ?? ''}${result.stdout ?? ''}`.trim().slice(0, 1200);
    if (result.error || result.status !== 0) {
        throw new Error(`The Ark Code IDE payload cannot load node-pty with its Electron runtime in ELECTRON_RUN_AS_NODE mode${detail ? `: ${detail}` : ''}.`);
    }
    writeLog('the payload Electron runtime loaded node-pty in ELECTRON_RUN_AS_NODE mode');
}

/** Compares the release identity fields of two manifests. */
function ideManifestIdentity(manifest) {
    return JSON.stringify({
        schemaVersion: manifest?.schemaVersion,
        component: manifest?.component,
        version: manifest?.version,
        platform: manifest?.platform,
        architecture: manifest?.architecture,
        provides: manifest?.provides ?? {},
        requires: manifest?.requires ?? {}
    });
}

function ideInstanceUsesVersion(version) {
    const directory = releaseLayout.dir(version);
    return aliveInstances().some(entry => entry.name === version
        || (typeof entry.versionPath === 'string' && samePath(entry.versionPath, directory)));
}

/**
 * Moves the staged payload to the snapshot directory. An existing directory is reused only when it is
 * identical and complete and holds neither the latest nor the backup role; a referenced version
 * is never overwritten.
 */
async function promoteIdeVersion(staged, version, manifest, index, writeLog) {
    const target = releaseLayout.dir(version);
    if (pathEntryExists(target)) {
        const roles = index.roles ?? {};
        const role = roles.latest === version ? 'latest' : roles.backup === version ? 'backup' : null;
        if (role) {
            const hint = role === 'backup' ? ` Run \`arkcode.mjs update ide --rollback\` to switch back to it.` : '';
            throw new Error(`Refusing to install Ark Code IDE ${version}: ${target} holds the ${role} role.${hint}`);
        }
        if (ideInstanceUsesVersion(version)) {
            throw new Error(`Refusing to install Ark Code IDE ${version}: an instance started from ${target} is running.`);
        }
        let existing = null;
        try {
            existing = await readManifest(target);
        } catch {
            existing = null;
        }
        if (!existing || ideManifestIdentity(existing) !== ideManifestIdentity(manifest)) {
            throw new Error(`Refusing to overwrite ${target}: the directory exists with a different RELEASE.json. Move it out of ${versionsRoot} and run the update again.`);
        }
        await validateIdePayload(target, { version, triple: platformTriple(process.platform, process.arch) });
        rmSync(staged, { recursive: true, force: true, maxRetries: 3 });
        writeLog(`reused the complete ${target} because it matches the feed payload`);
        return { directory: target, reused: true };
    }
    mkdirSync(dirname(target), { recursive: true });
    renameSync(staged, target);
    writeLog(`promoted the staged payload to ${target}`);
    return { directory: target, reused: false };
}

// ---------------------------------------------------------------------------------------------
// Update lock and job log
// ---------------------------------------------------------------------------------------------

function ideJobLogPath(jobId) {
    return join(IDE_UPDATE_LOGS_ROOT, `update-${jobId}.log`);
}

function createIdeJobLog(logPath, jobId) {
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(logPath, '');
    const write = message => {
        appendFileSync(logPath, `${new Date().toISOString()} ${message}\n`);
    };
    write(`job ${jobId} started: component ${IDE_COMPONENT}, ide root ${ideRoot}, pid ${process.pid}`);
    return write;
}

function readUpdateLockRecord(path) {
    if (!pathEntryExists(path)) {
        return null;
    }
    try {
        return JSON.parse(readFileSync(path, 'utf8'));
    } catch {
        return null;
    }
}

function updateLockIsStale(path, record) {
    let startedAt = typeof record?.startedAt === 'string' ? Date.parse(record.startedAt) : Number.NaN;
    if (Number.isNaN(startedAt)) {
        try {
            startedAt = statSync(path).mtimeMs;
        } catch {
            return true;
        }
    }
    if (Date.now() - startedAt > MAX_LOCK_AGE_MS) {
        return true;
    }
    if (record && Number.isInteger(record.pid)) {
        return !isAlive(record.pid);
    }
    return false;
}

function acquireIdeUpdateLock(jobId, writeLog) {
    mkdirSync(stateRoot, { recursive: true });
    const record = { jobId, component: IDE_COMPONENT, pid: process.pid, startedAt: new Date().toISOString() };
    for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
            const handle = openSync(IDE_UPDATE_LOCK_PATH, 'wx');
            try {
                writeFileSync(handle, `${JSON.stringify(record, null, 2)}\n`);
            } finally {
                closeSync(handle);
            }
            writeLog(`acquired ${IDE_UPDATE_LOCK_PATH}`);
            return {
                path: IDE_UPDATE_LOCK_PATH,
                record,
                release() {
                    const current = readJson(IDE_UPDATE_LOCK_PATH, null);
                    if (current?.jobId === jobId) {
                        try {
                            unlinkSync(IDE_UPDATE_LOCK_PATH);
                            writeLog(`released ${IDE_UPDATE_LOCK_PATH}`);
                        } catch (error) {
                            writeLog(`cannot release ${IDE_UPDATE_LOCK_PATH}: ${error.message}`);
                        }
                    }
                }
            };
        } catch (error) {
            if (error.code !== 'EEXIST') {
                throw error;
            }
            const existing = readUpdateLockRecord(IDE_UPDATE_LOCK_PATH);
            if (!updateLockIsStale(IDE_UPDATE_LOCK_PATH, existing)) {
                fail(`Another Ark Code IDE update is running (job ${existing?.jobId ?? 'unknown'}, pid ${existing?.pid ?? 'unknown'}). Wait for it to finish, then run the update again.`);
            }
            writeLog(`removing the stale ${IDE_UPDATE_LOCK_PATH} (job ${existing?.jobId ?? 'unknown'}, pid ${existing?.pid ?? 'unknown'})`);
            try {
                unlinkSync(IDE_UPDATE_LOCK_PATH);
            } catch (unlinkError) {
                if (unlinkError.code !== 'ENOENT') {
                    throw unlinkError;
                }
            }
        }
    }
    fail(`Cannot create ${IDE_UPDATE_LOCK_PATH}. Remove the stale lock file and run the update again.`);
}

/** Rejects an IDE update while the agent service holds <prefix>/update.lock. */
function ensureNoComponentUpdateRunning(context, writeLog) {
    if (!context?.prefix) {
        return;
    }
    const path = join(context.prefix, 'update.lock');
    if (!pathEntryExists(path)) {
        return;
    }
    const record = readUpdateLockRecord(path);
    if (!updateLockIsStale(path, record)) {
        const error = new Error(`An agent service update is running (job ${record?.jobId ?? 'unknown'}, pid ${record?.pid ?? 'unknown'}). Wait for it to finish, then run the Ark Code IDE update again.`);
        error.preflight = true;
        throw error;
    }
    writeLog(`ignoring the stale agent component lock ${path}`);
}

// ---------------------------------------------------------------------------------------------
// Instances, index and version.json
// ---------------------------------------------------------------------------------------------

function isMigratedInstance(entry) {
    if (ideRoot !== workspaceRoot || !isSemver(entry.name)
        || entry.versionPath !== join(workspaceRoot, 'versions', entry.name)) {
        return false;
    }
    const markerPath = join(stateRoot, 'legacy-versions.json');
    if (!lstatSync(markerPath, { throwIfNoEntry: false })?.isFile()) {
        return false;
    }
    const marker = readJson(markerPath, null);
    return marker?.schemaVersion === 1
        && Array.isArray(marker.labels) && marker.labels.includes(entry.name)
        && Array.isArray(marker.pids) && marker.pids.includes(entry.pid)
        && checkDirectory(workspaceRoot, entry.versionPath);
}

/** Stop this installation's instances, including the recorded handoff from versions/. */
async function stopIdeInstances(writeLog) {
    const running = readJson(runningPath, { instances: [] });
    const instances = running.instances ?? [];
    const matches = instances.filter(entry => typeof entry.versionPath === 'string'
        && (isPathInsideDirectory(versionsRoot, entry.versionPath) || isMigratedInstance(entry))
        && isAlive(entry.pid));
    const records = matches.map(entry => ({
        name: entry.name,
        pid: entry.pid,
        versionPath: entry.versionPath,
        workspace: entry.workspace ?? workspaceRoot,
        cdpPort: entry.cdpPort
    }));
    for (const entry of matches) {
        writeLog(`stopping ${entry.name} (pid ${entry.pid}) for workspace ${entry.workspace ?? workspaceRoot}${entry.cdpPort ? ` with cdp ${entry.cdpPort}` : ''}`);
        killProcessTree(entry.pid);
    }
    const deadline = Date.now() + IDE_STOP_TIMEOUT_MS;
    while (Date.now() < deadline && matches.some(entry => isAlive(entry.pid))) {
        await delay(250);
    }
    const stillAlive = matches.filter(entry => isAlive(entry.pid));
    if (stillAlive.length > 0) {
        throw new Error(`Instances ${stillAlive.map(entry => `${entry.name} (pid ${entry.pid})`).join(', ')} did not exit within ${Math.round(IDE_STOP_TIMEOUT_MS / 1000)}s.`);
    }
    running.instances = instances.filter(entry => !matches.includes(entry) && isAlive(entry.pid));
    writeJson(runningPath, running);
    return records;
}

/** Starts `latest` for every recorded workspace and waits for the ready marker. */
async function restartIdeInstances(records, writeLog) {
    const results = [];
    for (const record of records) {
        const workspace = record.workspace && existsSync(record.workspace) ? record.workspace : workspaceRoot;
        writeLog(`starting latest for workspace ${workspace}${record.cdpPort ? ` with cdp ${record.cdpPort}` : ''}`);
        try {
            const started = await startUserVersion('latest', workspace, record.cdpPort, { allowOtherInstances: true, exitOnFailure: false });
            results.push({ workspace, name: started.name, pid: started.pid, ready: started.ready === true, log: started.log });
            if (started.ready !== true) {
                writeLog(`latest did not reach the ready state for workspace ${workspace} (${started.readyFailure ?? 'unknown'}); log ${started.log}`);
            }
        } catch (error) {
            results.push({ workspace, name: null, pid: null, ready: false, error: error.message });
            writeLog(`starting latest for workspace ${workspace} failed: ${error.message}`);
        }
    }
    return results;
}

/** Removes a temporary directory this update created; keeps the run log in place. */
function removeIdeWorkDirectory(path, writeLog) {
    if (!path || !pathEntryExists(path)) {
        return;
    }
    try {
        rmSync(path, { recursive: true, force: true, maxRetries: 3 });
        writeLog(`removed the temporary directory ${path}`);
    } catch (error) {
        writeLog(`cannot remove the temporary directory ${path}: ${error.message}`);
    }
}

function recordIdeVersionInIndex(index, { version, directory, jobId = null, installedAt = null, status = 'good', manifest = null }) {
    index.versions = index.versions ?? [];
    const existing = index.versions.find(entry => entry.name === version) ?? null;
    const entry = {
        ...(existing ?? {}),
        name: version,
        version,
        path: directory,
        createdAt: existing?.createdAt ?? installedAt ?? new Date().toISOString(),
        status
    };
    if (installedAt) {
        entry.installedAt = installedAt;
    }
    if (jobId) {
        entry.jobId = jobId;
    }
    if (manifest) {
        entry.release = {
            component: manifest.component,
            version: manifest.version,
            platform: manifest.platform,
            architecture: manifest.architecture,
            requiresServiceApi: manifest.requires?.serviceApi ?? []
        };
    }
    index.versions = index.versions.filter(candidate => candidate.name !== version);
    index.versions.push(entry);
    return entry;
}

function writeIdeVersionJson(directory, { version, jobId, installedAt, manifest, action }) {
    const path = join(directory, 'version.json');
    const existing = readJson(path, null);
    const record = {
        ...(existing ?? {}),
        name: version,
        version,
        path: directory,
        createdAt: existing?.createdAt ?? installedAt,
        installedAt,
        jobId,
        status: 'good',
        component: IDE_COMPONENT,
        source: 'release-feed',
        action,
        release: {
            component: manifest.component,
            version: manifest.version,
            platform: manifest.platform,
            architecture: manifest.architecture,
            requiresServiceApi: manifest.requires?.serviceApi ?? []
        }
    };
    writeJson(path, record);
    return record;
}

/** Moves the previous backup into versions/archive unless a live instance uses it. */
function archiveOldIdeBackup(backup, targetVersion, previousLatest, writeLog) {
    if (!releaseLayout.legacy || !backup || backup === targetVersion || backup === previousLatest) {
        return null;
    }
    if (ideInstanceUsesVersion(backup)) {
        writeLog(`versions/${backup} stays in place because an instance is running from it`);
        return null;
    }
    try {
        const archived = moveVersionToArchive(backup);
        if (archived) {
            writeLog(`archived versions/${backup} to ${archived}`);
            return backup;
        }
    } catch (error) {
        writeLog(`archiving versions/${backup} failed: ${error.message}`);
    }
    return null;
}

function readIdeRoles() {
    const index = readJson(indexPath, { versions: [], roles: {} });
    index.versions = index.versions ?? [];
    return index;
}

function requireIdeLatestVersion(index) {
    const latest = index.roles?.latest ?? null;
    if (!latest) {
        fail(`${indexPath} has no latest IDE version.`);
    }
    try {
        validateVersion(latest);
    } catch (error) {
        fail(`${indexPath} records an invalid latest version ${JSON.stringify(latest)}: ${error.message}`);
    }
    return latest;
}

/**
 * Restores the roles after a failed start, restarts the previous latest for the recorded
 * workspaces, and records the failure in the version index.
 */
async function finishIdeFailure({ action, failure, originalRoles, originalNames, records, switched, targetVersion, jobId, startedAt, logPath, writeLog }) {
    writeLog(`failed: ${failure.message}`);
    const restored = readIdeRoles();
    restored.roles = { ...originalRoles };
    restored.pending = null;
    if (switched && targetVersion && !originalNames.has(targetVersion)) {
        const entry = restored.versions.find(candidate => candidate.name === targetVersion);
        if (entry) {
            entry.status = 'failed';
        }
    }
    writeJson(indexPath, restored);
    let restarted = [];
    if (records.length > 0 && originalRoles.latest) {
        writeLog(`restarting the previous latest ${originalRoles.latest} for ${records.length} recorded workspace(s)`);
        restarted = await restartIdeInstances(records, writeLog);
        const notReady = restarted.filter(entry => entry.ready !== true);
        if (notReady.length > 0) {
            writeLog(`the previous latest ${originalRoles.latest} did not reach the ready state for ${notReady.map(entry => entry.workspace).join(', ')}; this needs manual attention. Log: ${logPath}`);
        }
    }
    const finalIndex = readIdeRoles();
    const at = new Date().toISOString();
    finalIndex.update = {
        jobId,
        component: IDE_COMPONENT,
        action,
        status: switched ? 'rolled-back' : 'failed',
        version: targetVersion ?? null,
        phase: switched ? 'rolled-back' : 'failed',
        startedAt,
        finishedAt: at,
        log: logPath
    };
    finalIndex.failed = { version: targetVersion ?? null, error: failure.message, at };
    writeJson(indexPath, finalIndex);
    writeLog(`update state written to ${indexPath}; log ${logPath}`);
    process.stderr.write(`${failure.message}\nLog: ${logPath}\n`);
    process.exitCode = 1;
}

// ---------------------------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------------------------

function parseIdeCommandOptions(args, usage, mode) {
    const options = { to: null, check: false, allowPrerelease: false, wait: false, rollback: false };
    for (let index = 0; index < args.length; index += 1) {
        const argument = args[index];
        if (argument === '--to') {
            const value = args[index + 1];
            if (value === undefined || value.startsWith('--')) {
                fail(`${usage} --to needs a version like 0.5.1.`);
            }
            options.to = value;
            index += 1;
            continue;
        }
        if (argument === '--wait') {
            options.wait = true;
            continue;
        }
        if (argument === '--check') {
            if (mode !== 'update') {
                fail(`${usage} does not take --check. Use update ide --check to inspect the feed.`);
            }
            options.check = true;
            continue;
        }
        if (argument === '--allow-prerelease') {
            if (mode !== 'update') {
                fail(`${usage} does not take --allow-prerelease.`);
            }
            options.allowPrerelease = true;
            continue;
        }
        if (argument === '--rollback') {
            if (mode !== 'update') {
                fail(`${usage} does not take --rollback.`);
            }
            options.rollback = true;
            continue;
        }
        fail(`${usage} does not take ${argument}. Usage: ${usage} [--to <version>]${mode === 'update' ? ' [--check] [--allow-prerelease] [--rollback]' : ''} [--wait]`);
    }
    return options;
}

async function checkIdeUpdate(options) {
    requireInstalledIdeRoot('update ide --check');
    const index = readIdeRoles();
    const currentLatest = requireIdeLatestVersion(index);
    const triple = platformTriple(process.platform, process.arch);
    const feed = releaseFeedSettings(process.env);
    const report = {
        action: 'check',
        component: IDE_COMPONENT,
        ideRoot,
        versionsRoot,
        currentLatest,
        candidate: null,
        compatible: false,
        upToDate: false,
        platform: triple.name,
        feed: { source: feed.source, location: feed.location, repository: feed.repository ?? null },
        serviceApi: null,
        serviceApiSource: null,
        agentServiceVersion: null,
        requiresServiceApi: null,
        archive: null,
        installedDirectory: false,
        installedRole: null,
        reason: null
    };
    let context;
    try {
        context = await resolveAgentServiceApi();
    } catch (error) {
        report.reason = error.message;
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
        // The feed client may hold an open socket, so the command sets the exit code instead of
        // calling process.exit while the socket closes.
        process.stderr.write(`${error.message}\n`);
        process.exitCode = 1;
        return;
    }
    report.serviceApi = context.serviceApi;
    report.serviceApiSource = context.source;
    report.agentServiceVersion = context.serviceVersion ?? null;
    const checkRoot = join(tmpdir(), `arkcode-ide-check-${process.pid}-${Date.now()}`);
    let checkFailure = null;
    try {
        const candidate = await selectIdeCandidate({
            feed,
            currentLatest,
            explicitVersion: options.to,
            allowPrerelease: options.allowPrerelease,
            context,
            triple,
            tmpRoot: checkRoot,
            writeLog: () => {}
        });
        report.candidate = candidate.version;
        report.compatible = true;
        report.requiresServiceApi = candidate.manifest.requires?.serviceApi ?? [];
        report.archive = candidate.archiveName;
        report.installedDirectory = pathEntryExists(releaseLayout.dir(candidate.version));
        const roles = index.roles ?? {};
        report.installedRole = roles.latest === candidate.version ? 'latest' : roles.backup === candidate.version ? 'backup' : null;
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } catch (error) {
        report.reason = error.message;
        report.upToDate = error.noCandidate === true;
        if (error.candidateVersion) {
            report.candidate = error.candidateVersion;
        }
        report.requiresServiceApi = error.requiresServiceApi ?? null;
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
        if (!error.noCandidate) {
            checkFailure = error;
        }
    } finally {
        rmSync(checkRoot, { recursive: true, force: true, maxRetries: 3 });
    }
    if (checkFailure) {
        process.stderr.write(`${checkFailure.message}\n`);
        process.exitCode = 1;
    }
}

async function applyIdeUpdate(options) {
    requireInstalledIdeRoot('update ide');
    const index = readIdeRoles();
    const originalRoles = { ...(index.roles ?? {}) };
    const originalNames = new Set(index.versions.map(entry => entry.name));
    const currentLatest = requireIdeLatestVersion(index);
    const jobId = jobIdFor(IDE_COMPONENT);
    const logPath = ideJobLogPath(jobId);
    const writeLog = createIdeJobLog(logPath, jobId);
    const lock = acquireIdeUpdateLock(jobId, writeLog);
    const startedAt = new Date().toISOString();
    if (options.wait) {
        writeLog('--wait given: the launcher waits for the ready marker after the restart');
    }
    let targetVersion = options.to ?? null;
    let records = [];
    let switched = false;
    let outcome = null;
    let failure = null;
    const tmpRoot = join(versionsRoot, '.tmp', jobId);
    const staged = join(versionsRoot, `.install-${jobId}`);
    try {
        const context = await resolveAgentServiceApi();
        writeLog(`agent service serviceApi ${context.serviceApi} from ${context.source}${context.serviceVersion ? ` (agent service ${context.serviceVersion}${context.servicePath ? ` at ${context.servicePath}` : ''})` : ''}`);
        ensureNoComponentUpdateRunning(context, writeLog);
        writeLog('phase resolving');
        const triple = platformTriple(process.platform, process.arch);
        let candidate;
        try {
            candidate = await selectIdeCandidate({
                feed: releaseFeedSettings(process.env),
                currentLatest,
                explicitVersion: options.to,
                allowPrerelease: options.allowPrerelease,
                context,
                triple,
                tmpRoot,
                writeLog
            });
        } catch (error) {
            // Feed and compatibility refusals leave the version index untouched.
            error.preflight = true;
            throw error;
        }
        targetVersion = candidate.version;
        const targetDirectory = releaseLayout.dir(targetVersion);
        if (pathEntryExists(targetDirectory)) {
            const role = originalRoles.latest === targetVersion ? 'latest' : originalRoles.backup === targetVersion ? 'backup' : null;
            if (role) {
                const hint = role === 'backup' ? ' Run `arkcode.mjs update ide --rollback` to switch back to it.' : '';
                const error = new Error(`Refusing to install Ark Code IDE ${targetVersion}: ${targetDirectory} holds the ${role} role.${hint}`);
                error.preflight = true;
                throw error;
            }
            if (ideInstanceUsesVersion(targetVersion)) {
                const error = new Error(`Refusing to install Ark Code IDE ${targetVersion}: an instance started from ${targetDirectory} is running.`);
                error.preflight = true;
                throw error;
            }
        }
        writeLog('phase downloading');
        mkdirSync(tmpRoot, { recursive: true });
        const archivePath = await materializeReleaseArchive(candidate, tmpRoot);
        const archiveInfo = statSync(archivePath);
        if (candidate.size !== null && candidate.size !== undefined && archiveInfo.size !== candidate.size) {
            throw new Error(`${archivePath} is ${archiveInfo.size} bytes, and ${candidate.size} bytes were expected.`);
        }
        writeLog('phase verifying');
        const digest = await sha256File(archivePath);
        if (digest !== String(candidate.sha256).toLowerCase()) {
            throw new Error(`SHA-256 of ${basename(archivePath)} is ${digest}, and SHA256SUMS lists ${candidate.sha256}.`);
        }
        writeLog(`verified ${basename(archivePath)} (${archiveInfo.size} bytes, sha256 ${digest})`);
        writeLog('phase staging');
        if (pathEntryExists(staged)) {
            rmSync(staged, { recursive: true, force: true, maxRetries: 3 });
        }
        await extractArchive(archivePath, staged);
        writeLog('phase validating');
        const manifest = await validateIdePayload(staged, { version: targetVersion, triple });
        runIdeNativeCheck(staged, writeLog);
        const promoted = await promoteIdeVersion(staged, targetVersion, manifest, index, writeLog);
        writeLog('phase switching');
        const installedAt = new Date().toISOString();
        index.pending = {
            jobId,
            component: IDE_COMPONENT,
            action: 'update',
            targetVersion,
            targetPath: promoted.directory,
            rollbackVersion: originalRoles.latest ?? null,
            rollbackPath: originalRoles.latest ? releaseLayout.dir(originalRoles.latest) : null,
            previousVersion: originalRoles.backup ?? null,
            previousPath: originalRoles.backup ? releaseLayout.dir(originalRoles.backup) : null,
            startedAt,
            pid: process.pid,
            log: logPath
        };
        writeJson(indexPath, index);
        records = await stopIdeInstances(writeLog);
        const archivedBackup = archiveOldIdeBackup(originalRoles.backup, targetVersion, originalRoles.latest, writeLog);
        index.roles = { latest: targetVersion, backup: originalRoles.latest ?? null, archived: archivedBackup ? [archivedBackup] : [] };
        recordIdeVersionInIndex(index, { version: targetVersion, directory: promoted.directory, jobId, installedAt, status: 'good', manifest });
        if (archivedBackup) {
            index.versions = index.versions.filter(entry => entry.name !== archivedBackup);
        }
        index.pending = null;
        index.failed = null;
        index.update = {
            jobId,
            component: IDE_COMPONENT,
            action: 'update',
            status: 'succeeded',
            version: targetVersion,
            phase: 'committed',
            startedAt,
            finishedAt: installedAt,
            log: logPath
        };
        writeJson(indexPath, index);
        switched = true;
        writeIdeVersionJson(promoted.directory, { version: targetVersion, jobId, installedAt, manifest, action: 'update' });
        writeLog(`roles switched: latest ${targetVersion}, backup ${originalRoles.latest ?? 'none'}${archivedBackup ? `, archived ${archivedBackup}` : ''}`);
        writeLog('phase health-check');
        const restarted = records.length > 0 ? await restartIdeInstances(records, writeLog) : [];
        const notReady = restarted.filter(entry => entry.ready !== true);
        if (notReady.length > 0) {
            throw new Error(`Ark Code IDE ${targetVersion} did not reach the ready state for ${notReady.map(entry => entry.workspace).join(', ')}. Log: ${logPath}`);
        }
        writeLog('phase committed');
        outcome = {
            action: 'updated',
            component: IDE_COMPONENT,
            jobId,
            ideRoot,
            versionsRoot,
            previousLatest: originalRoles.latest ?? null,
            latest: targetVersion,
            backup: originalRoles.latest ?? null,
            previousBackup: originalRoles.backup ?? null,
            archivedBackup,
            versionDirectory: promoted.directory,
            reused: promoted.reused,
            serviceApi: context.serviceApi,
            serviceApiSource: context.source,
            restarted,
            log: logPath
        };
    } catch (error) {
        failure = error;
    } finally {
        removeIdeWorkDirectory(tmpRoot, writeLog);
        removeIdeWorkDirectory(staged, writeLog);
        lock.release();
    }
    if (failure) {
        if (failure.noCandidate) {
            process.stdout.write(`Ark Code IDE is up to date. ${failure.message}\n`);
            return;
        }
        if (failure.preflight) {
            process.stderr.write(`${failure.message}\nLog: ${logPath}\n`);
            process.exitCode = 1;
            return;
        }
        await finishIdeFailure({ action: 'update', failure, originalRoles, originalNames, records, switched, targetVersion, jobId, startedAt, logPath, writeLog });
        return;
    }
    process.stdout.write(`${JSON.stringify(outcome, null, 2)}\n`);
}

function requireIdeRollbackTarget(directory, version) {
    const entryPoint = join(directory, 'lib', 'backend', 'electron-main.js');
    if (!existsSync(entryPoint)) {
        fail(`Ark Code IDE ${version} cannot be started: ${entryPoint} is missing.`);
    }
    const manifestPath = join(directory, 'RELEASE.json');
    if (!existsSync(manifestPath)) {
        fail(`Ark Code IDE ${version} cannot be started: ${manifestPath} is missing.`);
    }
    const manifest = readJson(manifestPath, null);
    if (!manifest) {
        fail(`Cannot parse the Ark Code IDE manifest ${manifestPath}.`);
    }
    try {
        validateManifest(manifest, { component: IDE_COMPONENT, version });
    } catch (error) {
        fail(`Ark Code IDE ${version} has an invalid RELEASE.json: ${error.message}`);
    }
    return manifest;
}

async function rollbackIdeVersion(options) {
    requireInstalledIdeRoot('rollback ide');
    const index = readIdeRoles();
    const originalRoles = { ...(index.roles ?? {}) };
    const originalNames = new Set(index.versions.map(entry => entry.name));
    const currentLatest = requireIdeLatestVersion(index);
    const target = options.to ?? originalRoles.backup ?? null;
    if (!target) {
        fail(`No Ark Code IDE backup version is recorded in ${indexPath}. Pass --to <version> to choose a version directory.`);
    }
    if (target === currentLatest) {
        fail(`Ark Code IDE ${target} is already the latest version.`);
    }
    if (!isSemver(target)) {
        fail(`rollback ide needs a SemVer version directory, and got ${JSON.stringify(target)}.`);
    }
    const targetDirectory = releaseLayout.dir(target);
    const manifest = requireIdeRollbackTarget(targetDirectory, target);
    const jobId = jobIdFor(IDE_COMPONENT);
    const logPath = ideJobLogPath(jobId);
    const writeLog = createIdeJobLog(logPath, jobId);
    const lock = acquireIdeUpdateLock(jobId, writeLog);
    const startedAt = new Date().toISOString();
    if (options.wait) {
        writeLog('--wait given: the launcher waits for the ready marker after the restart');
    }
    let records = [];
    let switched = false;
    let outcome = null;
    let failure = null;
    try {
        // A rollback keeps the running agent service untouched; the compatibility check of the
        // target is limited to the version directory, as the design requires for this command.
        const context = await resolveAgentServiceApi().catch(error => {
            writeLog(`agent service serviceApi is unknown: ${error.message}`);
            return null;
        });
        if (context) {
            writeLog(`agent service serviceApi ${context.serviceApi} from ${context.source}`);
            ensureNoComponentUpdateRunning(context, writeLog);
        }
        writeLog('phase switching');
        index.pending = {
            jobId,
            component: IDE_COMPONENT,
            action: 'rollback',
            targetVersion: target,
            targetPath: targetDirectory,
            rollbackVersion: currentLatest,
            rollbackPath: releaseLayout.dir(currentLatest),
            previousVersion: originalRoles.backup ?? null,
            previousPath: originalRoles.backup ? releaseLayout.dir(originalRoles.backup) : null,
            startedAt,
            pid: process.pid,
            log: logPath
        };
        writeJson(indexPath, index);
        records = await stopIdeInstances(writeLog);
        const installedAt = new Date().toISOString();
        index.roles = { latest: target, backup: currentLatest, archived: [] };
        recordIdeVersionInIndex(index, { version: target, directory: targetDirectory, jobId, installedAt, status: 'good', manifest });
        recordIdeVersionInIndex(index, { version: currentLatest, directory: releaseLayout.dir(currentLatest) });
        index.pending = null;
        index.failed = null;
        index.update = {
            jobId,
            component: IDE_COMPONENT,
            action: 'rollback',
            status: 'rolled-back',
            version: target,
            phase: 'committed',
            startedAt,
            finishedAt: installedAt,
            log: logPath
        };
        writeJson(indexPath, index);
        switched = true;
        writeIdeVersionJson(targetDirectory, { version: target, jobId, installedAt, manifest, action: 'rollback' });
        writeLog(`roles switched: latest ${target}, backup ${currentLatest}`);
        writeLog('phase health-check');
        const restarted = records.length > 0 ? await restartIdeInstances(records, writeLog) : [];
        const notReady = restarted.filter(entry => entry.ready !== true);
        if (notReady.length > 0) {
            throw new Error(`Ark Code IDE ${target} did not reach the ready state for ${notReady.map(entry => entry.workspace).join(', ')}. Log: ${logPath}`);
        }
        writeLog('phase committed');
        outcome = {
            action: 'rolled-back',
            component: IDE_COMPONENT,
            jobId,
            ideRoot,
            versionsRoot,
            latest: target,
            backup: currentLatest,
            versionDirectory: targetDirectory,
            serviceApi: context?.serviceApi ?? null,
            restarted,
            log: logPath
        };
    } catch (error) {
        failure = error;
    } finally {
        lock.release();
    }
    if (failure) {
        if (failure.preflight) {
            process.stderr.write(`${failure.message}\nLog: ${logPath}\n`);
            process.exitCode = 1;
            return;
        }
        await finishIdeFailure({ action: 'rollback', failure, originalRoles, originalNames, records, switched, targetVersion: target, jobId, startedAt, logPath, writeLog });
        return;
    }
    process.stdout.write(`${JSON.stringify(outcome, null, 2)}\n`);
}

async function updateCommand(args) {
    const component = args[0];
    if (component !== IDE_COMPONENT) {
        fail(`update takes the ide component. The agent service, with the Web UI inside its release, updates through app/bin/arkcode.mjs: node app/bin/arkcode.mjs update service.`);
    }
    const options = parseIdeCommandOptions(args.slice(1), 'update ide', 'update');
    if (options.to) {
        try {
            validateVersion(options.to);
        } catch {
            fail(`update ide --to takes a SemVer version like 0.5.1, and got ${JSON.stringify(options.to)}.`);
        }
    }
    if (options.check && options.rollback) {
        fail('update ide takes --check or --rollback, and not both.');
    }
    if (options.check) {
        await checkIdeUpdate(options);
        return;
    }
    if (options.rollback) {
        await rollbackIdeVersion({ to: options.to, wait: options.wait });
        return;
    }
    await applyIdeUpdate(options);
}

async function rollbackIdeCommand(args) {
    const options = parseIdeCommandOptions(args, 'rollback ide', 'rollback');
    if (options.to) {
        try {
            validateVersion(options.to);
        } catch {
            fail(`rollback ide --to takes a SemVer version like 0.5.1, and got ${JSON.stringify(options.to)}.`);
        }
    }
    await rollbackIdeVersion(options);
}

function pruneReleases(dryRun) {
    if (!releaseLayout.legacy && pathEntryExists(IDE_UPDATE_LOCK_PATH)
        && !updateLockIsStale(IDE_UPDATE_LOCK_PATH, readUpdateLockRecord(IDE_UPDATE_LOCK_PATH))) {
        fail('Release retention deferred while an IDE update holds the update lock.');
    }
    const protect = [...snapshotProtection, ...aliveInstances().map(entry => entry.name)];
    const { pending } = readJson(indexPath, {});
    if (pending) {
        protect.push(...[pending.targetVersion, pending.rollbackVersion, pending.previousVersion].filter(Boolean));
    }
    return releaseLayout.prune({ dryRun, protect });
}

async function runCommand(command, rest) {
    if (command === 'update') {
        return updateCommand(rest);
    }
    if (command === 'rollback' && rest[0] === IDE_COMPONENT) {
        return rollbackIdeCommand(rest.slice(1));
    }
    const { positional, options } = parseOptions(rest);
    if (command === 'plugins' || command === 'plugin-set') {
        mutatesReleases = ['enable', 'disable', 'sync'].includes(positional[0]);
    }
    if (options.stable && command !== 'build') {
        fail('--stable applies to build.');
    }
    if (options.check !== undefined) {
        fail('--check applies to update ide.');
    }
    if (options.dryRun && !['prerelease', 'prune', 'prune-archive'].includes(command)) {
        fail(`${command} does not take --dry-run.`);
    }

    switch (command) {
        case 'prune':
        case 'prune-archive':
            if (positional.length || Object.keys(options).some(key => key !== 'dryRun')) {
                fail('Usage: arkcode.mjs prune [--dry-run]');
            }
            process.stdout.write(`${JSON.stringify(pruneReleases(options.dryRun === true), null, 2)}\n`);
            break;
        case 'create':
            await createVersion(positional[0]);
            break;
        case 'build':
            await runBuild(options);
            break;
        case 'prerelease':
            await prereleaseCommand(options);
            break;
        case 'restart':
            await restartVersion(options, positional);
            break;
        case 'switch': {
            const unknownSwitchOptions = Object.keys(options).filter(key => key !== 'cdp');
            if (unknownSwitchOptions.length > 0) {
                fail('switch takes only a version name and --cdp <port>.');
            }
            await switchVersion(positional[0], parseCdpPort(options.cdp));
            break;
        }
        case 'preview': {
            const unknownPreviewOptions = Object.keys(options).filter(key => key !== 'cdp' && key !== 'label');
            if (unknownPreviewOptions.length > 0) {
                fail('preview takes only [workspace] [--cdp <port>] [--label <name>].');
            }
            if (positional.length > 1) {
                fail('Usage: arkcode.mjs preview [workspace] [--cdp <port>] [--label <name>]');
            }
            await previewVersion(positional[0], parseCdpPort(options.cdp), options.label);
            break;
        }
        case 'rollback':
            await rollbackVersion(options);
            break;
        case 'mark-good':
            markVersion(positional[0], 'good');
            break;
        case 'mark-stable':
            markVersion(positional[0], 'stable');
            break;
        case 'focus':
            await focusTarget(positional[0]);
            break;
        case 'list':
            listState();
            break;
        case 'start': {
            const unknownStartOptions = Object.keys(options).filter(key => key !== 'cdp');
            if (unknownStartOptions.length > 0) {
                fail('start takes only <latest|backup|name> [workspace] [--cdp <port>].');
            }
            if (positional.length > 2) {
                fail('Usage: arkcode.mjs start <latest|backup|name> [workspace] [--cdp <port>]');
            }
            const cdpPort = parseCdpPort(options.cdp);
            process.stdout.write(`${JSON.stringify(await startUserVersion(positional[0], positional[1], cdpPort), null, 2)}\n`);
            break;
        }
        case 'stop':
            stopInstance(positional[0]);
            break;
        case 'plugins':
        case 'plugin-set':
            runPluginCommand(positional[0], positional[1], options);
            break;
        default:
            fail('Usage: arkcode.mjs <create|build|prerelease|preview|restart|switch|rollback|mark-good|mark-stable|focus|list|start|stop|plugins|update|prune> ...');
    }
}

const [command, ...rest] = process.argv.slice(2);
let mutatesReleases = ['create', 'build', 'prerelease', 'preview', 'restart', 'switch', 'rollback',
    'mark-good', 'mark-stable', 'start', 'stop', 'update'].includes(command);

try {
    await runCommand(command, rest);
} catch (error) {
    if (!(error instanceof LauncherExit)) {
        throw error;
    }
    if (error.message) {
        process.stderr.write(`${error.message}\n`);
        process.exitCode = 1;
    }
} finally {
    // The helper can now reclaim deferred legacy snapshots after a restart. A cleanup error
    // must not hide the command's result or roll back a completed role change.
    if (mutatesReleases && !rest.includes('--dry-run') && !rest.includes('--check')) {
        try {
            pruneReleases(false);
        } catch (error) {
            process.stderr.write(`Release retention failed: ${error.message}\n`);
        }
    }
}
