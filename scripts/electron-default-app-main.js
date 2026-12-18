/**
 * Entry point of the default app replacement inside the patched Electron bundle.
 *
 * When launched with an application path argument, as `electron <appPath> ...` and the Ark Code
 * development launcher do, this module performs the same parsing and application loading as the
 * stock Electron 42 default app. macOS starts the bundle with no app path argument when the user
 * clicks the Dock icon while Ark Code is not running. In that case, when an installed prefix has
 * an IDE release, this module loads that release in the same process after recording
 * <prefix>/run/ide.json and setting the ARKCODE_* environment variables. When no installed IDE
 * release is found, it starts the latest Ark Code version through the development launcher, so the
 * Dock click behaves like `arkcode start latest`.
 *
 * This file is copied verbatim into default_app.asar as main.js by
 * scripts/patch-electron-default-app.mjs. The asar package.json carries no type field, so this
 * file runs as CommonJS.
 */
const { spawn } = require('node:child_process');
const {
    accessSync,
    appendFileSync,
    closeSync,
    constants,
    existsSync,
    mkdirSync,
    openSync,
    readFileSync,
    statSync,
    writeFileSync
} = require('node:fs');
const Module = require('node:module');
const { homedir } = require('node:os');
const { basename, dirname, extname, join, resolve } = require('node:path');
const url = require('node:url');
const { app, dialog } = require('electron');

// __dirname is <workspace>/app/node_modules/electron/dist/Electron.app/Contents/Resources/default_app.asar.
// Each parent level removes one component, so eight levels climb Resources, Contents, Electron.app,
// dist, electron, node_modules and app, and resolve to the workspace root.
const WORKSPACE_ROOT = resolve(__dirname, '../../../../../../../..');
const LAUNCHER_PATH = join(WORKSPACE_ROOT, 'app', 'scripts', 'arkcode-dev', 'arkcode.mjs');
const LOG_PATH = join(WORKSPACE_ROOT, '.onetime', 'logs', 'dock-launch.log');
const NODE_CANDIDATES = [
    process.env.ARKCODE_NODE,
    '/opt/homebrew/opt/node@24/bin/node',
    '/usr/local/opt/node@24/bin/node',
    '/opt/homebrew/bin/node',
    '/usr/local/bin/node'
].filter(Boolean);

/** Appends one timestamped line to the dock launch log, ignoring log failures. */
function appendLogLine(message) {
    try {
        mkdirSync(dirname(LOG_PATH), { recursive: true });
        appendFileSync(LOG_PATH, `${new Date().toISOString()} ${message}\n`);
    } catch {
        // The log is diagnostic output, so a failed write does not stop the launch path.
    }
}

/** Returns the first executable Node.js binary among the candidates, or undefined. */
function findNodeBinary() {
    for (const candidate of NODE_CANDIDATES) {
        try {
            accessSync(candidate, constants.X_OK);
            return candidate;
        } catch {
            // Missing or non-executable candidates are skipped.
        }
    }
    return undefined;
}

/** Reads a JSON file and returns null when the file is missing or invalid. */
function readJsonFile(path) {
    try {
        return JSON.parse(readFileSync(path, 'utf8'));
    } catch {
        return null;
    }
}

/** Returns true when path exists and is a directory. */
function isDirectory(path) {
    try {
        return statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
    } catch {
        return false;
    }
}

/** Returns true when path exists and is a regular file. */
function isFile(path) {
    try {
        return statSync(path, { throwIfNoEntry: false })?.isFile() === true;
    } catch {
        return false;
    }
}

/** Returns the ARKCODE_HOME directory, defaulting to ~/.arkcode. */
function arkcodeHomeDirectory() {
    const configured = typeof process.env.ARKCODE_HOME === 'string' ? process.env.ARKCODE_HOME.trim() : '';
    return resolve(configured || join(homedir(), '.arkcode'));
}

