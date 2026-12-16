#!/usr/bin/env node
/**
 * Ark Code IDE launcher.
 *
 * The agent-service release installs this launcher as arkcode-ide. It starts the installed IDE
 * release recorded in <prefix>/components.json, reports its version, and forwards the component
 * management commands to <prefix>/bin/arkcode.mjs.
 *
 * The script uses Node built-ins and ./platform.mjs only.
 */
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicJson, readComponents, resolvePrefix } from './platform.mjs';

const home = resolve(process.env.ARKCODE_HOME || join(homedir(), '.arkcode'));

const helpText = `Ark Code IDE

Usage:
  arkcode-ide launch [workspace]   Start the installed Ark Code IDE release.
  arkcode-ide [workspace]          Same as launch without a command.
  arkcode-ide version              Print the installed Ark Code IDE version.
  arkcode-ide help                 Print this help.
  arkcode-ide update|rollback ...  Forward to arkcode.mjs component commands.
  arkcode-ide inject ...           Forward to the local feed inject command.
  arkcode-ide components|status    Forward to arkcode.mjs.
`;

function fail(message, exitCode = 1) {
    process.stderr.write(`arkcode-ide: ${message}\n`);
    process.exit(exitCode);
}

function theiaConfigDirectory() {
    const override = typeof process.env.THEIA_CONFIG_DIR === 'string' ? process.env.THEIA_CONFIG_DIR.trim() : '';
    return override || join(home, 'theia');
}

function isDirectory(path) {
    try {
        return statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
    } catch {
        return false;
    }
}

/** Returns the first recorded recent workspace directory that still exists. */
function lastRecentWorkspaceDirectory(configDirectory) {
    let parsed;
    try {
        parsed = JSON.parse(readFileSync(join(configDirectory, 'recentworkspace.json'), 'utf8'));
    } catch {
        return undefined;
    }
    const roots = Array.isArray(parsed?.recentRoots) ? parsed.recentRoots : [];
    for (const entry of roots) {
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
        if (isDirectory(directory)) {
            return directory;
        }
    }
    return undefined;
}

/** Reads <prefix>/run/ide.json and returns the record, or null when it is missing or invalid. */
function readIdeRunRecord(prefix) {
    const path = join(prefix, 'run', 'ide.json');
    if (!existsSync(path)) {
        return null;
    }
    try {
        const parsed = JSON.parse(readFileSync(path, 'utf8'));
        return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
        return null;
    }
}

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

/** Returns the stable macOS application bundle installed in the user Applications directory. */
function stableMacAppBundle() {
    return join(homedir(), 'Applications', 'Ark Code.app');
}

/** Returns true when the macOS application bundle has a Contents/Info.plist file. */
function hasMacBundleInfoPlist(bundle) {
    try {
        return statSync(join(bundle, 'Contents', 'Info.plist'), { throwIfNoEntry: false })?.isFile() === true;
    } catch {
        return false;
    }
}

function ideElectronExecutable(releasePath) {
    const relativePath = process.platform === 'darwin'
        ? join('node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron')
        : process.platform === 'win32'
            ? join('node_modules', 'electron', 'dist', 'electron.exe')
            : join('node_modules', 'electron', 'dist', 'electron');
    const executable = join(releasePath, relativePath);
    if (!existsSync(executable)) {
        fail(`The Ark Code IDE release ${releasePath} has no Electron executable at ${executable}.`);
    }
    return executable;
}

