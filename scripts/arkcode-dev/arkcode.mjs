#!/usr/bin/env node
/**
 * Ark Code single-instance development launcher.
 *
 * Commands:
 *   create <name>                Create versions/<name> from the current app/lib build.
 *   build [--label <name>] [--full]
 *                                Run the app build in the background, then snapshot app/lib as
 *                                versions/<name>. The fast path skips rebuild:electron and
 *                                download:plugins; --full runs the app's full npm run build.
 *   finish --label <name>        Build with the fast path, snapshot the version, mark it good,
 *                                rotate the latest and backup roles, archive the previous backup,
 *                                then commit and push the app repository. Running instances keep
 *                                running; the operator switches versions with
 *                                start-arkcode-update (.cmd on Windows, .command on macOS). A previous backup that is running stays
 *                                in place, and a failed rename does not abort the release; both
 *                                cases are reported in archiveSkipped.
 *   restart [<latest|backup|name>] [workspace] [--wait <seconds>] [--cdp <port>]
 *                                Stop every live instance, wait (default 5 seconds, skipped when
 *                                nothing was stopped), archive the versions outside the latest and
 *                                backup roles, then start the target through the same path as
 *                                `start`.
 *   start <latest|backup|name> [workspace] [--cdp <port>]
 *                                Start the target version with the workspace directory.
 *   switch <name> [--cdp <port>]
 *                                Start the version through the same path as `start`.
 *   rollback [--to <name>] [--cdp <port>]
 *                                Start the backup version (or the chosen version).
 *   mark-good <name>             Set status 'good' in versions/index.json.
 *   mark-stable <name>           Set status 'good' and the single stable flag.
 *   focus <port>                 Bring a development instance window to the front over CDP.
 *   list                         List versions, roles and running instances.
 *   stop <name|pid>              Terminate a running instance and its child processes.
 *   plugins [list|sync] [--version <name>]
 *                                Print the default and optional plugin sets and the enabled count.
 *   plugins enable <name> [--version <name>]
 *   plugins disable <name> [--version <name>]
 *                                Update data/plugin-set.json and regenerate plugins-enabled.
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
 * and the workspace directory. The launcher writes versions/running.json and waits for the ready
 * state in versions/<version>/run.log.
 *
 * The `--cdp <port>` option serves development verification alone. When the operator gives it to
 * `start`, `restart`, `switch` or `rollback`, the launcher appends
 * `--remote-debugging-port=<port>` after the version directory and the workspace, and records
 * cdpPort in versions/running.json so `list` shows it. Screenshots, DOM reads and key injection
 * then work over CDP. A missing option keeps the two-argument launch unchanged. The user start
 * scripts never pass it.
 *
 * The three user scripts sit side by side in the workspace root: start-arkcode starts the latest
 * role, start-arkcode-backup starts the backup role, and start-arkcode-update runs
 * `restart latest <workspace>`, which stops the running instance, waits 5 seconds and starts the
 * new latest. Windows uses .cmd scripts; macOS uses .command scripts, whose templates live in
 * scripts/arkcode-dev/macos.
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
 * data/plugin-set.json holds the default set (enabled at startup) and the optional set
 * (installed, enabled through `plugins enable`).
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { appendFileSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, renameSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { cp } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const isWindows = process.platform === 'win32';
/** Extension of the user start scripts in the workspace root. */
const userScriptExtension = isWindows ? '.cmd' : '.command';
const updateScriptName = `start-arkcode-update${userScriptExtension}`;

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(scriptDirectory, '..', '..');
const workspaceRoot = resolve(appRoot, '..');
const versionsRoot = join(workspaceRoot, 'versions');
const indexPath = join(versionsRoot, 'index.json');
const runningPath = join(versionsRoot, 'running.json');
const electronCli = join(appRoot, 'node_modules', 'electron', 'cli.js');
const versionCycleRoot = join(workspaceRoot, 'data', 'version-cycle');
const pluginsRoot = join(appRoot, 'plugins');
const pluginSetPath = join(workspaceRoot, 'data', 'plugin-set.json');

function fail(message) {
    process.stderr.write(`${message}\n`);
    process.exit(1);
}