/** Returns the platform default install prefix that matches bin/platform.mjs. */
function defaultInstallPrefix() {
    if (process.platform === 'darwin') {
        return join(homedir(), 'Library', 'Application Support', 'ArkCode');
    }
    if (process.platform === 'win32') {
        const localAppData = typeof process.env.LOCALAPPDATA === 'string' && process.env.LOCALAPPDATA.trim()
            ? process.env.LOCALAPPDATA.trim()
            : join(homedir(), 'AppData', 'Local');
        return join(localAppData, 'ArkCode');
    }
    const fallback = join(homedir(), '.local', 'share', 'arkcode');
    if (existsSync('/opt/arkcode')) {
        try {
            accessSync('/opt/arkcode', constants.W_OK);
            return '/opt/arkcode';
        } catch {
            return fallback;
        }
    }
    try {
        accessSync('/opt', constants.W_OK);
        return '/opt/arkcode';
    } catch {
        return fallback;
    }
}

/** Resolves the installed prefix from the environment, install.json or the platform default. */
function resolveInstalledPrefix(arkHome) {
    const explicit = typeof process.env.ARKCODE_INSTALL_PREFIX === 'string'
        ? process.env.ARKCODE_INSTALL_PREFIX.trim()
        : '';
    if (explicit) {
        return resolve(explicit);
    }
    const installRecord = readJsonFile(join(arkHome, 'install.json'));
    const servicePrefix = installRecord && typeof installRecord.servicePrefix === 'string'
        ? installRecord.servicePrefix.trim()
        : '';
    if (servicePrefix) {
        return resolve(servicePrefix);
    }
    return resolve(defaultInstallPrefix());
}

/** Returns the first recorded recent workspace directory that still exists. */
function lastRecentWorkspaceDirectory(configDirectory) {
    const parsed = readJsonFile(join(configDirectory, 'recentworkspace.json'));
    const roots = Array.isArray(parsed?.recentRoots) ? parsed.recentRoots : [];
    for (const entry of roots) {
        if (typeof entry !== 'string') {
            continue;
        }
        let urlValue;
        try {
            urlValue = new URL(entry);
        } catch {
            continue;
        }
        if (urlValue.protocol !== 'file:') {
            continue;
        }
        let directory;
        try {
            directory = url.fileURLToPath(urlValue);
        } catch {
            continue;
        }
        if (isDirectory(directory)) {
            return directory;
        }
    }
    return undefined;
}

/**
 * Resolves an installed IDE release for a Dock click or a no-argument launch. Returns null when
 * the prefix has no installed IDE release, so the development fallback can take over. The
 * working directory switches to the release directory so the launch matches `arkcode-ide
 * launch`, whose working directory is the version directory.
 */
function resolveInstalledDockLaunch() {
    const arkHome = arkcodeHomeDirectory();
    const prefix = resolveInstalledPrefix(arkHome);
    const registry = readJsonFile(join(prefix, 'components.json'));
    const ideEntry = registry?.components?.ide;
    const registeredRelease = ideEntry && typeof ideEntry.current === 'string' ? ideEntry.current.trim() : '';
    if (!registeredRelease) {
        return null;
    }
    const registeredPath = resolve(registeredRelease);
    if (!isDirectory(registeredPath) || !isFile(join(registeredPath, 'package.json'))) {
        return null;
    }
    const envRelease = typeof process.env.ARKCODE_IDE_RELEASE === 'string' ? process.env.ARKCODE_IDE_RELEASE.trim() : '';
    const releasePath = resolve(envRelease || registeredPath);
    if (!isDirectory(releasePath) || !isFile(join(releasePath, 'package.json'))) {
        throw new Error(`Ark Code IDE release ${releasePath} does not exist or has no package.json. Reinstall Ark Code or refresh the system app entry.`);
    }
    process.chdir(releasePath);
    const envVersion = typeof process.env.ARKCODE_IDE_VERSION === 'string' ? process.env.ARKCODE_IDE_VERSION.trim() : '';
    const registeredVersion = typeof ideEntry.version === 'string' ? ideEntry.version.trim() : '';
    const version = envVersion || registeredVersion;
    if (!version) {
        throw new Error(`The Ark Code IDE version is missing from ${join(prefix, 'components.json')}.`);
    }
    const existingConfig = typeof process.env.THEIA_CONFIG_DIR === 'string' ? process.env.THEIA_CONFIG_DIR.trim() : '';
    const configDirectory = existingConfig || join(arkHome, 'theia');
    const envWorkspace = typeof process.env.ARKCODE_WORKSPACE === 'string' ? process.env.ARKCODE_WORKSPACE.trim() : '';
    const workspace = envWorkspace ? resolve(envWorkspace) : lastRecentWorkspaceDirectory(configDirectory);
    if (!existsSync(configDirectory)) {
        mkdirSync(configDirectory, { recursive: true });
    }
    process.env.ARKCODE_INSTALL_PREFIX = prefix;
    process.env.ARKCODE_IDE_VERSION = version;
    process.env.ARKCODE_IDE_RELEASE = releasePath;
    process.env.ARKCODE_IDE_INSTALLED = '1';
    process.env.THEIA_CONFIG_DIR = configDirectory;
    delete process.env.ARKCODE_WORKSPACE;
    const runDirectory = join(prefix, 'run');
    mkdirSync(runDirectory, { recursive: true });
    const record = {
        pid: process.pid,
        version,
        releasePath,
        workspace: workspace ?? null,
        startedAt: new Date().toISOString()
    };
    writeFileSync(join(runDirectory, 'ide.json'), `${JSON.stringify(record, null, 2)}\n`);
    process.argv = [process.argv[0], releasePath, ...(workspace ? [workspace] : [])];
    return { releasePath };
}