async function runLaunch(workspaceArgument) {
    const prefix = await resolvePrefix({ env: process.env, home });
    const registry = await readComponents(prefix);
    const entry = registry.components?.ide;
    if (!entry || !entry.version || !entry.current) {
        fail(`Ark Code IDE is not installed in ${prefix}. Install an arkcode-ide release first.`);
    }
    const releasePath = resolve(entry.current);
    if (!isDirectory(releasePath)) {
        fail(`The installed Ark Code IDE release directory does not exist: ${releasePath}`);
    }
    const configDirectory = theiaConfigDirectory();
    let workspace;
    if (workspaceArgument !== undefined) {
        workspace = resolve(workspaceArgument);
        if (!isDirectory(workspace)) {
            fail(`Workspace directory does not exist: ${workspace}`);
        }
    } else {
        workspace = lastRecentWorkspaceDirectory(configDirectory);
    }
    const existingRecord = readIdeRunRecord(prefix);
    if (existingRecord && isProcessAlive(existingRecord.pid)) {
        const existingReleasePath = typeof existingRecord.releasePath === 'string' && existingRecord.releasePath.length > 0
            ? resolve(existingRecord.releasePath)
            : releasePath;
        if (process.platform === 'darwin') {
            const bundle = stableMacAppBundle();
            if (hasMacBundleInfoPlist(bundle)) {
                spawnSync('open', ['-a', bundle], { stdio: 'ignore' });
            }
        }
        const existingVersion = typeof existingRecord.version === 'string' && existingRecord.version.length > 0
            ? existingRecord.version
            : entry.version;
        const existingWorkspace = typeof existingRecord.workspace === 'string' ? existingRecord.workspace : (workspace ?? null);
        process.stdout.write(`${JSON.stringify({
            action: 'already-running',
            pid: existingRecord.pid,
            version: existingVersion,
            releasePath: existingReleasePath,
            workspace: existingWorkspace
        })}\n`);
        return;
    }
    let executable;
    let argumentsList;
    if (process.platform === 'darwin') {
        const stableBundle = stableMacAppBundle();
        const stableExecutable = join(stableBundle, 'Contents', 'MacOS', 'Electron');
        if (existsSync(stableExecutable) && hasMacBundleInfoPlist(stableBundle)) {
            executable = stableExecutable;
            argumentsList = [];
        } else {
            process.stderr.write(`arkcode-ide: warning: the system app entry ${stableBundle} is missing or incomplete; launching the release Electron executable directly. Reinstall the IDE to refresh the system app entry.\n`);
        }
    }
    if (!executable) {
        executable = ideElectronExecutable(releasePath);
        argumentsList = [releasePath];
        if (workspace) {
            argumentsList.push(workspace);
        }
    }
    const existingConfig = typeof process.env.THEIA_CONFIG_DIR === 'string' ? process.env.THEIA_CONFIG_DIR.trim() : '';
    if (!existingConfig) {
        mkdirSync(configDirectory, { recursive: true });
    }
    const environment = {
        ...process.env,
        ARKCODE_INSTALL_PREFIX: prefix,
        ARKCODE_IDE_VERSION: entry.version,
        ARKCODE_IDE_RELEASE: releasePath,
        ARKCODE_IDE_INSTALLED: '1',
        ARKCODE_WORKSPACE: workspace ?? '',
        THEIA_CONFIG_DIR: configDirectory
    };
    let logPath = null;
    let logHandle = null;
    try {
        mkdirSync(join(prefix, 'logs'), { recursive: true });
        logPath = join(prefix, 'logs', 'ide-launch.log');
        logHandle = openSync(logPath, 'a');
    } catch {
        logPath = null;
        logHandle = null;
    }
    let child;
    try {
        child = spawn(executable, argumentsList, {
            cwd: releasePath,
            detached: true,
            windowsHide: true,
            stdio: logHandle === null ? 'ignore' : ['ignore', logHandle, logHandle],
            env: environment
        });
    } finally {
        if (logHandle !== null) {
            closeSync(logHandle);
        }
    }
    child.on('error', () => {});
    child.unref();
    const pid = child.pid;
    if (!Number.isInteger(pid) || pid <= 0) {
        fail(`Failed to start Ark Code IDE ${entry.version} from ${releasePath}.`);
    }
    const startedAt = new Date().toISOString();
    const record = {
        pid,
        version: entry.version,
        releasePath,
        workspace: workspace ?? null,
        startedAt
    };
    await atomicJson(join(prefix, 'run', 'ide.json'), record);
    process.stdout.write(`${JSON.stringify({ ...record, log: logPath })}\n`);
}

async function runVersion() {
    const prefix = await resolvePrefix({ env: process.env, home });
    const registry = await readComponents(prefix);
    const version = registry.components?.ide?.version;
    process.stdout.write(`${typeof version === 'string' && version.length > 0 ? version : 'unknown'}\n`);
}

async function forwardToCli(args) {
    const prefix = await resolvePrefix({ env: process.env, home });
    const cliPath = join(prefix, 'bin', 'arkcode.mjs');
    if (!existsSync(cliPath)) {
        fail(`The component CLI is missing at ${cliPath}.`);
    }
    const result = spawnSync(process.execPath, [cliPath, ...args], {
        cwd: process.cwd(),
        stdio: 'inherit',
        env: { ...process.env, ARKCODE_INSTALL_PREFIX: prefix }
    });
    if (result.error) {
        fail(`Cannot run ${cliPath}: ${result.error.message}`);
    }
    process.exit(result.status ?? 1);
}

const [command, ...rest] = process.argv.slice(2);

try {
    if (command === undefined) {
        await runLaunch(undefined);
    } else if (command === 'launch') {
        const workspaceArguments = rest.filter(argument => !argument.startsWith('-'));
        if (workspaceArguments.length > 1) {
            fail('launch takes one workspace path at most. Usage: arkcode-ide launch [workspace]');
        }
        await runLaunch(workspaceArguments[0]);
    } else if (command === 'version' || command === '--version' || command === '-v') {
        await runVersion();
    } else if (command === 'help' || command === '--help' || command === '-h') {
        process.stdout.write(helpText);
    } else {
        await forwardToCli(process.argv.slice(2));
    }
} catch (error) {
    fail(error.message);
}