function readJson(path, fallback) {
    if (!existsSync(path)) {
        return fallback;
    }
    try {
        return JSON.parse(readFileSync(path, 'utf8'));
    } catch {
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
 * data/plugin-set.json schema.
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
function prepareEnabledPlugins(versionDirectory, set) {
    const enabledDirectory = join(versionDirectory, 'plugins-enabled');
    mkdirSync(enabledDirectory, { recursive: true });
    const enabled = [];
    const missing = [];
    for (const directory of enabledPluginDirectories(set)) {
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
        const directory = join(versionsRoot, options.version);
        if (!existsSync(directory)) {
            fail(`Version ${options.version} does not exist under ${versionsRoot}.`);
        }
        return [directory];
    }
    const index = readJson(indexPath, { versions: [] });
    return (index.versions ?? [])
        .map(entry => join(versionsRoot, entry.name))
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
        fail(`Plugin set not found at ${pluginSetPath}. Build it with node data/plugin-trim/build-plugin-set.mjs.`);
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
        fail(`Plugin set not found at ${pluginSetPath}. Build it with node data/plugin-trim/build-plugin-set.mjs.`);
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

const semverPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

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

function nextSemver(version, bump) {
    const [major, minor, patch] = version.split('.').map(Number);
    if (bump === 'major') {
        return `${major + 1}.0.0`;
    }
    if (bump === 'patch') {
        return `${major}.${minor}.${patch + 1}`;
    }
    return `${major}.${minor + 1}.0`;
}

function writeAppVersion(version) {
    const packagePath = join(appRoot, 'package.json');
    const packageJson = readJson(packagePath, null);
    packageJson.version = version;
    writeJson(packagePath, packageJson);
    const lockPath = join(appRoot, 'package-lock.json');
    const lock = readJson(lockPath, null);
    if (!lock) {
        return;
    }
    lock.version = version;
    if (lock.packages && lock.packages['']) {
        lock.packages[''].version = version;
    }
    writeJson(lockPath, lock);
}

function moveVersionToArchive(name) {
    const source = join(versionsRoot, name);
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

function timestampForPath(date = new Date()) {
    return date.toISOString().replace(/[:.]/g, '-');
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
        if (name === 'from-lib' || name === 'full') {
            options[name === 'full' ? 'full' : 'fromLib'] = true;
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

async function snapshotVersion(name, metadataOverrides = {}) {
    requireSemver(name, 'The version name');
    // The running application keeps an open handle on its version directory, so the rename of an
    // existing versions/<name> fails with EBUSY. Stop that instance before snapshotting over it.
    if (aliveInstances().some(entry => entry.name === name)) {
        fail(`Version ${name} is running. Stop it before snapshotting over versions/${name}.`);
    }
    const libSource = join(appRoot, 'lib');
    if (!existsSync(join(libSource, 'backend', 'electron-main.js'))) {
        fail(`No build found at ${libSource}. Run the Theia build first.`);
    }
    mkdirSync(versionsRoot, { recursive: true });
    const versionDirectory = join(versionsRoot, name);
    if (existsSync(versionDirectory)) {
        const archived = `${versionDirectory}.prev-${timestampForPath()}`;
        renameSync(versionDirectory, archived);
        process.stdout.write(`Existing version moved to ${archived}\n`);
    }
    mkdirSync(versionDirectory, { recursive: true });
    process.stdout.write(`Copying ${libSource} -> ${versionDirectory}/lib\n`);
    await cp(libSource, join(versionDirectory, 'lib'), { recursive: true });
    await cp(join(appRoot, 'package.json'), join(versionDirectory, 'package.json'));
    symlinkSync(join(appRoot, 'node_modules'), join(versionDirectory, 'node_modules'), 'junction');
    const enabledDirectory = join(versionDirectory, 'plugins-enabled');
    mkdirSync(enabledDirectory, { recursive: true });
    symlinkSync(enabledDirectory, join(versionDirectory, 'plugins'), 'junction');
    const metadata = {
        name,
        version: name,
        path: versionDirectory,
        createdAt: new Date().toISOString(),
        source: libSource,
        ...metadataOverrides,
        git: gitInfo()
    };
    writeJson(join(versionDirectory, 'version.json'), metadata);
    const index = readJson(indexPath, { versions: [] });
    index.versions = (index.versions ?? []).filter(entry => entry.name !== name);
    index.versions.push(metadata);
    writeJson(indexPath, index);
    return metadata;
}

async function createVersion(name) {
    const metadata = await snapshotVersion(name, {
        buildLog: join(workspaceRoot, 'data', 'multi-instance-test', 'build.log')
    });
    process.stdout.write(`${JSON.stringify(metadata, null, 2)}\n`);
}

/** Build steps shared by the Windows and POSIX build scripts. */
function buildSteps(full) {
    if (full) {
        return ['npm run build'];
    }
    return [
        'npm run build:app-bar',
        'npm run build:editor-app',
        'npm run build:browser',
        'npm run build:markdown-editor',
        'npm run build:agents',
        'npm run build:agents-web',
        'npm run build:agent-service',
        'npx theia build --mode development'
    ];
}

function buildShellScript(full) {
    const quote = value => `'${value.replace(/'/g, `'\\''`)}'`;
    const lines = [
        '#!/bin/sh',
        'set -e',
        // npm and npx run on the Node.js that runs the launcher, which may differ from the first node on PATH.
        `export PATH=${quote(dirname(process.execPath))}:"$PATH"`,
        `cd ${quote(appRoot)}`,
        `echo "[arkcode] ${full ? 'full' : 'fast'} build started"`
    ];
    for (const step of buildSteps(full)) {
        lines.push(`echo "[arkcode] ${step}"`);
        lines.push(step);
    }
    lines.push('echo "[arkcode] copy the Electron entry shim"');
    lines.push('node scripts/copy-electron-start.mjs');
    lines.push('echo "[arkcode] build finished"');
    lines.push('');
    return lines.join('\n');
}

function buildCommandScript(full) {
    const lines = [
        '@echo off',
        'setlocal',
        `cd /d "${appRoot}"`,
        `echo [arkcode] ${full ? 'full' : 'fast'} build started`
    ];
    if (full) {
        lines.push('call npm run build');
        lines.push('if errorlevel 1 exit /b %errorlevel%');
    } else {
        const steps = [
            'build:app-bar',
            'build:editor-app',
            'build:browser',
            'build:markdown-editor',
            'build:agents',
            'build:agents-web',
            'build:agent-service'
        ];
        for (const step of steps) {
            lines.push(`echo [arkcode] npm run ${step}`);
            lines.push(`call npm run ${step}`);
            lines.push('if errorlevel 1 exit /b %errorlevel%');
        }
        lines.push('echo [arkcode] npx theia build --mode development');
        lines.push('call npx theia build --mode development');
        lines.push('if errorlevel 1 exit /b %errorlevel%');
    }
    lines.push('echo [arkcode] copy the Electron entry shim');
    lines.push('node scripts\\copy-electron-start.mjs');
    lines.push('if errorlevel 1 exit /b %errorlevel%');
    lines.push('echo [arkcode] build finished');
    lines.push('exit /b 0');
    lines.push('');
    return lines.join('\r\n');
}

async function runBuild(options) {
    const name = options.label ?? nextSemver(appVersion(), 'minor');
    requireSemver(name, 'The build label');
    const full = options.full === true;
    mkdirSync(versionCycleRoot, { recursive: true });
    const logPath = join(versionCycleRoot, `build-${name}.log`);
    const scriptPath = join(versionCycleRoot, `build-${name}${isWindows ? '.cmd' : '.sh'}`);
    writeFileSync(logPath, '');
    writeFileSync(scriptPath, isWindows ? buildCommandScript(full) : buildShellScript(full));
    const logHandle = openSync(logPath, 'a');
    process.stdout.write(`Build ${name} (${full ? 'full' : 'fast'} path) started in ${appRoot}\n`);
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
    const entryPoint = join(appRoot, 'lib', 'backend', 'start.js');
    if (!existsSync(entryPoint)) {
        fail(`Build reported success but ${entryPoint} is missing. See ${logPath}.`);
    }
    const metadata = await snapshotVersion(name, {
        status: 'new',
        buildLog: logPath,
        buildMode: full ? 'full' : 'fast'
    });
    process.stdout.write(`${JSON.stringify({ build: { name, exitCode: 0, log: logPath, mode: full ? 'full' : 'fast', durationSeconds }, version: metadata }, null, 2)}\n`);
}

async function finishVersion(options) {
    const bump = options.bump ?? 'minor';
    if (!['major', 'minor', 'patch'].includes(bump)) {
        fail('finish --bump takes major, minor or patch.');
    }
    const current = appVersion();
    const label = options.label ? requireSemver(options.label, 'finish --label') : nextSemver(current, bump);
    if (label === current) {
        fail(`finish needs a version different from the current version ${current}.`);
    }
    if (aliveInstances().some(entry => entry.name === label)) {
        fail(`Version ${label} is running. Stop it before finishing ${label}, because the snapshot replaces versions/${label}.`);
    }
    const before = readJson(indexPath, { versions: [], roles: {} });
    const oldLatest = before.roles?.latest ?? null;
    const oldBackup = before.roles?.backup ?? null;
    writeAppVersion(label);
    await runBuild({ label, full: false });
    const index = readJson(indexPath, { versions: [], roles: {} });
    const archived = [];
    const archiveSkipped = [];
    const liveNames = aliveInstances().map(entry => entry.name);
    if (oldBackup && oldBackup !== label && oldBackup !== oldLatest) {
        if (liveNames.includes(oldBackup)) {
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
    const entry = (index.versions ?? []).find(candidate => candidate.name === label);
    if (entry) {
        entry.status = 'good';
        entry.version = label;
    }
    const snapshotPath = join(versionsRoot, label, 'version.json');
    const snapshot = readJson(snapshotPath, null);
    if (snapshot) {
        snapshot.status = 'good';
        writeJson(snapshotPath, snapshot);
    }
    const backup = oldLatest && oldLatest !== label ? oldLatest : null;
    index.versions = (index.versions ?? []).filter(candidate => candidate.name === label || candidate.name === backup);
    index.roles = { latest: label, backup, archived: [] };
    writeJson(indexPath, index);
    const submission = submitVersion(label);
    process.stdout.write(`${JSON.stringify({ finished: label, version: label, roles: index.roles, archived, archiveSkipped, restartScript: updateScriptName, submission }, null, 2)}\n`);
    if (!submission.ok) {
        fail(`The ${label} snapshot is finished, and the GitHub submission failed at ${submission.step}: ${submission.error}`);
    }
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
        exists: existsSync(entry.path)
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

async function startUserVersion(target, workspaceDirectory, cdpPort) {
    const name = resolveVersionTarget(target);
    const versionDirectory = join(versionsRoot, name);
    const entryPoint = join(versionDirectory, 'lib', 'backend', 'electron-main.js');
    if (!existsSync(entryPoint)) {
        fail(`Version ${name} has no lib/backend/electron-main.js at ${entryPoint}.`);
    }
    if (!existsSync(electronCli)) {
        fail(`Electron CLI not found at ${electronCli}.`);
    }
    const workspace = resolve(workspaceDirectory ?? workspaceRoot);
    if (!existsSync(workspace)) {
        fail(`Workspace does not exist: ${workspace}`);
    }
    const live = aliveInstances();
    if (live.length > 0) {
        const targetInstance = live.find(entry => entry.name === name);
        if (targetInstance) {
            process.stdout.write(`${JSON.stringify({ action: 'already-running', ...instanceSummary(targetInstance) }, null, 2)}\n`);
            process.exit(0);
        }
        const running = live.map(instanceSummary);
        process.stdout.write(`${JSON.stringify({ action: 'blocked', target: name, running }, null, 2)}\n`);
        process.stderr.write(`Version ${running.map(entry => entry.name).join(', ')} is running. Close it, or run ${updateScriptName} to switch to ${name}.\n`);
        process.exit(1);
    }
    const layout = ensurePluginLayout(versionDirectory);
    // All 93 plugins stay installed in app/plugins. plugins-enabled holds one junction per
    // enabled plugin to app/plugins/<plugin> and is regenerated on every start so plugin-set
    // changes take effect.
    const pluginSet = readPluginSet();
    if (!pluginSet) {
        process.stderr.write(`Plugin set not found at ${pluginSetPath}; enabling every installed plugin.\n`);
    }
    const pluginState = prepareEnabledPlugins(versionDirectory, pluginSet ?? {
        default: installedPluginDirectories().map(directory => ({ dir: directory })),
        optional: [],
        enabledExtras: [],
        disabled: []
    });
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
    const command = [process.execPath, electronCli, ...argumentsForElectron].map(part => (part.includes(' ') ? `"${part}"` : part)).join(' ');
    const logPath = join(versionDirectory, 'run.log');
    const logHandle = openSync(logPath, 'w');
    const child = spawn(process.execPath, [electronCli, ...argumentsForElectron], {
        cwd: versionDirectory,
        detached: true,
        stdio: ['ignore', logHandle, logHandle],
        env: { ...process.env }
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
            conflicts: pluginState.conflicts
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
        running.instances = running.instances.filter(entry => entry.pid !== child.pid);
        writeJson(runningPath, running);
        fail(`Version ${name} did not reach the ready state (${readyState.reason}). Log: ${logPath}\n${readLogTail(logPath, 20)}`);
    }
    return record;
}

async function switchVersion(target, cdpPort) {
    const record = await startUserVersion(target, workspaceRoot, cdpPort);
    process.stdout.write(`${JSON.stringify({ action: 'started', switchedTo: record.name, ...instanceSummary(record), ready: record.ready, syncPlugins: record.syncPlugins, startPlugins: record.startPlugins }, null, 2)}\n`);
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
 * version being started into versions/archive. `finish` leaves a version in place when the running
 * instance holds its directory, and this cleanup archives it after the instances are stopped.
 * Best effort: a failed rename prints a warning and the restart continues.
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
    const workspace = positional[1] ?? workspaceRoot;
    const waitSeconds = parseWaitSeconds(options.wait);
    // The port check runs before the stop step, so a bad value leaves the live instance alone.
    const cdpPort = parseCdpPort(options.cdp);
    const name = resolveVersionTarget(target);
    const live = aliveInstances();
    const stopped = live.length > 0 ? stopInstances(live.map(entry => entry.name)) : [];
    if (stopped.length > 0) {
        process.stdout.write(`Stopped ${stopped.map(entry => `${entry.name} (pid ${entry.pid})`).join(', ')}. Waiting ${waitSeconds}s before starting ${name}.\n`);
        await delay(waitSeconds * 1000);
    } else {
        process.stdout.write(`No live instance to stop. Starting ${name} without a wait.\n`);
    }
    const archived = archiveOrphanVersions(name);
    const record = await startUserVersion(name, workspace, cdpPort);
    process.stdout.write(`${JSON.stringify({ action: 'started', restartedTo: record.name, ...instanceSummary(record), ready: record.ready, syncPlugins: record.syncPlugins, startPlugins: record.startPlugins, stopped, archived }, null, 2)}\n`);
}

function versionCandidates() {
    const index = readJson(indexPath, { versions: [] });
    return (index.versions ?? []).filter(entry => existsSync(join(versionsRoot, entry.name, 'lib', 'backend', 'electron-main.js')));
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
    running.instances = instances.filter(entry => !matches.includes(entry));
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
    running.instances = instances.filter(entry => !matches.includes(entry));
    writeJson(runningPath, running);
    process.stdout.write(`Stopped ${matches.map(entry => entry.pid).join(', ')}\n`);
}

const [command, ...rest] = process.argv.slice(2);
const { positional, options } = parseOptions(rest);

switch (command) {
    case 'create':
        await createVersion(positional[0]);
        break;
    case 'build':
        await runBuild(options);
        break;
    case 'finish':
        await finishVersion(options);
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
        fail('Usage: arkcode.mjs <create|build|finish|restart|switch|rollback|mark-good|mark-stable|focus|list|start|stop|plugins> ...');
}