/** Shows the failure to the user, records it in the log and ends the default app. */
function fail(message) {
    appendLogLine(message);
    dialog.showErrorBox('Ark Code', message);
    app.exit(1);
}

/** Runs the existing Dock launch behavior when no application path is given. */
function runDockLaunch() {
    if (!existsSync(LAUNCHER_PATH)) {
        fail(`Ark Code launcher not found at ${LAUNCHER_PATH} for workspace ${WORKSPACE_ROOT}`);
        return;
    }
    const nodePath = findNodeBinary();
    if (!nodePath) {
        fail(`No Node.js binary found for the Ark Code dock launch in workspace ${WORKSPACE_ROOT}`);
        return;
    }
    appendLogLine(`Dock launch: workspace=${WORKSPACE_ROOT} node=${nodePath} launcher=${LAUNCHER_PATH}`);
    mkdirSync(dirname(LOG_PATH), { recursive: true });
    let logFd;
    try {
        logFd = openSync(LOG_PATH, 'a');
        // The launcher runs node tools from Homebrew or /usr/local, so their bin directories lead
        // the inherited PATH.
        const env = {
            ...process.env,
            PATH: [dirname(nodePath), '/opt/homebrew/bin', '/usr/local/bin', process.env.PATH].filter(Boolean).join(':')
        };
        const child = spawn(nodePath, [LAUNCHER_PATH, 'start', 'latest'], {
            cwd: WORKSPACE_ROOT,
            detached: true,
            stdio: ['ignore', logFd, logFd],
            env
        });
        child.unref();
        closeSync(logFd);
        logFd = undefined;
        app.exit(0);
    } catch (error) {
        if (logFd !== undefined) {
            try {
                closeSync(logFd);
            } catch {
                // The descriptor may already be closed.
            }
        }
        fail(`Ark Code dock launch failed in workspace ${WORKSPACE_ROOT}: ${error.message}`);
    }
}

/** Builds the default desktop name like Electron's desktop-name helper. */
function defaultDesktopName(name) {
    const slug = name &&
        name
            .normalize('NFKD')
            .replace(/\p{M}/gu, '')
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-+|-+$/g, '');
    return slug ? `${slug}.desktop` : `${basename(process.execPath)}.desktop`;
}

/** Shows the stock Electron startup error and ends the process with status 1. */
function showErrorMessage(message) {
    app.focus();
    dialog.showErrorBox('Error launching app', message);
    process.exit(1);
}

/**
 * Loads one application package directory or entry file like the stock default app.
 * installedName overrides the package name when a package has no productName, so the installed
 * macOS bundle keeps the Ark Code application name.
 */
async function loadApplicationPackage(packagePath, { installedName } = {}) {
    // Add a flag indicating app is started from default app.
    Object.defineProperty(process, 'defaultApp', {
        configurable: false,
        enumerable: true,
        value: true
    });
    try {
        // Override app's package.json data.
        packagePath = resolve(packagePath);
        const packageJsonPath = join(packagePath, 'package.json');
        let appPath;
        let packageJson;
        if (existsSync(packageJsonPath)) {
            try {
                packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf8'));
            } catch (error) {
                showErrorMessage(`Unable to parse ${packageJsonPath}\n\n${error.message}`);
                return;
            }
            if (packageJson.version) {
                app.setVersion(packageJson.version);
            }
            if (packageJson.productName) {
                app.name = packageJson.productName;
            } else if (installedName) {
                app.name = installedName;
            } else if (packageJson.name) {
                app.name = packageJson.name;
            }
            if (typeof app.setDesktopName === 'function') {
                app.setDesktopName(packageJson.desktopName || defaultDesktopName(app.name));
            }
            // Set v8 flags, deliberately lazy load so that apps that do not use this
            // feature do not pay the price.
            if (packageJson.v8Flags) {
                require('node:v8').setFlagsFromString(packageJson.v8Flags);
            }
            appPath = packagePath;
        }
        let filePath;
        try {
            filePath = Module._resolveFilename(packagePath, null, true);
            app.setAppPath(appPath || dirname(filePath));
        } catch (error) {
            showErrorMessage(`Unable to find Electron app at ${packagePath}\n\n${error.message}`);
            return;
        }
        // Run the app. CommonJS entry points load synchronously through Module._load, matching
        // Electron's own CJS app loading path; ESM entry points use dynamic import.
        if (extname(filePath) !== '.mjs' && packageJson?.type !== 'module') {
            Module._load(filePath, null, true);
        } else {
            await import(url.pathToFileURL(filePath).toString());
        }
    } catch (error) {
        console.error('App threw an error during load');
        console.error(error.stack || error);
        throw error;
    }
}

/** Parses command line options like Electron 42's stock default app. */
function parseOptions(argv) {
    const option = {
        file: null,
        noHelp: Boolean(process.env.ELECTRON_NO_HELP),
        version: false,
        webdriver: false,
        interactive: false,
        abi: false,
        modules: []
    };
    let nextArgIsRequire = false;
    for (const arg of argv) {
        if (nextArgIsRequire) {
            option.modules.push(arg);
            nextArgIsRequire = false;
            continue;
        } else if (arg === '--version' || arg === '-v') {
            option.version = true;
            break;
        } else if (arg.match(/^--app=/)) {
            option.file = arg.split('=')[1];
            break;
        } else if (arg === '--interactive' || arg === '-i' || arg === '-repl') {
            option.interactive = true;
        } else if (arg === '--test-type=webdriver') {
            option.webdriver = true;
        } else if (arg === '--require' || arg === '-r') {
            nextArgIsRequire = true;
            continue;
        } else if (arg === '--abi' || arg === '-a') {
            option.abi = true;
            continue;
        } else if (arg === '--no-help') {
            option.noHelp = true;
            continue;
        } else if (arg[0] === '-') {
            continue;
        } else {
            option.file = arg;
            break;
        }
    }
    if (nextArgIsRequire) {
        console.error('Invalid Usage: --require [file]\n\n"file" is required');
        process.exit(1);
    }
    return option;
}

async function main() {
    const option = parseOptions(process.argv.slice(1));
    // Set up preload modules.
    if (option.modules.length > 0) {
        Module._preloadModules(option.modules);
    }
    if (option.file && !option.webdriver) {
        const file = option.file;
        const protocol = URL.canParse(file) ? new URL(file).protocol : null;
        const extension = extname(file);
        if (protocol === 'http:' || protocol === 'https:' || protocol === 'file:' || protocol === 'chrome:') {
            showErrorMessage(`Unable to find Electron app at ${file}\n\nThis Electron default app replacement only opens application package directories.`);
            return;
        }
        if (extension === '.html' || extension === '.htm') {
            showErrorMessage(`Unable to find Electron app at ${resolve(file)}\n\nThis Electron default app replacement only opens application package directories.`);
            return;
        }
        await loadApplicationPackage(file);
    } else if (option.version) {
        console.log('v' + process.versions.electron);
        process.exit(0);
    } else if (option.abi) {
        console.log(process.versions.modules);
        process.exit(0);
    } else {
        let installed;
        try {
            installed = resolveInstalledDockLaunch();
        } catch (error) {
            fail(error.message);
            return;
        }
        if (installed) {
            await loadApplicationPackage(installed.releasePath, { installedName: 'Ark Code' });
            return;
        }
        runDockLaunch();
    }
}

main().catch(error => {
    console.error(error);
    dialog.showErrorBox('Error launching app', error && error.stack ? error.stack : String(error));
    app.exit(1);
});
