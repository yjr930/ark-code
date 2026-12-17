#!/usr/bin/env node
/**
 * Ark Code command line entry point for the agent service.
 *
 * The lifecycle commands manage one service process per ARKCODE_HOME. The state file lives in
 * <home>/run/arkcode.json, the service log lives in <home>/logs/arkcode.log, and the health check
 * targets https://127.0.0.1:<port>/api/health with the self-signed service certificate.
 *
 * The lifecycle commands are start, stop, restart, service restart, status, logs and serve.
 * `service restart` builds the Web UI and the service from the source checkout first, then runs the
 * same stop and start path as `restart`, so its help text stays out of an installed release.
 *
 * Explicit `source` commands use a separate home and local builds. They verify the health response's
 * home and stop only a recorded checkout process that owns the configured listener.
 *
 * Outside explicit source mode, the stop command owns the configured TCP port. It stops the recorded pid, then stops every other
 * listener on that port (netstat on Windows, lsof elsewhere), waits up to 5 s for the port to become
 * free, and exits nonzero with the surviving pids when the port stays bound. The state file is
 * removed only after the port is free. Both start paths clear a listener that holds the port while
 * /api/health does not answer, and they stop with a failure instead of spawning a second service
 * process on the same port.
 *
 * The service log rotates before an append when it exceeds 20 * 1024 * 1024 bytes. The current file
 * moves to arkcode.log.1 and the earlier files shift to arkcode.log.2 and arkcode.log.3.
 *
 * `desktop` delegates to the unchanged desktop development launcher at
 * app/scripts/arkcode-dev/arkcode.mjs. The service commands never call the desktop launcher.
 *
 * The CLI also runs from an installed prefix as <prefix>/bin/arkcode.mjs. When
 * <prefix>/components.json exists, `start` launches the current agent-service release and points
 * ARKCODE_WEB_DIR at the current agent-web release. Without a prefix or registry the CLI keeps the
 * source checkout behavior: app/packages/agent-service/dist/index.js and app/lib/agents-web.
 *
 * An installed update runs in two steps. `__update --job <jobId> --until install` downloads, stages
 * and validates the agent-service release and the agent-web release of the same version, writes the
 * pending transaction and leaves the job `ready`; the running service keeps serving the old release.
 * `__switch --job <jobId>` takes <prefix>/restart.lock, records its takeover in
 * <prefix>/run/restart.json, stops the old service, starts the staged release, health-checks it and
 * commits or rolls back the registry. `__update --job <jobId> --until all` runs both steps in one
 * process, which the operator CLI uses by default; `arkcode update service --no-restart` and
 * `arkcode rollback service --no-restart` spawn the updater with `--until install` instead, so the
 * job ends at `ready` and the service keeps serving until the operator restarts it. Both steps
 * share one switch routine. `start` and `serve` resolve a pending transaction that an interrupted
 * restart left behind before they launch a release, so a restart that died between the stop and
 * the start stays recoverable.
 *
 * The `release` command writes one component artifact and the local release feed. It never creates
 * a tag or a GitHub Release, and `--no-publish` stays accepted for compatibility. Formal agent
 * releases run through `npm run release:prepare` and `npm run release:publish`.
 *
 * The script uses Node built-ins only.
 */
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import https from 'node:https';
import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
    abandonPending,
    acquireLock as platformAcquireLock,
    acquireRestartLock,
    appendLog,
    atomicJson,
    checkRequiredFiles,
    clearPending,
    commitPending,
    compareVersions,
    componentReleaseDir,
    createJob,
    emptyComponents,
    injectReleaseDirectory,
    installRecordPath,
    jobLogPath,
    localFeed,
    listReleaseVersions,
    materializeReleaseArchive,
    platformTriple,
    pruneInstalledPrefix,
    readComponents,
    readInstallRecord,
    readJob,
    readJson,
    readManifest,
    registryPath,
    releaseFeedSettings,
    releaseLock,
    releaseRestartLock,
    resolvePrefix,
    SCHEMA_VERSION,
    selectReleaseCandidate,
    stageReleasePayload,
    updateJob,
    validateRegistry,
    validateVersion,
    writeCommandWrapper,
    writeComponents,
    writeInstallRecord,
    writePending
} from './platform.mjs';

const isWindows = process.platform === 'win32';
const appRoot = dirname(dirname(realpathSync(fileURLToPath(import.meta.url))));
const serviceDir = join(appRoot, 'packages', 'agent-service');
const serviceEntry = join(serviceDir, 'dist', 'index.js');
const servicePackagePath = join(serviceDir, 'package.json');
const webDir = join(appRoot, 'lib', 'agents-web');
const webPackagePath = join(appRoot, 'packages', 'agents-web', 'package.json');
const componentReleaseScript = join(appRoot, 'scripts', 'component-release.mjs');
const setupScript = join(serviceDir, 'scripts', 'setup.mjs');
const ideLauncherScript = join(appRoot, 'bin', 'arkcode-ide.mjs');
const desktopScript = join(appRoot, 'scripts', 'arkcode-dev', 'arkcode.mjs');
const appPackagePath = join(appRoot, 'package.json');
const sourceMode = process.argv[2] === 'source';
const sourceCli = 'node bin/arkcode.mjs source';
const lifecycleCli = sourceMode ? sourceCli : 'arkcode';
const defaultHome = join(homedir(), '.arkcode');
const normalHome = resolve(process.env.ARKCODE_HOME || defaultHome);
const defaultSourceHome = join(homedir(), '.arkcode-source');
const home = sourceMode ? resolve(process.env.ARKCODE_SOURCE_HOME || defaultSourceHome) : normalHome;
const configPath = join(home, 'config.json');
const runDir = join(home, 'run');
const statePath = join(runDir, 'arkcode.json');
const logsDir = join(home, 'logs');
const logPath = join(logsDir, 'arkcode.log');
const defaultPort = sourceMode ? 8445 : 8444;
const startTimeoutMs = 30000;
const maxLogFileBytes = 20 * 1024 * 1024;
const logArchiveCount = 3;
const portReleaseTimeoutMs = 5000;

const workspaceCommandsHelp = `  workspaces [--json]   List workspace IDs, names and paths from the running service.
  detach <workspace-id|path>
                        Detach a workspace by ID or path (absolute or relative). This closes
                        its sessions and terminals and retains its files.`;
const workspaceHelp = `${workspaceCommandsHelp}
                        Aliases: arkcode service workspaces, arkcode service detach.`;

const helpText = `Ark Code agent service

Usage:
  arkcode <command> [options]
  arkcode-agent <command> [options]   (alias)

Commands:
  start                 Start the service in the background and wait for /api/health.
  stop                  Stop the recorded service process tree.
  restart               Stop the service, then start it again.
  service restart       Build the Web UI and the service, then restart the service.
${workspaceHelp}
  status [--json]       Print service state. --json prints the installed versions and pending
                        release. Exits nonzero when unhealthy.
  logs [--lines <n>]    Print the log tail. --follow streams appended lines.
  serve                 Run the service in the foreground with inherited stdio.
  setup [args...]       Forward to the setup script of the current service release, or of the
                        source checkout.
  build                 Build the Web UI first, then the service.
  install [--prefix <path>]
                        Install the built service, production dependencies and Web into a prefix.
  components [--prefix <path>] [--json]
                        Print component versions and the installed registry.
  release <service|web|ide> [--from <releaseDir>] [--no-publish] [--no-inject] [--feed <dir>] [--notes <text>]
                        Archive one component and merge the local release feed. When an installed
                        prefix exists, inject the artifact into <prefix>/feed unless --no-inject
                        is passed. Writes local artifacts alone; formal releases use
                        npm run release:prepare and npm run release:publish, and --no-publish
                        stays accepted.
  inject <service|web|ide> --from <feed-dir> [--version <version>] [--prefix <path>]
                        Copy one component release from a release feed directory into the
                        installed local feed at <prefix>/feed and merge its index.
  prune [--dry-run] [--prefix <path>] [--json]
                        Remove old releases, stale feed versions, old job records, stale update
                        logs and temporary entries from an installed prefix. --dry-run prints
                        planned removals without changing files.
  update service|ide [--to <version>] [--check] [--json] [--allow-prerelease]
         [--no-restart] [--wait]
                        Update the installed agent service or Ark Code IDE from the release feed.
                        --no-restart installs the release and ends the job at ready, so the
                        running process keeps serving. The agent web bundle ships inside the
                        service release.
  update service --cancel [--job <id>]
                        Cancel a staged agent service update that waits for its restart.
  rollback service|ide [--to <version>] [--no-restart] [--wait]
                        Roll the installed agent service or Ark Code IDE back to the previous
                        version. --no-restart installs the release and ends the job at ready, so
                        the running process keeps serving.
  desktop <args...>     Delegate to the desktop development launcher.
  version               Print the app, service, web and pi SDK versions.
  help                  Print this help.

Environment:
  ARKCODE_HOME          Service home directory. Default: ${join(homedir(), '.arkcode')}
  ARKCODE_INSTALL_PREFIX
                        Installed service prefix. Overrides <home>/install.json.

Files:
  config                ${configPath}
  state                 ${statePath}
  log                   ${logPath}
  install record        ${installRecordPath(home)}
  update feed           ARKCODE_RELEASE_FEED (local directory) or GitHub Releases of
                        ARKCODE_RELEASE_REPOSITORY (default yjr930/ark-code)
  release feed          release/<prerelease|stable>/<service|ide>/feed under the workspace,
                        overridden by release --feed

Startup errors:
  Missing config        Run: arkcode setup --username <name> --password <password> --workspace <path>
  Missing service build Run: arkcode build
`;

// Installed releases expose the management commands. The source checkout help also lists the
// build and release commands, which an installed release does not carry.
const installedHelpText = `Ark Code agent service

Usage:
  arkcode <command> [options]

Commands:
  start                 Start the service in the background and wait for /api/health.
  stop                  Stop the recorded service process tree.
  restart               Stop the service, then start it again.
${workspaceHelp}
  status [--json]       Print service state. --json prints the installed versions and pending
                        release. Exits nonzero when unhealthy.
  logs [--lines <n>]    Print the log tail. --follow streams appended lines.
  serve                 Run the service in the foreground with inherited stdio.
  setup [args...]       Forward to the setup script of the installed service release.
  components [--json]   Print the installed component versions and registry.
  release <service|web|ide> [--from <releaseDir>] [--no-publish] [--no-inject] [--feed <dir>] [--notes <text>]
                        Archive one component and merge the local release feed. When an installed
                        prefix exists, inject the artifact into <prefix>/feed unless --no-inject
                        is passed.
  inject <service|web|ide> --from <feed-dir> [--version <version>] [--prefix <path>]
                        Copy one component release from a release feed directory into the
                        installed local feed at <prefix>/feed and merge its index.
  prune [--dry-run] [--prefix <path>] [--json]
                        Remove old releases, stale feed versions, old job records, stale update
                        logs and temporary entries from an installed prefix. --dry-run prints
                        planned removals without changing files.
  update service|ide [--to <version>] [--check] [--json] [--allow-prerelease]
         [--no-restart] [--wait]
                        Update the installed agent service or Ark Code IDE from the release feed.
                        The agent service installs while it runs and waits for its restart, and
                        the agent web bundle ships inside the same release. --no-restart installs
                        the release and ends the job at ready, so the running process keeps
                        serving.
  update service --cancel [--job <id>]
                        Cancel a staged agent service update that waits for its restart.
  rollback service|ide [--to <version>] [--no-restart] [--wait]
                        Roll the installed agent service or Ark Code IDE back to the previous
                        version. --no-restart installs the release and ends the job at ready, so
                        the running process keeps serving.
  version               Print the app, service, web and pi SDK versions.
  help                  Print this help.

Environment:
  ARKCODE_HOME          Service home directory. Default: ${join(homedir(), '.arkcode')}
  ARKCODE_INSTALL_PREFIX
                        Fallback when the CLI has no registry beside its bin directory.
  ARKCODE_RELEASE_FEED  Local directory or HTTP feed used by update and rollback.
  ARKCODE_RELEASE_REPOSITORY
                        GitHub repository for releases. Default: yjr930/ark-code

Files:
  config                ${configPath}
  state                 ${statePath}
  log                   ${logPath}
  component registry    <prefix>/components.json
  local feed            <prefix>/feed
  install record        ${installRecordPath(home)}

Startup errors:
  Missing config        Run: arkcode setup --username <name> --password <password> --workspace <path>
`;

function helpTextFor(context) {
    if (sourceMode) {
        return `Ark Code agent service (isolated source checkout)

Usage:
  ${sourceCli} <command> [options]

Commands:
  setup --username <name> --password <password> --workspace <path> [--port <port>]
                        Configure this source home. Default port: ${defaultPort}.
  build                 Build the Web UI and agent service from this checkout.
  start                 Start the built service in the background.
  stop                  Stop the verified background service for this checkout.
  restart               Stop and start the built service. Run build first after changes.
  serve                 Run in the foreground. Use Ctrl+C to stop.
${workspaceCommandsHelp}
  status [--json]       Check service health and home.
  version               Show checkout versions.
  logs [--lines <n>] [--follow]
                        Read the source service log.
  help                  Print this help.

ARKCODE_SOURCE_HOME     ${home} (default: ${defaultSourceHome})
Web UI                  ${webDir}
`;
    }
    const text = context?.installed ? installedHelpText : helpText;
    return isSourceCheckout() ? `${text}\nIsolated source checkout: ${sourceCli} help\n` : text;
}

// Resolve existing ancestors too: a new home can be reached through a directory link.
function canonicalHome(directory) {
    if (existsSync(directory)) return realpathSync(directory);
    const parent = dirname(directory);
    return parent === directory ? directory : join(canonicalHome(parent), basename(directory));
}

function prepareSourceMode(command) {
    if (!isSourceCheckout()) {
        fail('source requires an Ark Code source checkout.');
    }
    if (![undefined, 'help', '-h', '--help', 'setup', 'build', 'start', 'stop', 'restart', 'serve', 'workspaces', 'detach', 'status', 'version', 'logs'].includes(command)) {
        fail(`Unknown source command: ${command}. Run: ${sourceCli} help`);
    }
    const sourceHome = canonicalHome(home);
    if ([defaultHome, normalHome].some((other) => relative(canonicalHome(other), sourceHome) === '')) {
        fail(`ARKCODE_SOURCE_HOME must differ from ARKCODE_HOME and ${defaultHome}: ${home}`);
    }
    if (lstatSync(installRecordPath(home), { throwIfNoEntry: false })) {
        fail(`Source home contains an install record at ${installRecordPath(home)}. Choose another ARKCODE_SOURCE_HOME.`);
    }

    // Apply the same isolation to setup, build and both service launch paths.
    delete process.env.ARKCODE_INSTALL_PREFIX;
    delete process.env.ARKCODE_AGENT_DIR;
    delete process.env.PI_CODING_AGENT_DIR;
    delete process.env.ARKCODE_MIGRATE_AGENT_DIR;
    process.env.ARKCODE_WEB_DIR = webDir;
    process.env.ARKCODE_SOURCE_HOME = home;
    process.env.ARKCODE_HOME = home;
    process.env.ARKCODE_SOURCE_MODE = '1';
}

function fail(message, exitCode = 1) {
    process.stderr.write(`arkcode: ${message}\n`);
    process.exit(exitCode);
}

function isAlive(pid) {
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

function readState() {
    if (!existsSync(statePath)) {
        return null;
    }
    try {
        const state = JSON.parse(readFileSync(statePath, 'utf8'));
        return state && typeof state === 'object' ? state : null;
    } catch {
        return null;
    }
}

function writeState(state) {
    mkdirSync(runDir, { recursive: true });
    const temporaryPath = `${statePath}.${process.pid}.tmp`;
    writeFileSync(temporaryPath, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporaryPath, statePath);
}

function removeStateFile() {
    try {
        unlinkSync(statePath);
    } catch (error) {
        if (error.code !== 'ENOENT') {
            throw error;
        }
    }
}

function readConfig() {
    const fallback = { exists: false, host: '127.0.0.1', port: defaultPort };
    if (!existsSync(configPath)) {
        return fallback;
    }
    try {
        const parsed = JSON.parse(readFileSync(configPath, 'utf8'));
        // The service itself defaults to the installed port when listen.port is absent.
        if (sourceMode && !Number.isInteger(parsed.listen?.port)) {
            throw new Error('source mode requires an explicit numeric listen.port');
        }
        const port = Number(parsed.listen?.port ?? defaultPort);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
            throw new Error(`listen.port must be a whole number from 1 to 65535, and got ${parsed.listen?.port}`);
        }
        return {
            exists: true,
            host: parsed.listen?.host || '127.0.0.1',
            port,
            raw: parsed,
        };
    } catch (error) {
        return { ...fallback, exists: true, error: error.message };
    }
}

function requireConfig() {
    const config = readConfig();
    const setupHint = `Run: ${lifecycleCli} setup --username <name> --password <password> --workspace <path>`;
    if (!config.exists) {
        fail(`No configuration at ${configPath}. ${setupHint}`);
    }
    if (config.error) {
        fail(`Cannot read configuration at ${configPath}: ${config.error}. ${setupHint}`);
    }
    return config;
}

function requireServiceBuild(entry = serviceEntry) {
    if (!existsSync(entry)) {
        fail(`Service build not found at ${entry}. Run: ${lifecycleCli} build`);
    }
    if (sourceMode && !statSync(join(webDir, 'index.html'), { throwIfNoEntry: false })?.isFile()) {
        fail(`Web build not found at ${join(webDir, 'index.html')}. Run: ${sourceCli} build`);
    }
}

/** Reads the service configuration for an updater and throws instead of exiting. */
function serviceConfigForUpdate() {
    const config = readConfig();
    if (!config.exists) {
        throw new Error(`No configuration at ${configPath}. Run: arkcode setup --username <name> --password <password> --workspace <path>`);
    }
    if (config.error) {
        throw new Error(`Cannot read configuration at ${configPath}: ${config.error}.`);
    }
    return config;
}

// A copied CLI belongs to its adjacent registry, even inside another service's environment.
async function resolveCliPrefix() {
    if (!isSourceCheckout() && existsSync(registryPath(appRoot))) {
        return appRoot;
    }
    return resolvePrefix({ env: process.env, home });
}

let contextPromise;

/**
 * Resolves the install prefix and reads the registry once.
 * Installed mode starts when <prefix>/components.json exists; otherwise the CLI keeps the source
 * checkout paths and environment.
 */
async function loadContext() {
    if (sourceMode) {
        return { prefix: null, installRecord: null, installed: false, registry: null };
    }
    if (!contextPromise) {
        contextPromise = (async () => {
            let prefix;
            try {
                prefix = await resolveCliPrefix();
            } catch (error) {
                fail(`Cannot resolve the install prefix: ${error.message}`);
            }
            let installRecord;
            try {
                installRecord = await readInstallRecord(home);
            } catch (error) {
                fail(`Cannot read the install record at ${installRecordPath(home)}: ${error.message}`);
            }
            const installed = Boolean(prefix && existsSync(registryPath(prefix)));
            const registry = installed ? await readComponents(prefix) : null;
            return { prefix, installRecord, installed, registry };
        })();
    }
    return contextPromise;
}

function installedCurrentRelease(context, component) {
    const entry = context.registry?.components?.[component];
    if (!entry || !entry.current) {
        fail(`No current installed ${component} release in ${registryPath(context.prefix)}. The registry has no current pointer for this component.`);
    }
    const directory = resolve(entry.current);
    if (!existsSync(directory)) {
        fail(`The installed ${component} release does not exist: ${directory}`);
    }
    return directory;
}

function assertStandaloneService(prefix, directory) {
    const modules = join(directory, 'node_modules');
    if (lstatSync(modules, { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw new Error(`The installed service uses a linked dependency directory at ${modules}. Run from the source checkout: node scripts/repair-service-dependencies.mjs --prefix "${prefix}"`);
    }
}

/** Resolves the service entry, working directory and environment for source or installed mode. */
function serviceRuntime(context) {
    if (!context.installed) {
        return {
            installed: false,
            entry: serviceEntry,
            workingDirectory: serviceDir,
            prefix: null,
            webDirectory: null
        };
    }
    const serviceRelease = installedCurrentRelease(context, 'agent-service');
    assertStandaloneService(context.prefix, serviceRelease);
    const webRelease = installedCurrentRelease(context, 'agent-web');
    if (!existsSync(join(webRelease, 'index.html'))) {
        fail(`The installed agent-web release has no index.html: ${webRelease}`);
    }
    return {
        installed: true,
        entry: join(serviceRelease, 'dist', 'index.js'),
        workingDirectory: serviceRelease,
        prefix: context.prefix,
        webDirectory: webRelease
    };
}

function serviceEnvironment(runtime) {
    const environment = { ...process.env, ARKCODE_HOME: home };
    if (runtime.installed) {
        delete environment.ARKCODE_SOURCE_MODE;
        environment.ARKCODE_INSTALL_PREFIX = runtime.prefix;
        if (runtime.webDirectory) {
            environment.ARKCODE_WEB_DIR = runtime.webDirectory;
        }
    }
    return environment;
}

function serviceUrl(port) {
    return `https://127.0.0.1:${port}`;
}

/** Probes /api/health over HTTPS. The service uses a self-signed certificate. */
function probeHealth(port, timeoutMilliseconds = 2000, host = '127.0.0.1') {
    return new Promise((resolvePromise) => {
        let settled = false;
        const finish = (value) => {
            if (!settled) {
                settled = true;
                resolvePromise(value);
            }
        };
        const request = https.request({
            host,
            port,
            path: '/api/health',
            method: 'GET',
            rejectUnauthorized: false,
            timeout: timeoutMilliseconds,
        }, (response) => {
            let body = '';
            response.setEncoding('utf8');
            response.on('data', (chunk) => {
                body += chunk;
            });
            response.on('end', () => {
                let parsed = null;
                try {
                    parsed = JSON.parse(body);
                } catch {
                    parsed = null;
                }
                finish({
                    healthy: response.statusCode === 200 && parsed?.status === 'ok',
                    statusCode: response.statusCode ?? 0,
                    body: parsed,
                    text: body,
                });
            });
            response.on('error', () => finish({ healthy: false, statusCode: 0, body: null, text: '' }));
        });
        request.on('timeout', () => {
            request.destroy();
            finish({ healthy: false, statusCode: 0, body: null, text: '' });
        });
        request.on('error', () => finish({ healthy: false, statusCode: 0, body: null, text: '' }));
        request.end();
    });
}

async function checkHealth(port, timeoutMilliseconds = 2000) {
    const health = await probeHealth(port, timeoutMilliseconds);
    return health.healthy && (!sourceMode || health.body?.home === home);
}

async function waitForHealthy(port, pid) {
    const deadline = Date.now() + startTimeoutMs;
    while (Date.now() < deadline) {
        if (await checkHealth(port)) {
            return true;
        }
        if (pid !== undefined && !isAlive(pid)) {
            return false;
        }
        await delay(500);
    }
    return false;
}

async function waitForExit(pid, timeoutMilliseconds) {
    const deadline = Date.now() + timeoutMilliseconds;
    while (Date.now() < deadline) {
        if (!isAlive(pid)) {
            return true;
        }
        await delay(200);
    }
    return !isAlive(pid);
}

/** Describes a pid list for lifecycle messages. */
function describePids(pids) {
    return pids.length === 1 ? `pid ${pids[0]}` : `pids ${pids.join(', ')}`;
}

/**
 * Returns the deduplicated pids that listen on one TCP port. Windows reads netstat rows whose local
 * address ends with :<port> and whose state is LISTENING; other platforms read lsof and report no
 * listener when lsof is unavailable.
 */
function findPortListeners(port) {
    const numericPort = Number(port);
    if (!Number.isInteger(numericPort) || numericPort < 1 || numericPort > 65535) {
        return [];
    }
    const addressSuffix = `:${numericPort}`;
    const found = new Set();
    if (isWindows) {
        const result = spawnSync('netstat', ['-ano', '-p', 'TCP'], {
            encoding: 'utf8',
            timeout: 15000,
            windowsHide: true,
            maxBuffer: 16 * 1024 * 1024,
        });
        if (result.error || typeof result.stdout !== 'string') {
            return [];
        }
        for (const line of result.stdout.split(/\r?\n/)) {
            const columns = line.trim().split(/\s+/);
            if (columns.length < 5 || columns[3].toUpperCase() !== 'LISTENING') {
                continue;
            }
            if (!columns[1].endsWith(addressSuffix)) {
                continue;
            }
            const pid = Number(columns[4]);
            if (Number.isInteger(pid) && pid > 0) {
                found.add(pid);
            }
        }
        return [...found];
    }
    const result = spawnSync('lsof', ['-nP', `-iTCP:${numericPort}`, '-sTCP:LISTEN', '-t'], {
        encoding: 'utf8',
        timeout: 15000,
        windowsHide: true,
    });
    if (result.error || typeof result.stdout !== 'string') {
        return [];
    }
    for (const token of result.stdout.split(/\s+/)) {
        const pid = Number(token);
        if (Number.isInteger(pid) && pid > 0) {
            found.add(pid);
        }
    }
    return [...found];
}

/** Stops one process tree with the command path that the stop command uses. */
async function killServiceProcessTree(pid) {
    if (isWindows) {
        const result = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
            encoding: 'utf8',
            timeout: 15000,
            windowsHide: true,
        });
        await waitForExit(pid, 5000);
        return result.error ?? null;
    }
    signalProcessGroup(pid, 'SIGTERM');
    if (!(await waitForExit(pid, 5000))) {
        signalProcessGroup(pid, 'SIGKILL');
        await waitForExit(pid, 2000);
    }
    return null;
}

/** Polls the port listeners until the port is free and returns the surviving pids. */
async function waitForPortRelease(port, timeoutMilliseconds = portReleaseTimeoutMs) {
    const deadline = Date.now() + timeoutMilliseconds;
    while (Date.now() < deadline) {
        if (findPortListeners(port).length === 0) {
            return [];
        }
        await delay(200);
    }
    return findPortListeners(port);
}

/**
 * Clears listeners that hold a port while /api/health does not answer, so a start cannot create a
 * second service process on the same port. Returns the pids that still hold the port.
 */
async function clearStalePortListeners(port, url) {
    const listeners = findPortListeners(port);
    if (listeners.length === 0) {
        return { killed: [], remaining: [] };
    }
    process.stdout.write(`Warning: port ${port} is held by ${describePids(listeners)} while ${url}/api/health does not answer.\n`);
    const killed = [];
    for (const listenerPid of listeners) {
        if (!isAlive(listenerPid)) {
            continue;
        }
        await killServiceProcessTree(listenerPid);
        killed.push(listenerPid);
        process.stdout.write(`Stopped stale service process ${listenerPid} holding port ${port}.\n`);
    }
    return { killed, remaining: await waitForPortRelease(port) };
}

/** Waits for /api/health to report the expected version and serviceApi. */
async function waitForExpectedHealth(port, expected, timeoutMilliseconds = 30000) {
    const deadline = Date.now() + timeoutMilliseconds;
    let last = null;
    while (Date.now() < deadline) {
        last = await probeHealth(port, 2000);
        if (last.healthy && last.body?.version === expected.version && last.body?.serviceApi === expected.serviceApi) {
            return { ok: true, observed: last };
        }
        await delay(1000);
    }
    return { ok: false, observed: last };
}

function healthPort(config) {
    return Number(config.port);
}

/** The service regenerates the token under the install prefix or service home on each start. */
function readControlToken(prefix) {
    const path = join(prefix, 'run', 'control.token');
    if (!existsSync(path)) {
        return null;
    }
    const token = readFileSync(path, 'utf8').trim();
    return token || null;
}

/** <prefix>/run/restart.json, the takeover handshake of the running restart helper. */
function restartTakeoverPath(prefix) {
    return join(prefix, 'run', 'restart.json');
}

/** Sends an authenticated loopback request. Only POST carries a JSON body. */
function requestControl(config, path, token, { method, body, ca, rejectUnauthorized = true, timeout = 15000 }) {
    return new Promise((resolvePromise) => {
        const onError = (error) => resolvePromise({ statusCode: 0, body: null, text: '', error: error.message });
        try {
            const payload = method === 'POST' ? JSON.stringify(body ?? {}) : undefined;
            const headers = { Authorization: `Bearer ${token}` };
            if (payload !== undefined) {
                headers['Content-Type'] = 'application/json';
                headers['Content-Length'] = Buffer.byteLength(payload);
            }
            const request = https.request({
                host: '127.0.0.1',
                port: healthPort(config),
                path,
                method,
                ca,
                rejectUnauthorized,
                timeout,
                headers,
            }, (response) => {
                response.on('error', onError);
                let text = '';
                response.setEncoding('utf8');
                response.on('data', (chunk) => {
                    text += chunk;
                });
                response.on('end', () => {
                    let parsed = null;
                    try {
                        parsed = JSON.parse(text);
                    } catch {
                        parsed = null;
                    }
                    resolvePromise({ statusCode: response.statusCode ?? 0, body: parsed, text });
                });
            });
            request.on('timeout', () => {
                request.destroy(new Error(`The ${method} ${path} request timed out.`));
            });
            request.on('error', onError);
            request.end(payload);
        } catch (error) {
            onError(error);
        }
    });
}

/** Reads <prefix>/run/clients.json and keeps clients seen within the last 60 seconds. */
function readOnlineClients(prefix) {
    const path = join(prefix, 'run', 'clients.json');
    if (!existsSync(path)) {
        return [];
    }
    let parsed;
    try {
        parsed = JSON.parse(readFileSync(path, 'utf8'));
    } catch {
        return [];
    }
    if (!Array.isArray(parsed?.clients)) {
        return [];
    }
    const cutoff = Date.now() - 60000;
    const clients = [];
    for (const entry of parsed.clients) {
        if (!entry || typeof entry.id !== 'string' || typeof entry.version !== 'string' || typeof entry.lastSeen !== 'string') {
            continue;
        }
        const lastSeen = Date.parse(entry.lastSeen);
        if (Number.isNaN(lastSeen) || lastSeen < cutoff) {
            continue;
        }
        const requires = Array.isArray(entry.requiresServiceApi) && entry.requiresServiceApi.length > 0
            ? entry.requiresServiceApi.filter(value => Number.isInteger(value) && value >= 1)
            : [1];
        clients.push({ id: entry.id, version: entry.version, lastSeen: entry.lastSeen, requiresServiceApi: requires });
    }
    clients.sort((left, right) => right.lastSeen.localeCompare(left.lastSeen));
    return clients;
}

function formatServiceApiList(values) {
    return `[${values.join(', ')}]`;
}

/** Reads the installed agent-web manifest. Returns null when the registry has no web release. */
async function installedWebRelease(context) {
    const entry = context.registry?.components?.['agent-web'];
    if (!entry || !entry.current) {
        return null;
    }
    try {
        const manifest = await readManifest(entry.current);
        return { version: entry.version ?? manifest.version, directory: entry.current, manifest };
    } catch {
        return null;
    }
}

/** Picks the release feed: explicit environment setting, installed local feed, then GitHub. */
function resolveComponentFeed(prefix) {
    const configured = typeof process.env.ARKCODE_RELEASE_FEED === 'string' ? process.env.ARKCODE_RELEASE_FEED.trim() : '';
    if (configured) {
        return releaseFeedSettings(process.env);
    }
    const local = localFeed(prefix, process.env);
    if (local) {
        return local;
    }
    return releaseFeedSettings(process.env);
}

/** Reads the installed agent-service manifest. Returns null when the registry has no service release. */
async function installedAgentServiceRelease(context) {
    const entry = context.registry?.components?.['agent-service'];
    if (!entry || !entry.current) {
        return null;
    }
    try {
        const manifest = await readManifest(entry.current);
        return { version: entry.version ?? manifest.version, directory: entry.current, manifest, serviceApi: manifest.provides.serviceApi };
    } catch {
        return null;
    }
}

/** Returns the compatibility rejection for an Ark Code IDE candidate, or null. */
async function ideCompatibilityRejection(context, manifest) {
    const service = await installedAgentServiceRelease(context);
    if (!service) {
        return null;
    }
    const requires = manifest.requires?.serviceApi ?? [];
    if (!requires.includes(service.serviceApi)) {
        return `Ark Code IDE ${manifest.version} requires serviceApi ${formatServiceApiList(requires)}, but the installed agent service provides serviceApi ${service.serviceApi}. Update the agent service first.`;
    }
    return null;
}

/** Returns the compatibility rejection for an agent-service candidate, or null. */
async function serviceCompatibilityRejection(context, manifest) {
    const serviceApi = manifest.provides.serviceApi;
    const web = await installedWebRelease(context);
    if (web) {
        const requires = web.manifest.requires?.serviceApi ?? [];
        if (!requires.includes(serviceApi)) {
            return `Agent service ${manifest.version} provides serviceApi ${serviceApi}, but installed agent web ${web.version} requires serviceApi ${formatServiceApiList(requires)}. Update agent web first.`;
        }
    }
    const clients = readOnlineClients(context.prefix);
    const blocked = clients.filter(client => !client.requiresServiceApi.includes(serviceApi));
    if (blocked.length > 0) {
        const described = blocked.map(client => `${client.version} (last seen ${client.lastSeen})`).join(', ');
        const requires = blocked.map(client => formatServiceApiList(client.requiresServiceApi)).join(', ');
        return `Agent service ${manifest.version} provides serviceApi ${serviceApi}, but connected Ark Code IDE ${described} requires serviceApi ${requires}. Update the IDE first, or close those IDE windows.`;
    }
    return null;
}

/** Returns the compatibility rejection for an agent-web candidate, or null. */
function webCompatibilityRejection(serviceApi, manifest) {
    const requires = manifest.requires?.serviceApi ?? [];
    if (!requires.includes(serviceApi)) {
        return `Agent web ${manifest.version} requires serviceApi ${formatServiceApiList(requires)}, but the running agent service provides serviceApi ${serviceApi}. Update the agent service first.`;
    }
    return null;
}

/** Reads the last lines of a file without loading a large file into memory. */
function readLogTailFrom(path, lineCount = 40) {
    if (lineCount <= 0 || !existsSync(path)) {
        return { text: '', position: existsSync(path) ? statSync(path).size : 0 };
    }
    const stats = statSync(path);
    if (stats.size === 0) {
        return { text: '', position: 0 };
    }
    const maximumBytes = 256 * 1024;
    const start = Math.max(0, stats.size - maximumBytes);
    const buffer = Buffer.alloc(stats.size - start);
    const file = openSync(path, 'r');
    try {
        readSync(file, buffer, 0, buffer.length, start);
    } finally {
        closeSync(file);
    }
    let text = buffer.toString('utf8');
    if (start > 0) {
        const firstLineBreak = text.indexOf('\n');
        text = firstLineBreak >= 0 ? text.slice(firstLineBreak + 1) : '';
    }
    const lines = text.split(/\r?\n/);
    if (lines.length > 0 && lines.at(-1) === '') {
        lines.pop();
    }
    return { text: lines.slice(-lineCount).join('\n'), position: stats.size };
}

/** Reads the last lines of the service log without loading a large file into memory. */
function readLogTail(lineCount = 40) {
    return readLogTailFrom(logPath, lineCount);
}

function logTailMessage(lineCount = 30) {
    const { text } = readLogTail(lineCount);
    return text ? `Last log lines:\n${text}\n` : '';
}

/**
 * Rotates a log file before an append. A file larger than maxLogFileBytes moves to <path>.1, the
 * earlier archives shift by one, and at most logArchiveCount archives stay on disk.
 */
function prepareLogFile(path) {
    try {
        if (!existsSync(path) || statSync(path).size <= maxLogFileBytes) {
            return;
        }
        for (let index = logArchiveCount; index >= 1; index -= 1) {
            const source = index === 1 ? path : `${path}.${index - 1}`;
            const target = `${path}.${index}`;
            if (!existsSync(source)) {
                continue;
            }
            if (existsSync(target)) {
                unlinkSync(target);
            }
            renameSync(source, target);
        }
    } catch (error) {
        process.stderr.write(`arkcode: cannot rotate the log ${path}: ${error.message}\n`);
    }
}

function reportStarted({ pid, url, alreadyRunning = false }) {
    const lines = [
        alreadyRunning ? 'arkcode is already running and healthy.' : 'arkcode started.',
        `pid    ${pid ?? 'unknown'}`,
        `url    ${url}`,
        `home   ${home}`,
        `log    ${logPath}`,
    ];
    process.stdout.write(`${lines.join('\n')}\n`);
}

/**
 * Resolves a pending agent-service transaction that an interrupted restart left behind, so `start`
 * finishes the switch instead of launching the release that the registry still names.
 * Returns true when this function started the service itself.
 */
async function resolvePendingService(context, config) {
    const prefix = context.prefix;
    const registry = await readComponents(prefix);
    const pending = registry.pending;
    if (!pending || pending.component !== 'agent-service') {
        return false;
    }
    context.registry = registry;
    const url = serviceUrl(config.port);
    const health = await probeHealth(config.port, 2000);
    if (health.healthy && pending.targetVersion && health.body?.version === pending.targetVersion) {
        await commitPending(prefix, { jobId: pending.jobId });
        context.registry = await readComponents(prefix);
        process.stdout.write(`Committed the pending agent service ${pending.targetVersion} of job ${pending.jobId}; the running service already reports it.\n`);
        return false;
    }
    process.stdout.write(`Resolving the pending agent service ${pending.targetVersion} of job ${pending.jobId} before the start.\n`);
    const log = async (message) => {
        process.stdout.write(`${message}\n`);
        await appendLog(prefix, pending.jobId, message).catch(() => {});
    };
    let result;
    try {
        result = await switchPendingService(context, { jobId: pending.jobId, pending, log });
    } catch (error) {
        process.stderr.write(`arkcode: the pending agent service ${pending.targetVersion} could not be resolved: ${error.message}. The pending transaction is kept.\n`);
        return false;
    }
    if (result.status !== 'succeeded' && result.status !== 'rolled-back') {
        return false;
    }
    reportStarted({ pid: Number(readState()?.pid) || null, url });
    return true;
}

async function startService(context) {
    const config = requireConfig();
    if (!sourceMode && await resolvePendingService(context, config)) {
        return;
    }
    const runtime = serviceRuntime(context);
    requireServiceBuild(runtime.entry);
    const url = serviceUrl(config.port);

    const state = readState();
    const recordedPid = Number(state?.pid);
    const recordedAlive = isAlive(recordedPid);
    const healthy = await checkHealth(config.port);

    if (recordedAlive) {
        if (sourceMode && !matchesSourceState(state, config.port)) {
            fail(`Live process in ${statePath} does not match this checkout and port.`);
        }
        if (!healthy) {
            fail(`Recorded process ${recordedPid} is alive but ${url}/api/health is not healthy.\n${logTailMessage(30)}Run: ${lifecycleCli} logs --lines 50`);
        }
        reportStarted({ pid: recordedPid, url, alreadyRunning: true });
        return;
    }
    if (healthy) {
        process.stdout.write(`arkcode is already healthy at ${url}.\n`);
        process.stdout.write(`pid    unknown (no live state file)\nurl    ${url}\nhome   ${home}\nlog    ${logPath}\n`);
        return;
    }
    if (sourceMode) {
        await requireFreeSourcePort(config.port);
    } else {
        if (state) {
            removeStateFile();
        }
        const stale = await clearStalePortListeners(config.port, url);
        if (stale.remaining.length > 0) {
            fail(`Port ${config.port} is still held by ${describePids(stale.remaining)}; the service was not started. See ${logPath}`);
        }
    }

    mkdirSync(logsDir, { recursive: true });
    prepareLogFile(logPath);
    const logHandle = openSync(logPath, 'a');
    let child;
    try {
        child = spawn(process.execPath, [runtime.entry], {
            cwd: runtime.workingDirectory,
            detached: true,
            windowsHide: true,
            stdio: ['ignore', logHandle, logHandle],
            env: serviceEnvironment(runtime),
        });
    } finally {
        closeSync(logHandle);
    }
    child.unref();
    const pid = child.pid;
    if (!Number.isInteger(pid) || pid <= 0) {
        fail(`Failed to start the service process. See ${logPath}`);
    }
    writeState({
        pid,
        home,
        host: config.host,
        port: config.port,
        url,
        log: logPath,
        config: configPath,
        command: `${process.execPath} ${runtime.entry}`,
        startedAt: new Date().toISOString(),
    });

    const startedHealthy = await waitForHealthy(config.port, pid);
    const stillAlive = isAlive(pid);
    if (startedHealthy && stillAlive) {
        reportStarted({ pid, url });
        return;
    }
    const reason = stillAlive
        ? `the health check did not pass within ${Math.round(startTimeoutMs / 1000)}s`
        : `the process exited before becoming healthy`;
    fail(`The service did not become healthy: ${reason}.\n${logTailMessage(30)}${stillAlive ? `The process ${pid} is still running. Run: ${lifecycleCli} logs --follow\n` : ''}`);
}

function signalProcessGroup(pid, signal) {
    for (const target of [-pid, pid]) {
        try {
            process.kill(target, signal);
        } catch {
            // The process or its group is already gone.
        }
    }
}

function matchesSourceState(state, port) {
    return Number.isSafeInteger(state?.pid) && state.pid > 1
        && state.home === home && state.port === port
        && state.command === `${process.execPath} ${serviceEntry}`;
}

async function requireFreeSourcePort(port) {
    const listeners = findPortListeners(port);
    if (listeners.length) {
        fail(`Source port ${port} is held by ${describePids(listeners)}. Choose a free port.`);
    }
    // lsof can be unavailable or unable to see another user's sockets. Check TCP as well.
    const refused = await new Promise((resolvePromise) => {
        const socket = createConnection({ host: '127.0.0.1', port });
        const finish = (value) => {
            socket.destroy();
            resolvePromise(value);
        };
        socket.once('connect', () => finish(false));
        socket.once('error', (error) => finish(error.code === 'ECONNREFUSED'));
        socket.setTimeout(portReleaseTimeoutMs, () => finish(false));
    });
    if (!refused) {
        fail(`Cannot confirm that source port ${port} is free. Choose a free port.`);
    }
}

async function stopSourceService() {
    const { port } = requireConfig();
    const state = readState();
    if (state && !matchesSourceState(state, port)) {
        fail(`Refusing to stop: ${statePath} does not match this checkout, home and port.`);
    }
    if (!state || !isAlive(state.pid)) {
        await requireFreeSourcePort(port);
        if (state) removeStateFile();
        process.stdout.write('arkcode source is already stopped.\n');
        return;
    }
    if (!await checkHealth(port)) {
        fail(`Refusing to stop: ${serviceUrl(port)}/api/health did not confirm source home ${home}.`);
    }
    const listeners = findPortListeners(port);
    if (listeners.length !== 1 || listeners[0] !== state.pid) {
        fail(`Refusing to stop: cannot verify pid ${state.pid} as the sole listener on source port ${port}.`);
    }
    const error = await killServiceProcessTree(state.pid);
    if (error || isAlive(state.pid)) {
        fail(`Could not stop source process ${state.pid}: ${error?.message ?? 'still running'}.`);
    }
    removeStateFile();
    process.stdout.write(`arkcode source stopped (pid ${state.pid}).\n`);
}

async function stopService() {
    if (sourceMode) {
        return stopSourceService();
    }
    const config = readConfig();
    const port = config.port;
    const state = readState();
    if (!state) {
        const listeners = findPortListeners(port);
        if (listeners.length === 0) {
            if (await checkHealth(port)) {
                process.stdout.write(`arkcode is healthy at ${serviceUrl(port)} but has no state file at ${statePath}.\n`);
            } else {
                process.stdout.write('arkcode is already stopped.\n');
            }
            return;
        }
        process.stdout.write(`No state file at ${statePath}; port ${port} is held by ${describePids(listeners)}.\n`);
        const handled = new Set();
        for (const listenerPid of listeners) {
            if (handled.has(listenerPid) || !isAlive(listenerPid)) {
                continue;
            }
            handled.add(listenerPid);
            await killServiceProcessTree(listenerPid);
            process.stdout.write(`Stopped stale service process ${listenerPid} holding port ${port}.\n`);
        }
        const remaining = await waitForPortRelease(port);
        if (remaining.length > 0) {
            fail(`Port ${port} is still held by ${describePids(remaining)}. ${logTailMessage(20)}`);
        }
        process.stdout.write(`arkcode stopped. Port ${port} is free.\n`);
        return;
    }

    const pid = Number(state.pid);
    if (!Number.isInteger(pid) || pid <= 1) {
        fail(`State file ${statePath} has an invalid pid: ${state.pid}`);
    }
    const recordedAlive = isAlive(pid);
    if (recordedAlive) {
        process.stdout.write(`Stopping arkcode (pid ${pid})...\n`);
        const killError = await killServiceProcessTree(pid);
        if (killError) {
            fail(`taskkill failed: ${killError.message}`);
        }
        if (isAlive(pid)) {
            fail(`Process ${pid} is still running. State file ${statePath} was kept. ${logTailMessage(20)}`);
        }
    }

    const handled = new Set(recordedAlive ? [pid] : []);
    for (const listenerPid of findPortListeners(port)) {
        if (handled.has(listenerPid) || !isAlive(listenerPid)) {
            continue;
        }
        handled.add(listenerPid);
        await killServiceProcessTree(listenerPid);
        process.stdout.write(`Stopped stale service process ${listenerPid} holding port ${port}.\n`);
    }

    const remaining = await waitForPortRelease(port);
    if (remaining.length > 0) {
        fail(`Port ${port} is still held by ${describePids(remaining)}. State file ${statePath} was kept. ${logTailMessage(20)}`);
    }
    removeStateFile();
    if (recordedAlive) {
        process.stdout.write(`arkcode stopped (pid ${pid}).\n`);
        return;
    }
    if (handled.size === 0) {
        process.stdout.write(`arkcode is already stopped. Removed stale state file ${statePath}.\n`);
        return;
    }
    process.stdout.write(`arkcode stopped. Removed stale state file ${statePath} and released port ${port}.\n`);
}

function runNpmScript(script) {
    const environment = { ...process.env };
    const pathKey = Object.keys(environment).find((key) => key.toLowerCase() === 'path') ?? 'PATH';
    environment[pathKey] = `${dirname(process.execPath)}${delimiter}${environment[pathKey] ?? ''}`;
    const npmArguments = ['run', script];
    const result = isWindows
        ? spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', `npm.cmd run ${script}`], {
            cwd: appRoot,
            stdio: 'inherit',
            env: environment,
        })
        : spawnSync('npm', npmArguments, {
            cwd: appRoot,
            stdio: 'inherit',
            env: environment,
        });
    if (result.error) {
        fail(`npm ${npmArguments.join(' ')} failed: ${result.error.message}`);
    }
    if (result.status !== 0) {
        fail(`npm ${npmArguments.join(' ')} failed with ${result.status === null ? 'a signal' : `exit code ${result.status}`}.`);
    }
}

async function runBuild(context) {
    if (context.installed) {
        fail('arkcode build requires a source checkout. Run it from the app repository.');
    }
    process.stdout.write('Building the agent service Web UI (app/lib/agents-web)...\n');
    runNpmScript('build:agents-web');
    if (!existsSync(join(appRoot, 'lib', 'agents-web', 'index.html'))) {
        fail(`The Web build did not write app/lib/agents-web/index.html.`);
    }
    process.stdout.write('Building the agent service (app/packages/agent-service/dist)...\n');
    runNpmScript('build:agent-service');
    if (!existsSync(serviceEntry)) {
        fail(`The service build did not write ${serviceEntry}.`);
    }
    process.stdout.write(`${lifecycleCli} build finished.\n`);
}

/** Stops the recorded service, then starts it and waits for /api/health. */
async function restartService() {
    if (sourceMode) requireServiceBuild();
    await stopService();
    await startService(await loadContext());
}

/** Starts one release in the foreground with inherited stdio. */
function spawnForegroundService(runtime, config) {
    process.stderr.write(`arkcode serve: ${serviceUrl(config.port)} (foreground, not recorded in ${statePath})\n`);
    return spawn(process.execPath, [runtime.entry], {
        cwd: runtime.workingDirectory,
        stdio: 'inherit',
        env: serviceEnvironment(runtime),
    });
}

/** Waits for one foreground service process and returns its exit code. */
function awaitForegroundExit(child) {
    return new Promise((resolvePromise) => {
        child.once('error', (error) => {
            process.stderr.write(`arkcode: failed to start the service: ${error.message}\n`);
            resolvePromise(1);
        });
        child.once('exit', (exitCode, signal) => {
            resolvePromise(exitCode ?? (signal ? 1 : 0));
        });
    });
}

/** Builds the runtime of one installed release with the web root that serves it. */
function installedReleaseRuntime(context, releaseDirectory, webRoot = null) {
    assertStandaloneService(context.prefix, releaseDirectory);
    const candidate = webRoot ?? context.registry?.components?.['agent-web']?.current ?? null;
    const webDirectory = candidate && existsSync(join(candidate, 'index.html')) ? candidate : null;
    return {
        installed: true,
        entry: join(releaseDirectory, 'dist', 'index.js'),
        workingDirectory: releaseDirectory,
        prefix: context.prefix,
        webDirectory
    };
}

/**
 * Resolves a leftover pending transaction in the foreground: the staged release serves first and
 * commits when the health check passes, otherwise the rollback release serves and pending is
 * abandoned. When both releases fail, the pending transaction stays in the registry.
 */
async function serveWithPending(context, config, pending) {
    const prefix = context.prefix;
    const health = await probeHealth(config.port, 2000);
    if (health.healthy && pending.targetVersion && health.body?.version === pending.targetVersion) {
        await commitPending(prefix, { jobId: pending.jobId });
        context.registry = await readComponents(prefix);
        process.stderr.write(`arkcode serve: committed the pending agent service ${pending.targetVersion} of job ${pending.jobId}; the running service already reports it.\n`);
        const runtime = serviceRuntime(context);
        requireServiceBuild(runtime.entry);
        return await awaitForegroundExit(spawnForegroundService(runtime, config));
    }
    try {
        const targetRuntime = installedReleaseRuntime(context, pending.targetPath, pending.webPayload?.targetPath ?? null);
        if (!existsSync(targetRuntime.entry)) {
            throw new Error(`the staged build is missing at ${targetRuntime.entry}`);
        }
        const expectation = await pendingTargetExpectation(pending);
        process.stderr.write(`arkcode serve: resolving the pending agent service ${pending.targetVersion} of job ${pending.jobId}.\n`);
        const target = spawnForegroundService(targetRuntime, config);
        targetExit = awaitForegroundExit(target);
        if ((await waitForExpectedHealth(config.port, expectation, 30000)).ok) {
            await commitPending(prefix, { jobId: pending.jobId });
            context.registry = await readComponents(prefix);
            process.stderr.write(`arkcode serve: committed agent service ${pending.targetVersion} with the agent web release of the same version.\n`);
            return await targetExit;
        }
        process.stderr.write(`arkcode serve: agent service ${pending.targetVersion} did not pass the health check; stopping it and starting ${pending.rollbackVersion}.\n`);
        await stopProcess(target.pid, `agent service ${pending.targetVersion}`, 10000).catch(() => {});
        await targetExit;
    } catch (error) {
        process.stderr.write(`arkcode serve: the staged agent service ${pending.targetVersion} cannot start: ${error.message}. Starting ${pending.rollbackVersion}.\n`);
    }
    const rollbackRuntime = installedReleaseRuntime(context, pending.rollbackPath, pending.webPayload?.rollbackPath ?? null);
    requireServiceBuild(rollbackRuntime.entry);
    const rollback = spawnForegroundService(rollbackRuntime, config);
    const rollbackExit = awaitForegroundExit(rollback);
    const rollbackManifest = await readManifest(pending.rollbackPath).catch(() => null);
    const rollbackHealth = rollbackManifest
        ? await waitForExpectedHealth(config.port, { version: pending.rollbackVersion, serviceApi: rollbackManifest.provides.serviceApi }, 30000)
        : { ok: false, observed: null };
    if (rollbackHealth.ok) {
        await abandonPending(prefix, { jobId: pending.jobId, error: `Agent service ${pending.targetVersion} did not pass the health check.` }).catch((error) => {
            process.stderr.write(`arkcode: cannot record the failed version: ${error.message}\n`);
        });
        context.registry = await readComponents(prefix);
        process.stderr.write(`arkcode serve: rolled back to agent service ${pending.rollbackVersion}.\n`);
    } else {
        process.stderr.write(`arkcode serve: the pending transaction stays in ${registryPath(prefix)}.\n`);
    }
    return await rollbackExit;
}

async function runServe(context) {
    const config = requireConfig();
    const pending = context.installed ? context.registry?.pending ?? null : null;
    if (pending && pending.component === 'agent-service') {
        process.exit(await serveWithPending(context, config, pending));
        return;
    }
    const runtime = serviceRuntime(context);
    requireServiceBuild(runtime.entry);
    if (sourceMode) {
        await requireFreeSourcePort(config.port);
    }
    process.exit(await awaitForegroundExit(spawnForegroundService(runtime, config)));
}

function runSetup(context, forwardedArguments) {
    if (!context.installed) {
        if (!existsSync(setupScript)) {
            fail(`Setup script not found at ${setupScript}. Run: arkcode install`);
        }
        if (sourceMode) {
            if (forwardedArguments.some((arg) => arg.startsWith('--port='))) {
                fail(`Use ${sourceCli} setup --port <port> with a separate value.`);
            }
            const index = forwardedArguments.lastIndexOf('--port');
            const port = index === -1 ? defaultPort : Number(forwardedArguments[index + 1]);
            if (!Number.isInteger(port) || port < 1 || port > 65535) {
                fail('source setup --port needs a whole number from 1 to 65535.');
            }
            if (index === -1) forwardedArguments = ['--port', String(port), ...forwardedArguments];
        }
        return forwardSetup(setupScript, forwardedArguments);
    }
    const releaseDirectory = installedCurrentRelease(context, 'agent-service');
    const installedSetup = join(releaseDirectory, 'scripts', 'setup.mjs');
    if (!existsSync(installedSetup)) {
        fail(`Setup script not found at ${installedSetup}. Reinstall Ark Code to restore it.`);
    }
    return forwardSetup(installedSetup, forwardedArguments);
}

function forwardSetup(script, forwardedArguments) {
    const result = spawnSync(process.execPath, [script, ...forwardedArguments], {
        cwd: process.cwd(),
        stdio: 'inherit',
        env: { ...process.env, ARKCODE_HOME: home },
    });
    if (result.error) {
        fail(`Setup failed: ${result.error.message}`);
    }
    process.exit(result.status ?? 1);
}

function runDesktop(forwardedArguments) {
    if (!existsSync(desktopScript)) {
        fail(`Desktop launcher not found at ${desktopScript}.`);
    }
    const result = spawnSync(process.execPath, [desktopScript, ...forwardedArguments], {
        cwd: appRoot,
        stdio: 'inherit',
    });
    if (result.error) {
        fail(`Desktop launcher failed: ${result.error.message}`);
    }
    process.exit(result.status ?? 1);
}

function readPackageVersion(path) {
    try {
        const parsed = JSON.parse(readFileSync(path, 'utf8'));
        return typeof parsed.version === 'string' ? parsed.version : 'unknown';
    } catch {
        return 'unknown';
    }
}

function readPiSdkVersion() {
    for (const candidate of [
        join(serviceDir, 'node_modules', '@earendil-works', 'pi-coding-agent', 'package.json'),
        join(appRoot, 'node_modules', '@earendil-works', 'pi-coding-agent', 'package.json'),
    ]) {
        if (existsSync(candidate)) {
            return readPackageVersion(candidate);
        }
    }
    return 'unknown';
}

function readDependencyVersion(path, dependency) {
    try {
        const parsed = JSON.parse(readFileSync(path, 'utf8'));
        const version = parsed.dependencies?.[dependency];
        return typeof version === 'string' ? version : 'unknown';
    } catch {
        return 'unknown';
    }
}

function sourceVersions() {
    return {
        app: readPackageVersion(appPackagePath),
        service: readPackageVersion(servicePackagePath),
        web: readPackageVersion(webPackagePath),
        piSdk: readPiSdkVersion(),
    };
}

function installedComponentVersion(registry, component) {
    const version = registry?.components?.[component]?.version;
    return typeof version === 'string' ? version : 'unknown';
}

function installedAppVersion({ registry, installRecord, prefix }) {
    const version = installedComponentVersion(registry, 'ide');
    if (version !== 'unknown') {
        return version;
    }
    // Older source installs recorded the checkout as the IDE, even on service-only machines.
    const ideRoot = installRecord?.ideRoot;
    if (!ideRoot || installRecord.writtenBy === 'arkcode install' || relative(prefix, installRecord.servicePrefix) !== '') {
        return 'unknown';
    }
    for (const candidate of [join(ideRoot, 'app', 'package.json'), join(ideRoot, 'package.json')]) {
        if (existsSync(candidate)) {
            return readPackageVersion(candidate);
        }
    }
    return 'unknown';
}

function installedPiSdkVersion(context) {
    const entry = context.registry?.components?.['agent-service'];
    const releaseDirectory = entry?.current
        ? resolve(entry.current)
        : entry?.version
            ? componentReleaseDir(context.prefix, 'agent-service', entry.version)
            : null;
    if (releaseDirectory) {
        try {
            const manifest = JSON.parse(readFileSync(join(releaseDirectory, 'RELEASE.json'), 'utf8'));
            if (typeof manifest.piCoreVersion === 'string' && manifest.piCoreVersion.length > 0) {
                return manifest.piCoreVersion;
            }
        } catch {
            // Fall through to the installed package when the manifest is missing or unreadable.
        }
        const installedPath = join(releaseDirectory, 'node_modules', '@earendil-works', 'pi-coding-agent', 'package.json');
        if (existsSync(installedPath)) {
            return readPackageVersion(installedPath);
        }
    }
    return 'unknown';
}

function readVersions(context) {
    if (!context.installed) {
        return sourceVersions();
    }
    return {
        app: installedAppVersion(context),
        service: installedComponentVersion(context.registry, 'agent-service'),
        web: installedComponentVersion(context.registry, 'agent-web'),
        piSdk: installedPiSdkVersion(context),
    };
}

function printVersion(context) {
    const versions = readVersions(context);
    const rows = [
        ['app', versions.app],
        ['service', versions.service],
        ['web', versions.web],
        ['pi SDK', versions.piSdk],
    ];
    const width = Math.max(...rows.map(([label]) => label.length));
    process.stdout.write(`${rows.map(([label, version]) => `${label.padEnd(width)}  ${version}`).join('\n')}\n`);
}

function parseComponentsArguments(argumentsList) {
    let prefix = null;
    let json = false;
    for (let index = 0; index < argumentsList.length; index += 1) {
        const argument = argumentsList[index];
        if (argument === '--json') {
            json = true;
            continue;
        }
        if (argument === '--prefix' || argument.startsWith('--prefix=')) {
            const value = argument === '--prefix' ? argumentsList[index + 1] : argument.slice('--prefix='.length);
            if (argument === '--prefix') {
                index += 1;
            }
            if (value === undefined || value.length === 0 || value.startsWith('--')) {
                fail('components --prefix needs a path.');
            }
            prefix = value;
            continue;
        }
        fail(`components does not take ${argument}. Usage: arkcode components [--prefix <path>] [--json]`);
    }
    return { prefix, json };
}

async function printComponents(argumentsList) {
    const { prefix: requestedPrefix, json } = parseComponentsArguments(argumentsList);
    let context;
    if (requestedPrefix) {
        const prefix = resolve(requestedPrefix);
        const installed = existsSync(registryPath(prefix));
        let registry = null;
        if (installed) {
            registry = await readComponents(prefix);
        }
        let installRecord = null;
        try {
            installRecord = await readInstallRecord(home);
        } catch {
            installRecord = null;
        }
        context = { prefix, installed, registry, installRecord };
    } else {
        context = await loadContext();
    }
    const versions = readVersions(context);
    const registry = context.installed ? context.registry : emptyComponents(context.prefix ?? appRoot, 1);
    if (json) {
        const output = {
            schemaVersion: registry.schemaVersion,
            servicePrefix: context.prefix ?? null,
            updatedAt: registry.updatedAt,
            components: registry.components,
            pending: registry.pending,
            installed: context.installed,
            prefix: context.prefix ?? null,
            versions,
        };
        process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
        return;
    }
    const header = [
        ['installed', context.installed ? 'true' : 'false'],
        ['prefix', context.prefix ?? '(none)'],
        ['app', versions.app],
        ['service', versions.service],
        ['web', versions.web],
        ['pi SDK', versions.piSdk],
    ];
    const width = Math.max(...header.map(([label]) => label.length));
    process.stdout.write(`${header.map(([label, value]) => `${label.padEnd(width)}  ${value}`).join('\n')}\n\n`);
    const rows = [
        ['component', 'version', 'serviceApi', 'current', 'previous'],
        ...['agent-service', 'agent-web', 'ide'].map((name) => {
            const entry = registry.components[name] ?? {};
            return [
                name,
                entry.version ?? '-',
                entry.serviceApi === null || entry.serviceApi === undefined ? '-' : String(entry.serviceApi),
                entry.current ?? '-',
                entry.previous ?? '-',
            ];
        }),
    ];
    const widths = rows[0].map((_, columnIndex) => Math.max(...rows.map(row => String(row[columnIndex]).length)));
    for (const row of rows) {
        process.stdout.write(`${row.map((value, columnIndex) => String(value).padEnd(widths[columnIndex])).join('  ').trimEnd()}\n`);
    }
}

// ---------------------------------------------------------------------------------------------
// Component updates
// ---------------------------------------------------------------------------------------------

const TERMINAL_JOB_STATUSES = new Set(['succeeded', 'done', 'rolled-back', 'failed', 'cancelled']);
/** Statuses that end an updater with a useful result, where `ready` waits for the confirmed restart. */
const SUCCESS_JOB_STATUSES = new Set(['succeeded', 'done', 'rolled-back', 'ready']);
/**
 * Statuses where a waiter stops polling: the terminal ones plus `ready`, which ends an install-only
 * updater while the staged release waits for its restart. A `ready` job is a finished result, so the
 * waiter returns it untouched.
 */
const SETTLED_JOB_STATUSES = new Set([...TERMINAL_JOB_STATUSES, 'ready']);

/**
 * Records one updater phase on a job. The open step of `steps` receives its finishedAt, the new
 * step starts now, and the extra fields merge into the job record. Repeating the active phase only
 * updates its message, so a phase can report several messages without splitting the step.
 */
async function setJobPhase(prefix, jobId, phase, extra = {}) {
    let current = null;
    try {
        current = await readJob(prefix, jobId);
    } catch {
        current = null;
    }
    const now = new Date().toISOString();
    const steps = Array.isArray(current?.steps) ? current.steps.map(step => ({ ...step })) : [];
    const active = steps.length > 0 ? steps[steps.length - 1] : null;
    if (active && active.phase === phase) {
        if (typeof extra.message === 'string') {
            active.message = extra.message;
        }
    } else {
        if (active && !active.finishedAt) {
            active.finishedAt = now;
        }
        const step = { phase, startedAt: now };
        if (typeof extra.message === 'string') {
            step.message = extra.message;
        }
        steps.push(step);
    }
    await updateJob(prefix, jobId, { phase, steps, ...extra });
}

/** Writes download progress into the job record at most every 500 ms, and once at completion. */
function jobProgressReporter(prefix, jobId) {
    let lastWriteAt = 0;
    let queue = Promise.resolve();
    return (receivedBytes, totalBytes) => {
        const now = Date.now();
        const complete = totalBytes > 0 && receivedBytes >= totalBytes;
        if (!complete && now - lastWriteAt < 500) {
            return;
        }
        lastWriteAt = now;
        queue = queue.then(() => updateJob(prefix, jobId, { progress: { receivedBytes, totalBytes } })).catch(() => {});
    };
}

/** Formats an archive size in megabytes for progress messages, or returns null when it is unknown. */
function formatReleaseSize(size) {
    return typeof size === 'number' && Number.isFinite(size) && size > 0
        ? `${(size / (1024 * 1024)).toFixed(1)} MB`
        : null;
}

/**
 * Runs one long job phase while refreshing its message with the elapsed seconds every second.
 * The timer is cleared in finally, so task errors propagate unchanged to the caller.
 */
async function runWithPhaseHeartbeat(prefix, jobId, phase, baseMessage, task, intervalMs = 1000) {
    const startedAt = Date.now();
    let writing = false;
    const write = async () => {
        if (writing) {
            return;
        }
        writing = true;
        const elapsedSeconds = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
        try {
            await setJobPhase(prefix, jobId, phase, { message: `${baseMessage} (${elapsedSeconds}s)` });
        } catch {
            // A heartbeat write failure must not stop the running task.
        } finally {
            writing = false;
        }
    };
    await write();
    const timer = setInterval(() => {
        void write();
    }, intervalMs);
    try {
        return await task();
    } finally {
        clearInterval(timer);
    }
}

/**
 * Writes the terminal job record. Only a `ready` job asks for a restart. A job that ended with a
 * result closes its last step, so the maintenance view stops showing that step as running; a failed
 * job keeps the last step open, which is how the view names the failing step.
 */
async function finishJob(prefix, jobId, status, phase, extra = {}) {
    const log = jobLogPath(prefix, jobId);
    const closesSteps = status === 'succeeded' || status === 'done' || status === 'rolled-back' || status === 'cancelled' || status === 'ready';
    let steps;
    if (closesSteps) {
        const current = await readJob(prefix, jobId).catch(() => null);
        if (Array.isArray(current?.steps) && current.steps.length > 0) {
            const lastIndex = current.steps.length - 1;
            const now = new Date().toISOString();
            steps = current.steps.map((step, index) => (index === lastIndex && !step.finishedAt ? { ...step, finishedAt: now } : step));
        }
    }
    return await updateJob(prefix, jobId, {
        status,
        phase,
        finishedAt: new Date().toISOString(),
        log,
        logPath: log,
        restartRequired: status === 'ready',
        ...(steps ? { steps } : {}),
        ...extra
    });
}

function jobLogger(prefix, jobId) {
    return async (message) => {
        await appendLog(prefix, jobId, message);
    };
}

/**
 * Applies installed prefix retention after a successful update or switch. A pruning failure is
 * logged as a warning and never fails the update that triggered it.
 */
async function pruneAfterComponentChange(prefix, log) {
    try {
        const report = await pruneInstalledPrefix(prefix, { log });
        const megabytes = (report.freedBytes / (1024 * 1024)).toFixed(2);
        const message = `Installed prefix retention finished: removed ${report.removedReleases.length} release directories, ${report.removedFeedVersions.length} feed versions, ${report.removedJobs.length} job records, ${report.removedLogs.length} stale logs and ${report.removedTemp.length} temporary entries, and freed about ${megabytes} MB.`;
        if (typeof log === 'function') {
            await log(message).catch(() => {});
        }
        return report;
    } catch (error) {
        if (typeof log === 'function') {
            await log(`Warning: installed prefix retention failed: ${error.message}`).catch(() => {});
        } else {
            process.stderr.write(`arkcode: warning: installed prefix retention failed: ${error.message}\n`);
        }
        return null;
    }
}

async function failActiveJob(prefix, jobId, message, log = null) {
    let current = null;
    try {
        current = await readJob(prefix, jobId);
    } catch {
        current = null;
    }
    if (current && TERMINAL_JOB_STATUSES.has(current.status)) {
        return current;
    }
    await finishJob(prefix, jobId, 'failed', 'failed', { error: String(message) }).catch(() => {});
    if (log) {
        await log(`Update failed: ${message}`).catch(() => {});
    }
    return null;
}

function forceKillProcessTree(pid) {
    if (isWindows) {
        spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { encoding: 'utf8', windowsHide: true });
    } else {
        signalProcessGroup(pid, 'SIGKILL');
    }
}

async function stopProcess(pid, label = 'process', timeoutMilliseconds = 10000) {
    if (!isAlive(pid)) {
        return;
    }
    if (isWindows) {
        spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { encoding: 'utf8', windowsHide: true });
    } else {
        signalProcessGroup(pid, 'SIGTERM');
    }
    if (!(await waitForExit(pid, timeoutMilliseconds))) {
        forceKillProcessTree(pid);
        if (!(await waitForExit(pid, 5000))) {
            throw new Error(`The ${label} ${pid} is still running.`);
        }
    }
}

/**
 * Starts an installed agent-service release, records the state file and returns its pid.
 * `webRoot` overrides the registry web release, so a staged web payload serves with its own
 * service release. A listener that holds the port without answering /api/health is stopped first,
 * and the function throws when the port stays bound.
 */
async function startInstalledService(context, releaseDirectory, config, { webRoot = null } = {}) {
    assertStandaloneService(context.prefix, releaseDirectory);
    const entry = join(releaseDirectory, 'dist', 'index.js');
    if (!existsSync(entry)) {
        throw new Error(`The agent service build is missing at ${entry}.`);
    }
    const webDirectory = webRoot ?? context.registry?.components?.['agent-web']?.current;
    const environment = { ...process.env, ARKCODE_HOME: home, ARKCODE_INSTALL_PREFIX: context.prefix };
    delete environment.ARKCODE_SOURCE_MODE;
    if (webDirectory && existsSync(join(webDirectory, 'index.html'))) {
        environment.ARKCODE_WEB_DIR = webDirectory;
    }
    const stale = await clearStalePortListeners(config.port, serviceUrl(config.port));
    if (stale.remaining.length > 0) {
        throw new Error(`Port ${config.port} is still held by ${describePids(stale.remaining)}; agent service ${releaseDirectory} was not started. See ${logPath}`);
    }
    mkdirSync(logsDir, { recursive: true });
    prepareLogFile(logPath);
    const logHandle = openSync(logPath, 'a');
    let child;
    try {
        child = spawn(process.execPath, [entry], {
            cwd: releaseDirectory,
            detached: true,
            windowsHide: true,
            stdio: ['ignore', logHandle, logHandle],
            env: environment,
        });
    } finally {
        closeSync(logHandle);
    }
    child.on('error', () => {});
    child.unref();
    const pid = child.pid;
    if (!Number.isInteger(pid) || pid <= 0) {
        throw new Error(`Failed to start the agent service from ${releaseDirectory}. See ${logPath}`);
    }
    writeState({
        pid,
        home,
        host: config.host,
        port: config.port,
        url: serviceUrl(config.port),
        log: logPath,
        config: configPath,
        command: `${process.execPath} ${entry}`,
        startedAt: new Date().toISOString(),
    });
    return { pid, config, url: serviceUrl(config.port) };
}

async function stopOldService(context, config, log) {
    const state = readState();
    const recordedPid = Number(state?.pid);
    const recordedAlive = isAlive(recordedPid);
    const healthy = await checkHealth(config.port);
    if (!recordedAlive && !healthy) {
        await log('The agent service was not running; the target release starts directly.');
        return { wasRunning: false, stopped: true };
    }
    const token = readControlToken(context.prefix);
    if (token) {
        const response = await requestControl(config, '/api/components/agent-service/shutdown', token, {
            method: 'POST', body: {}, rejectUnauthorized: false,
        });
        if (response.error) {
            await log(`The graceful shutdown request failed: ${response.error}`);
        } else {
            await log(`Requested a graceful service shutdown (HTTP ${response.statusCode}).`);
        }
    } else {
        await log(`No management token exists at ${join(context.prefix, 'run', 'control.token')}; waiting for the service process to exit.`);
    }
    if (recordedAlive) {
        if (!(await waitForExit(recordedPid, 30000))) {
            await log(`The service process ${recordedPid} did not exit within 30 seconds; ending its process tree.`);
            forceKillProcessTree(recordedPid);
            if (!(await waitForExit(recordedPid, 10000))) {
                throw new Error(`The previous agent service process ${recordedPid} is still running.`);
            }
        }
        await log(`The previous agent service process ${recordedPid} stopped.`);
        return { wasRunning: true, stopped: true };
    }
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline && await checkHealth(config.port)) {
        await delay(500);
    }
    if (await checkHealth(config.port)) {
        throw new Error(`The agent service is healthy at ${serviceUrl(config.port)} but no service pid is recorded.`);
    }
    await log('The previous agent service stopped.');
    return { wasRunning: true, stopped: true };
}

/** Health expectation of the staged release of one pending transaction. */
async function pendingTargetExpectation(pending) {
    const manifest = await readManifest(pending.targetPath);
    return { version: pending.targetVersion, serviceApi: manifest.provides.serviceApi };
}

/**
 * Writes the pending transaction of one agent-service update or rollback, together with the web
 * payload of the same release. The install step ends here and the switch step reads it back, so an
 * interrupted restart resumes from the registry instead of from a process argument.
 */
async function writeServicePending(context, { jobId, action, targetVersion, targetPath, webPayload = null }) {
    const prefix = context.prefix;
    const registry = await readComponents(prefix);
    context.registry = registry;
    const entry = registry.components['agent-service'];
    if (!entry.version || !entry.current) {
        throw new Error(`The registry has no current agent-service release in ${registryPath(prefix)}.`);
    }
    const previousVersion = entry.previous ? (await readManifest(entry.previous).catch(() => null))?.version ?? null : null;
    const pending = await writePending(prefix, {
        jobId,
        component: 'agent-service',
        action,
        targetVersion,
        targetPath,
        rollbackVersion: entry.version,
        rollbackPath: entry.current,
        previousVersion,
        previousPath: entry.previous ?? null,
        webPayload,
        startedAt: new Date().toISOString(),
        pid: process.pid,
        log: jobLogPath(prefix, jobId),
    });
    return { pending, entry };
}

/**
 * Switches one agent-service release from its pending transaction. The old service is stopped, the
 * staged release starts with the web root of the same release and passes the health check, then the
 * registry commits both entries. A failure starts the rollback release, and only a rollback that
 * also fails keeps `pending` in place.
 * `__update --until all` and `__switch` share this routine.
 */
async function switchPendingService(context, { jobId, pending, log }) {
    const prefix = context.prefix;
    const config = serviceConfigForUpdate();
    const targetManifest = await readManifest(pending.targetPath);
    const targetVersion = pending.targetVersion;
    const rollbackVersion = pending.rollbackVersion;
    const rollbackPath = pending.rollbackPath;
    const expected = { version: targetVersion, serviceApi: targetManifest.provides.serviceApi };
    const webPayload = pending.webPayload ?? null;
    context.registry = await readComponents(prefix);
    const runningVersion = context.registry.components['agent-service']?.version ?? rollbackVersion;
    await log(`Switching agent service ${runningVersion} to ${targetVersion}${webPayload ? ` with agent web ${webPayload.targetVersion}` : ''}.`);

    let startedPid = null;
    let oldStopped = false;
    try {
        const stopped = await stopOldService(context, config, log);
        oldStopped = stopped.stopped;
        const started = await startInstalledService(context, pending.targetPath, config, { webRoot: webPayload?.targetPath ?? null });
        startedPid = started.pid;
        await log(`Started agent service ${targetVersion} (pid ${startedPid}).`);
        await setJobPhase(prefix, jobId, 'health-check');
        const health = await waitForExpectedHealth(config.port, expected, 30000);
        if (!health.ok) {
            const observed = health.observed?.body;
            const detail = observed
                ? `version ${observed.version ?? 'unknown'}, serviceApi ${observed.serviceApi ?? 'unknown'}, status ${observed.status ?? 'unknown'}`
                : 'no health response';
            throw new Error(`Agent service ${targetVersion} did not pass the health check: ${detail}.`);
        }
        await log(`Health check passed for agent service ${targetVersion} (serviceApi ${expected.serviceApi}).`);
        try {
            await commitPending(prefix, { jobId });
        } catch (commitError) {
            const after = await readComponents(prefix);
            const current = after.components['agent-service']?.current;
            if (!after.pending && current && resolve(current) === resolve(pending.targetPath)) {
                await log(`The registry commit reported ${commitError.message}, but the registry already points at ${pending.targetPath}.`);
            } else {
                throw new Error(`Cannot commit the registry: ${commitError.message}`);
            }
        }
        context.registry = await readComponents(prefix);
        const message = webPayload
            ? `Agent service ${targetVersion} and agent web ${webPayload.targetVersion} are running and committed.`
            : `Agent service ${targetVersion} is running and committed.`;
        await finishJob(prefix, jobId, 'succeeded', 'committed', { message });
        await log(message);
        return { status: 'succeeded', message };
    } catch (switchError) {
        await log(`Agent service switch to ${targetVersion} failed: ${switchError.message}`);
        if (startedPid !== null) {
            try {
                await stopProcess(startedPid, `agent service ${targetVersion}`, 10000);
                await log(`Stopped the failed agent service process ${startedPid}.`);
            } catch (stopError) {
                await log(`Cannot stop the failed agent service process ${startedPid}: ${stopError.message}`);
            }
        }
        if (!oldStopped) {
            try {
                await abandonPending(prefix, { jobId, error: switchError.message });
                await log(`Restored the registry to agent service ${rollbackVersion}.`);
            } catch (registryError) {
                await log(`Cannot restore the registry: ${registryError.message}`);
            }
            const message = `Agent service ${targetVersion} was never started: ${switchError.message}`;
            await finishJob(prefix, jobId, 'failed', 'failed', { error: switchError.message, message });
            return { status: 'failed', message };
        }
        let rollbackError = null;
        let rollbackStartedPid = null;
        try {
            const rollbackManifest = await readManifest(rollbackPath);
            const rollback = await startInstalledService(context, rollbackPath, config, { webRoot: webPayload?.rollbackPath ?? null });
            rollbackStartedPid = rollback.pid;
            await log(`Started rollback agent service ${rollbackVersion} (pid ${rollbackStartedPid}).`);
            const rollbackHealth = await waitForExpectedHealth(config.port, { version: rollbackVersion, serviceApi: rollbackManifest.provides.serviceApi }, 30000);
            if (!rollbackHealth.ok) {
                throw new Error(`Agent service ${rollbackVersion} did not pass the rollback health check.`);
            }
            await log(`Rollback health check passed for agent service ${rollbackVersion}.`);
        } catch (error) {
            rollbackError = error;
            await log(`Agent service rollback failed: ${error.message}`);
            if (rollbackStartedPid !== null) {
                await stopProcess(rollbackStartedPid, `rollback agent service ${rollbackVersion}`, 10000).catch(() => {});
            }
        }
        if (!rollbackError) {
            const message = `Agent service ${targetVersion} did not become healthy; rolled back to ${rollbackVersion}.`;
            try {
                await abandonPending(prefix, { jobId, error: switchError.message });
                context.registry = await readComponents(prefix);
                await finishJob(prefix, jobId, 'rolled-back', 'rolled-back', { error: switchError.message, message });
                await log(message);
                return { status: 'rolled-back', message };
            } catch (registryError) {
                await log(`The rollback service is healthy, but the registry cannot be restored: ${registryError.message}`);
                const failedMessage = `${message} The registry cannot be restored: ${registryError.message}`;
                await finishJob(prefix, jobId, 'failed', 'failed', { error: `${switchError.message} The registry cannot be restored: ${registryError.message}`, message: failedMessage });
                return { status: 'failed', message: failedMessage };
            }
        }
        const message = `Agent service ${targetVersion} did not become healthy and ${rollbackVersion} did not start; the pending transaction is kept. Log: ${jobLogPath(prefix, jobId)}.`;
        await finishJob(prefix, jobId, 'failed', 'failed', {
            error: `${switchError.message} The rollback to ${rollbackVersion} also failed: ${rollbackError.message}`,
            message
        });
        await log(message);
        return { status: 'failed', message };
    }
}

/** <prefix>/run/ide.json, the record of the running installed Ark Code IDE. */
function ideRunRecordPath(prefix) {
    return join(prefix, 'run', 'ide.json');
}

function readIdeRunRecord(prefix) {
    const path = ideRunRecordPath(prefix);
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

/** Resolves the Electron executable inside one installed IDE release directory. */
function ideElectronExecutable(releasePath) {
    const relativePath = process.platform === 'darwin'
        ? join('node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron')
        : process.platform === 'win32'
            ? join('node_modules', 'electron', 'dist', 'electron.exe')
            : join('node_modules', 'electron', 'dist', 'electron');
    const executable = join(releasePath, relativePath);
    if (!existsSync(executable)) {
        throw new Error(`The Ark Code IDE release ${releasePath} has no Electron executable at ${executable}.`);
    }
    return executable;
}

/** Spawns one installed IDE release detached and records it in <prefix>/run/ide.json. */
async function launchIdeRelease(prefix, { version, releasePath, workspace, log }) {
    const directory = resolve(releasePath);
    const workspaceValue = typeof workspace === 'string' && workspace.trim().length > 0 ? workspace : null;
    const stableBundle = join(homedir(), 'Applications', 'Ark Code.app');
    const stableExecutable = join(stableBundle, 'Contents', 'MacOS', 'Electron');
    let executable;
    let argumentsList;
    if (process.platform === 'darwin' && existsSync(stableExecutable)) {
        executable = stableExecutable;
        argumentsList = [];
    } else {
        executable = ideElectronExecutable(directory);
        argumentsList = [directory];
        if (workspaceValue) {
            argumentsList.push(workspaceValue);
        }
        if (process.platform === 'darwin') {
            const warning = `The system app entry ${stableBundle} is missing; launching the release Electron executable directly. Reinstall the IDE to refresh the system app entry.`;
            if (typeof log === 'function') {
                await log(warning);
            } else {
                process.stderr.write(`arkcode: warning: ${warning}\n`);
            }
        }
    }
    const logDirectory = join(prefix, 'logs');
    mkdirSync(logDirectory, { recursive: true });
    const ideLogPath = join(logDirectory, `ide-${version}.log`);
    const existingConfig = typeof process.env.THEIA_CONFIG_DIR === 'string' ? process.env.THEIA_CONFIG_DIR.trim() : '';
    const theiaConfig = existingConfig || join(home, 'theia');
    if (!existingConfig) {
        mkdirSync(theiaConfig, { recursive: true });
    }
    const environment = {
        ...process.env,
        ARKCODE_INSTALL_PREFIX: prefix,
        ARKCODE_IDE_VERSION: version,
        ARKCODE_IDE_RELEASE: directory,
        ARKCODE_IDE_INSTALLED: '1',
        ARKCODE_WORKSPACE: workspaceValue ?? '',
        THEIA_CONFIG_DIR: theiaConfig
    };
    // The CLI may run under Electron with ELECTRON_RUN_AS_NODE=1; the IDE app itself must launch as Electron.
    delete environment.ELECTRON_RUN_AS_NODE;
    const logHandle = openSync(ideLogPath, 'a');
    let child;
    try {
        child = spawn(executable, argumentsList, {
            cwd: directory,
            detached: true,
            windowsHide: true,
            stdio: ['ignore', logHandle, logHandle],
            env: environment
        });
    } finally {
        closeSync(logHandle);
    }
    child.on('error', () => {});
    child.unref();
    const pid = child.pid;
    if (!Number.isInteger(pid) || pid <= 0) {
        throw new Error(`Failed to start Ark Code IDE ${version} from ${directory}. See ${ideLogPath}`);
    }
    const startedAt = new Date().toISOString();
    await atomicJson(ideRunRecordPath(prefix), {
        pid,
        version,
        releasePath: directory,
        workspace: workspaceValue,
        startedAt
    });
    if (log) {
        await log(`Launched Ark Code IDE ${version} (pid ${pid}, release ${directory}, log ${ideLogPath}).`);
    }
    return pid;
}

/**
 * Switches the running Ark Code IDE to a pending target. The recorded process tree stops, the
 * target release starts, and the pending transaction commits when the new pid stays alive.
 * A target that exits starts the rollback release, abandons pending and marks the job rolled-back.
 */
async function switchPendingIde(context, { jobId, pending, log }) {
    const prefix = context.prefix;
    const targetVersion = pending.targetVersion;
    const rollbackVersion = pending.rollbackVersion;
    const rollbackPath = pending.rollbackPath;
    const record = readIdeRunRecord(prefix);
    const workspace = record && typeof record.workspace === 'string' && record.workspace.trim().length > 0 ? record.workspace : undefined;
    if (record) {
        const runningPid = Number(record.pid);
        if (isAlive(runningPid)) {
            await log(`Stopping Ark Code IDE ${record.version ?? 'unknown'} (pid ${runningPid}) before switching to ${targetVersion}.`);
            try {
                await stopProcess(runningPid, `Ark Code IDE ${record.version ?? 'unknown'}`, 10000);
            } catch (error) {
                const message = `Cannot stop the running Ark Code IDE process ${runningPid}: ${error.message}`;
                await finishJob(prefix, jobId, 'failed', 'failed', { error: message, message });
                await log(message);
                return { status: 'failed', message };
            }
            await log(`Stopped Ark Code IDE process ${runningPid}.`);
        } else {
            await log(`Ignoring the dead Ark Code IDE record for pid ${runningPid}.`);
        }
    } else {
        await log('No running Ark Code IDE process was recorded; starting the staged release directly.');
    }

    let startedPid = null;
    let switchError = null;
    try {
        startedPid = await launchIdeRelease(prefix, { version: targetVersion, releasePath: pending.targetPath, workspace, log });
        await log(`Started Ark Code IDE ${targetVersion} (pid ${startedPid}).`);
        await setJobPhase(prefix, jobId, 'health-check');
        await delay(3000);
        if (!isAlive(startedPid)) {
            throw new Error(`Ark Code IDE ${targetVersion} exited after launch (pid ${startedPid}).`);
        }
        await log(`Ark Code IDE ${targetVersion} is running (pid ${startedPid}).`);
        try {
            await commitPending(prefix, { jobId });
        } catch (commitError) {
            const after = await readComponents(prefix);
            const current = after.components.ide?.current;
            if (!after.pending && current && resolve(current) === resolve(pending.targetPath)) {
                await log(`The registry commit reported ${commitError.message}, but the registry already points at ${pending.targetPath}.`);
            } else {
                throw new Error(`Cannot commit the registry: ${commitError.message}`);
            }
        }
        context.registry = await readComponents(prefix);
        const message = `Ark Code IDE ${targetVersion} is running and committed.`;
        await finishJob(prefix, jobId, 'done', 'health-check', { message });
        await log(message);
        return { status: 'done', message };
    } catch (error) {
        switchError = error;
        await log(`Ark Code IDE switch to ${targetVersion} failed: ${error.message}`);
        if (startedPid !== null && isAlive(startedPid)) {
            try {
                await stopProcess(startedPid, `Ark Code IDE ${targetVersion}`, 10000);
                await log(`Stopped the failed Ark Code IDE process ${startedPid}.`);
            } catch (stopError) {
                await log(`Cannot stop the failed Ark Code IDE process ${startedPid}: ${stopError.message}`);
            }
        }
    }

    let rollbackError = null;
    let rollbackPid = null;
    try {
        rollbackPid = await launchIdeRelease(prefix, { version: rollbackVersion, releasePath: rollbackPath, workspace, log });
        await log(`Started rollback Ark Code IDE ${rollbackVersion} (pid ${rollbackPid}).`);
        await delay(3000);
        if (!isAlive(rollbackPid)) {
            throw new Error(`Ark Code IDE ${rollbackVersion} exited after launch (pid ${rollbackPid}).`);
        }
        await log(`Rollback Ark Code IDE ${rollbackVersion} is running (pid ${rollbackPid}).`);
    } catch (error) {
        rollbackError = error;
        await log(`Ark Code IDE rollback failed: ${error.message}`);
        if (rollbackPid !== null && isAlive(rollbackPid)) {
            await stopProcess(rollbackPid, `rollback Ark Code IDE ${rollbackVersion}`, 10000).catch(() => {});
        }
    }
    if (!rollbackError) {
        try {
            await abandonPending(prefix, { jobId, error: switchError.message });
            context.registry = await readComponents(prefix);
            const message = `Ark Code IDE ${targetVersion} failed to start; rolled back to ${rollbackVersion}.`;
            await finishJob(prefix, jobId, 'rolled-back', 'rolled-back', { error: switchError.message, message });
            await log(message);
            return { status: 'rolled-back', message };
        } catch (registryError) {
            const message = `Ark Code IDE ${targetVersion} failed and the registry cannot be restored: ${registryError.message}`;
            await finishJob(prefix, jobId, 'failed', 'failed', { error: `${switchError.message} ${registryError.message}`, message });
            await log(message);
            return { status: 'failed', message };
        }
    }
    const message = `Ark Code IDE ${targetVersion} did not stay running and ${rollbackVersion} did not start; the pending transaction is kept. Log: ${jobLogPath(prefix, jobId)}.`;
    await finishJob(prefix, jobId, 'failed', 'failed', {
        error: `${switchError.message} The rollback to ${rollbackVersion} also failed: ${rollbackError.message}`,
        message
    });
    await log(message);
    return { status: 'failed', message };
}

async function selectServiceCandidate(context, job) {
    const prefix = context.prefix;
    const registry = await readComponents(prefix);
    context.registry = registry;
    const entry = registry.components['agent-service'];
    if (!entry.version || !entry.current) {
        throw new Error(`The registry has no current agent-service release in ${registryPath(prefix)}.`);
    }
    const feed = resolveComponentFeed(prefix);
    const tmpDir = join(prefix, '.tmp', job.jobId);
    const candidate = await selectReleaseCandidate({
        feed,
        component: 'agent-service',
        currentVersion: entry.version,
        explicitVersion: job.targetVersion ?? null,
        allowPrerelease: job.allowPrerelease === true,
        platform: process.platform,
        architecture: process.arch,
        tmpDir,
        serviceApi: entry.serviceApi,
        compatibility: manifest => serviceCompatibilityRejection(context, manifest)
    });
    return { candidate, entry, feed, tmpDir };
}

/**
 * Selects and stages the agent-web release of the same version as the agent-service target.
 * When the feed has no such release, the installed web release stays in service, and its manifest
 * must accept the service interface of the target. Returns the web payload or null.
 */
async function stageCompanionWebPayload(context, { job, targetVersion, targetManifest, feed, tmpDir, log, progress }) {
    const prefix = context.prefix;
    const registry = context.registry ?? await readComponents(prefix);
    const entry = registry.components['agent-web'];
    if (!entry?.version || !entry.current) {
        throw new Error(`The registry has no current agent-web release in ${registryPath(prefix)}.`);
    }
    const serviceApi = targetManifest.provides.serviceApi;
    let versions = [];
    try {
        versions = await listReleaseVersions(feed, 'agent-web');
    } catch (error) {
        await log(`Cannot read the agent web release feed: ${error.message}. The installed agent web release decides the compatibility.`);
    }
    const listed = versions.some(version => version.version === targetVersion);
    if (listed && compareVersions(targetVersion, entry.version) > 0) {
        await setJobPhase(prefix, job.jobId, 'staging', { message: `Staging agent web ${targetVersion}.` });
        const webTmpDir = join(tmpDir, 'web');
        const candidate = await selectReleaseCandidate({
            feed,
            component: 'agent-web',
            currentVersion: entry.version,
            explicitVersion: targetVersion,
            allowPrerelease: job.allowPrerelease === true,
            platform: process.platform,
            architecture: process.arch,
            tmpDir: webTmpDir,
            serviceApi,
            compatibility: manifest => webCompatibilityRejection(serviceApi, manifest)
        });
        const archivePath = await materializeReleaseArchive(candidate, webTmpDir, progress);
        const staged = await stageReleasePayload({
            prefix,
            component: 'agent-web',
            version: candidate.version,
            manifest: candidate.manifest,
            archivePath,
            tmpDir: webTmpDir,
            log
        });
        await checkRequiredFiles('agent-web', staged.directory);
        await readManifest(staged.directory);
        await log(`Staged agent web ${candidate.version} at ${staged.directory} for agent service ${targetVersion}.`);
        return {
            targetVersion: candidate.version,
            targetPath: staged.directory,
            rollbackVersion: entry.version,
            rollbackPath: entry.current
        };
    }
    const installed = await readManifest(entry.current);
    const requires = installed.requires?.serviceApi ?? [];
    if (!requires.includes(serviceApi)) {
        const reason = listed
            ? `Agent web ${targetVersion} is not newer than the installed agent web ${entry.version}`
            : `The release feed has no agent web ${targetVersion}`;
        throw new Error(`${reason}, and the installed agent web ${entry.version} requires serviceApi ${formatServiceApiList(requires)}, but agent service ${targetVersion} provides serviceApi ${serviceApi}.`);
    }
    await log(`No agent web payload installs with agent service ${targetVersion}; the installed agent web ${entry.version} accepts serviceApi ${serviceApi}.`);
    return null;
}

/**
 * Ends one agent-service install: `all` switches in this process, and `install` writes the pending
 * transaction and leaves the job ready with the service still running.
 */
async function finishServiceInstall(context, { job, action, targetVersion, targetPath, webPayload, until, log }) {
    const prefix = context.prefix;
    const { pending } = await writeServicePending(context, { jobId: job.jobId, action, targetVersion, targetPath, webPayload });
    const webText = webPayload ? ` and agent web ${webPayload.targetVersion} (rollback ${webPayload.rollbackVersion})` : '';
    await log(`Wrote pending agent-service ${action} ${targetVersion} (rollback ${pending.rollbackVersion})${webText}.`);
    if (until === 'all') {
        await setJobPhase(prefix, job.jobId, 'switching', { message: `Restarting into agent service ${targetVersion}.` });
        await switchPendingService(context, { jobId: job.jobId, pending, log });
        return;
    }
    const message = `Agent service ${targetVersion} is installed and waits for its restart.`;
    await setJobPhase(prefix, job.jobId, 'ready', {
        status: 'ready',
        restartRequired: true,
        finishedAt: null,
        message
    });
    await log(`${message} The service keeps running ${pending.rollbackVersion}; run: arkcode __switch --job ${job.jobId}`);
}

async function runServiceUpdate(context, job, log, until) {
    const prefix = context.prefix;
    await setJobPhase(prefix, job.jobId, 'resolving', { message: 'Reading the release feed and checking available agent service releases...' });
    const { candidate, entry, feed, tmpDir } = await selectServiceCandidate(context, job);
    if (candidate.version === entry.version) {
        throw new Error(`Agent service is already at ${candidate.version}.`);
    }
    const targetPath = componentReleaseDir(prefix, 'agent-service', candidate.version);
    await updateJob(prefix, job.jobId, { targetVersion: candidate.version, targetPath });
    await log(`Selected agent service ${candidate.version} from ${candidate.source === 'github' ? 'GitHub Releases' : candidate.source === 'http' ? 'the HTTP feed' : 'the local feed'} for ${entry.version}.`);

    const progress = jobProgressReporter(prefix, job.jobId);
    const archiveSize = formatReleaseSize(candidate.size);
    await setJobPhase(prefix, job.jobId, 'downloading', {
        message: `Downloading ${candidate.archiveName}${archiveSize ? ` (${archiveSize})` : ''}...`
    });
    const archivePath = await materializeReleaseArchive(candidate, tmpDir, progress);
    await log(`Downloaded ${candidate.archiveName} to ${archivePath}.`);

    await setJobPhase(prefix, job.jobId, 'verifying', { message: 'Verifying SHA-256 checksum...' });
    await log(`Verified SHA-256 ${candidate.sha256} and ${candidate.size ?? 'the recorded'} bytes for ${candidate.archiveName}.`);

    const stagingMessage = `Extracting and installing agent service ${candidate.version}${archiveSize ? ` (${archiveSize} archive)` : ''}.`;
    const staged = await runWithPhaseHeartbeat(prefix, job.jobId, 'staging', stagingMessage, async () => stageReleasePayload({
        prefix,
        component: 'agent-service',
        version: candidate.version,
        manifest: candidate.manifest,
        archivePath,
        tmpDir,
        currentReleasePath: entry.current,
        log
    }));

    await setJobPhase(prefix, job.jobId, 'validating', { message: 'Validating the extracted release files...' });
    await checkRequiredFiles('agent-service', staged.directory);
    const targetManifest = await readManifest(staged.directory);
    if (targetManifest.version !== candidate.version || targetManifest.provides?.serviceApi !== candidate.manifest.provides.serviceApi) {
        throw new Error(`The staged agent-service ${candidate.version} manifest does not match the selected release.`);
    }
    await log(`Validated ${staged.reused ? 'the existing' : 'the staged'} agent-service release at ${staged.directory}.`);

    const webPayload = await stageCompanionWebPayload(context, {
        job,
        targetVersion: candidate.version,
        targetManifest,
        feed,
        tmpDir,
        log,
        progress
    });
    await finishServiceInstall(context, {
        job,
        action: 'update',
        targetVersion: candidate.version,
        targetPath: staged.directory,
        webPayload,
        until,
        log
    });
}

async function runServiceRollback(context, job, log, until) {
    const prefix = context.prefix;
    await setJobPhase(prefix, job.jobId, 'resolving', { message: 'Reading the installed agent service releases and preparing the rollback...' });
    const registry = await readComponents(prefix);
    context.registry = registry;
    const entry = registry.components['agent-service'];
    if (!entry.version || !entry.current) {
        throw new Error(`The registry has no current agent-service release in ${registryPath(prefix)}.`);
    }
    let targetVersion = job.targetVersion ?? null;
    if (!targetVersion) {
        if (!entry.previous) {
            throw new Error('The registry has no previous agent-service release to roll back to.');
        }
        targetVersion = (await readManifest(entry.previous)).version;
    }
    validateVersion(targetVersion);
    if (targetVersion === entry.version) {
        throw new Error(`Agent service is already at ${targetVersion}.`);
    }
    const targetPath = componentReleaseDir(prefix, 'agent-service', targetVersion);
    if (!existsSync(targetPath)) {
        throw new Error(`The agent-service release ${targetVersion} does not exist at ${targetPath}.`);
    }
    const targetManifest = await readManifest(targetPath);
    const rejection = await serviceCompatibilityRejection(context, targetManifest);
    if (rejection) {
        throw new Error(rejection);
    }
    await updateJob(prefix, job.jobId, { targetVersion, targetPath });
    await log(`Selected agent service ${targetVersion} for rollback from ${entry.version}.`);

    await setJobPhase(prefix, job.jobId, 'validating', { message: 'Validating the rollback agent service release files...' });
    await checkRequiredFiles('agent-service', targetPath);
    await log(`Validated the rollback agent-service release at ${targetPath}.`);

    const feed = resolveComponentFeed(prefix);
    const webPayload = await stageCompanionWebPayload(context, {
        job,
        targetVersion,
        targetManifest,
        feed,
        tmpDir: join(prefix, '.tmp', job.jobId),
        log,
        progress: jobProgressReporter(prefix, job.jobId)
    });
    await finishServiceInstall(context, {
        job,
        action: 'rollback',
        targetVersion,
        targetPath,
        webPayload,
        until,
        log
    });
}

async function selectIdeCandidate(context, job) {
    const prefix = context.prefix;
    const registry = await readComponents(prefix);
    context.registry = registry;
    const entry = registry.components['ide'];
    if (!entry || !entry.version || !entry.current) {
        throw new Error(`The registry has no current ide release in ${registryPath(prefix)}.`);
    }
    const feed = resolveComponentFeed(prefix);
    const tmpDir = join(prefix, '.tmp', job.jobId);
    const candidate = await selectReleaseCandidate({
        feed,
        component: 'ide',
        currentVersion: entry.version,
        explicitVersion: job.targetVersion ?? null,
        allowPrerelease: job.allowPrerelease === true,
        platform: process.platform,
        architecture: process.arch,
        tmpDir,
        compatibility: manifest => ideCompatibilityRejection(context, manifest)
    });
    return { candidate, entry, feed, tmpDir };
}

/** Writes the pending transaction of one Ark Code IDE update or rollback. */
async function writeIdePending(context, { jobId, action, targetVersion, targetPath }) {
    const prefix = context.prefix;
    const registry = await readComponents(prefix);
    context.registry = registry;
    const entry = registry.components['ide'];
    if (!entry || !entry.version || !entry.current) {
        throw new Error(`The registry has no current ide release in ${registryPath(prefix)}.`);
    }
    const previousVersion = entry.previous ? (await readManifest(entry.previous).catch(() => null))?.version ?? null : null;
    const pending = await writePending(prefix, {
        jobId,
        component: 'ide',
        action,
        targetVersion,
        targetPath,
        rollbackVersion: entry.version,
        rollbackPath: entry.current,
        previousVersion,
        previousPath: entry.previous ?? null,
        startedAt: new Date().toISOString(),
        pid: process.pid,
        log: jobLogPath(prefix, jobId)
    });
    return { pending, entry };
}

/** Ends one IDE install: `all` switches in this process, and `install` leaves the job ready. */
async function finishIdeInstall(context, { job, action, targetVersion, targetPath, until, log }) {
    const prefix = context.prefix;
    const { pending } = await writeIdePending(context, { jobId: job.jobId, action, targetVersion, targetPath });
    await log(`Wrote pending ide ${action} ${targetVersion} (rollback ${pending.rollbackVersion}).`);
    if (until === 'all') {
        await setJobPhase(prefix, job.jobId, 'switching', { message: `Restarting into Ark Code IDE ${targetVersion}.` });
        await switchPendingIde(context, { jobId: job.jobId, pending, log });
        return;
    }
    const message = `Ark Code IDE ${targetVersion} is installed and waits for its restart.`;
    await setJobPhase(prefix, job.jobId, 'ready', {
        status: 'ready',
        restartRequired: true,
        finishedAt: null,
        message
    });
    await log(`${message} The IDE keeps running ${pending.rollbackVersion}; run: arkcode __switch --job ${job.jobId}`);
}

async function runIdeUpdate(context, job, log, until) {
    const prefix = context.prefix;
    await setJobPhase(prefix, job.jobId, 'resolving', { message: 'Reading the release feed and checking available IDE releases...' });
    const { candidate, entry, tmpDir } = await selectIdeCandidate(context, job);
    if (candidate.version === entry.version) {
        throw new Error(`Ark Code IDE is already at ${candidate.version}.`);
    }
    const targetPath = componentReleaseDir(prefix, 'ide', candidate.version);
    await updateJob(prefix, job.jobId, { targetVersion: candidate.version, targetPath });
    await log(`Selected Ark Code IDE ${candidate.version} from ${candidate.source === 'github' ? 'GitHub Releases' : candidate.source === 'http' ? 'the HTTP feed' : 'the local feed'} for ${entry.version}.`);

    const progress = jobProgressReporter(prefix, job.jobId);
    const archiveSize = formatReleaseSize(candidate.size);
    await setJobPhase(prefix, job.jobId, 'downloading', {
        message: `Downloading ${candidate.archiveName}${archiveSize ? ` (${archiveSize})` : ''}...`
    });
    const archivePath = await materializeReleaseArchive(candidate, tmpDir, progress);
    await log(`Downloaded ${candidate.archiveName} to ${archivePath}.`);

    await setJobPhase(prefix, job.jobId, 'verifying', { message: 'Verifying SHA-256 checksum...' });
    await log(`Verified SHA-256 ${candidate.sha256} and ${candidate.size ?? 'the recorded'} bytes for ${candidate.archiveName}.`);

    const stagingMessage = `Extracting and installing Ark Code IDE ${candidate.version}${archiveSize ? ` (${archiveSize} archive)` : ''}. This is the slowest step and usually takes 15 to 60 seconds.`;
    const staged = await runWithPhaseHeartbeat(prefix, job.jobId, 'staging', stagingMessage, async () => stageReleasePayload({
        prefix,
        component: 'ide',
        version: candidate.version,
        manifest: candidate.manifest,
        archivePath,
        tmpDir,
        currentReleasePath: entry.current,
        log
    }));

    await setJobPhase(prefix, job.jobId, 'validating', { message: 'Validating the extracted release files...' });
    await checkRequiredFiles('ide', staged.directory);
    const targetManifest = await readManifest(staged.directory);
    if (targetManifest.component !== 'ide' || targetManifest.version !== candidate.version) {
        throw new Error(`The staged ide ${candidate.version} manifest does not match the selected release.`);
    }
    await log(`Validated ${staged.reused ? 'the existing' : 'the staged'} Ark Code IDE release at ${staged.directory}.`);

    await finishIdeInstall(context, { job, action: 'update', targetVersion: candidate.version, targetPath: staged.directory, until, log });
}

async function runIdeRollback(context, job, log, until) {
    const prefix = context.prefix;
    await setJobPhase(prefix, job.jobId, 'resolving', { message: 'Reading the installed IDE releases and preparing the rollback...' });
    const registry = await readComponents(prefix);
    context.registry = registry;
    const entry = registry.components['ide'];
    if (!entry || !entry.version || !entry.current) {
        throw new Error(`The registry has no current ide release in ${registryPath(prefix)}.`);
    }
    let targetVersion = job.targetVersion ?? null;
    if (!targetVersion) {
        if (!entry.previous) {
            throw new Error('The registry has no previous ide release to roll back to.');
        }
        targetVersion = (await readManifest(entry.previous)).version;
    }
    validateVersion(targetVersion);
    if (targetVersion === entry.version) {
        throw new Error(`Ark Code IDE is already at ${targetVersion}.`);
    }
    const targetPath = componentReleaseDir(prefix, 'ide', targetVersion);
    if (!existsSync(targetPath)) {
        throw new Error(`The ide release ${targetVersion} does not exist at ${targetPath}.`);
    }
    const targetManifest = await readManifest(targetPath);
    const rejection = await ideCompatibilityRejection(context, targetManifest);
    if (rejection) {
        throw new Error(rejection);
    }
    await updateJob(prefix, job.jobId, { targetVersion, targetPath });
    await log(`Selected Ark Code IDE ${targetVersion} for rollback from ${entry.version}.`);

    await setJobPhase(prefix, job.jobId, 'validating', { message: 'Validating the rollback IDE release files...' });
    await checkRequiredFiles('ide', targetPath);
    await log(`Validated the rollback Ark Code IDE release at ${targetPath}.`);

    await finishIdeInstall(context, { job, action: 'rollback', targetVersion, targetPath, until, log });
}

/** Runs one job to its end and returns the recorded job, or null after a failure. */
async function runComponentJob(context, job, until) {
    const prefix = context.prefix;
    const log = jobLogger(prefix, job.jobId);
    try {
        // The agent web bundle ships inside the agent service release, so a job record of the
        // removed standalone web flow fails here.
        if (job.component === 'agent-service') {
            if (job.action === 'rollback') {
                await runServiceRollback(context, job, log, until);
            } else {
                await runServiceUpdate(context, job, log, until);
            }
        } else if (job.component === 'ide') {
            if (job.action === 'rollback') {
                await runIdeRollback(context, job, log, until);
            } else {
                await runIdeUpdate(context, job, log, until);
            }
        } else {
            throw new Error(`The ${job.component} component no longer installs on its own; its payload ships inside the agent service release. Run: arkcode update service`);
        }
    } catch (error) {
        await failActiveJob(prefix, job.jobId, error.message, log);
        return null;
    }
    return await readJob(prefix, job.jobId).catch(() => null);
}

async function runUpdater(jobId, until) {
    const context = await loadContext();
    if (!context.installed) {
        process.stderr.write('arkcode: Ark Code updates require an installed release.\n');
        return 1;
    }
    const prefix = context.prefix;
    let job;
    try {
        job = await readJob(prefix, jobId);
    } catch (error) {
        process.stderr.write(`arkcode: cannot read update job ${jobId}: ${error.message}\n`);
        return 1;
    }
    try {
        await platformAcquireLock(prefix, { jobId, component: job.component, pid: process.pid });
    } catch (error) {
        await failActiveJob(prefix, jobId, error.message);
        process.stderr.write(`arkcode: ${error.message}\n`);
        return 1;
    }
    const log = jobLogger(prefix, jobId);
    try {
        await updateJob(prefix, jobId, {
            status: 'running',
            phase: 'resolving',
            pid: process.pid,
            log: jobLogPath(prefix, jobId),
            logPath: jobLogPath(prefix, jobId),
            progress: job.progress ?? { receivedBytes: 0, totalBytes: 0 },
            restartRequired: false
        });
        await log(`Started the ${job.action} for ${job.component}${job.targetVersion ? ` to ${job.targetVersion}` : ''} (job ${jobId}, updater pid ${process.pid}, until ${until}).`);
        const finished = await runComponentJob(context, job, until);
        if (finished && SUCCESS_JOB_STATUSES.has(finished.status)) {
            await pruneAfterComponentChange(prefix, log);
        }
        return finished && SUCCESS_JOB_STATUSES.has(finished.status) ? 0 : 1;
    } catch (error) {
        await failActiveJob(prefix, jobId, error.message, log);
        return 1;
    } finally {
        await releaseLock(prefix, jobId).catch(() => {});
        await rm(join(prefix, '.tmp', jobId), { recursive: true, force: true }).catch(() => {});
    }
}

// ---------------------------------------------------------------------------------------------
// Component update CLI
// ---------------------------------------------------------------------------------------------

function componentActionUsage(action) {
    if (action === 'update') {
        return 'arkcode update <service|ide> [--to <version>] [--check [--json]] [--allow-prerelease] [--no-restart] [--wait] | arkcode update service --cancel [--job <id>]';
    }
    return 'arkcode rollback <service|ide> [--to <version>] [--no-restart] [--wait]';
}

/**
 * The message of the removed `web` component argument. The agent web bundle ships inside the agent
 * service release and switches with it, so the standalone web update no longer exists.
 */
function webComponentRemovalMessage(action) {
    const replacement = action === 'rollback' ? 'arkcode rollback service' : 'arkcode update service';
    return `${action} web is gone: the agent web bundle ships inside the agent service release, so it updates and rolls back with the service. Run: ${replacement}`;
}

function parseComponentActionArguments(action, argumentsList) {
    let component = null;
    let to = null;
    let check = false;
    let allowPrerelease = false;
    let noRestart = false;
    let wait = false;
    let json = false;
    let cancel = false;
    let job = null;
    for (let index = 0; index < argumentsList.length; index += 1) {
        const argument = argumentsList[index];
        if (argument === '--check') {
            if (action !== 'update') {
                fail(`rollback does not take --check.`);
            }
            check = true;
            continue;
        }
        if (argument === '--json') {
            if (action !== 'update') {
                fail('rollback does not take --json.');
            }
            json = true;
            continue;
        }
        if (argument === '--cancel') {
            if (action !== 'update') {
                fail('rollback does not take --cancel.');
            }
            cancel = true;
            continue;
        }
        if (argument === '--job' || argument.startsWith('--job=')) {
            const value = argument === '--job' ? argumentsList[index + 1] : argument.slice('--job='.length);
            if (argument === '--job') {
                index += 1;
            }
            if (value === undefined || value.length === 0 || value.startsWith('--') || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value) || value.includes('..')) {
                fail(`${action} --job needs a job id.`);
            }
            job = value;
            continue;
        }
        if (argument === '--allow-prerelease') {
            if (action !== 'update') {
                fail(`rollback does not take --allow-prerelease.`);
            }
            allowPrerelease = true;
            continue;
        }
        if (argument === '--no-restart') {
            noRestart = true;
            continue;
        }
        if (argument === '--wait') {
            wait = true;
            continue;
        }
        if (argument === '--to' || argument.startsWith('--to=')) {
            const value = argument === '--to' ? argumentsList[index + 1] : argument.slice('--to='.length);
            if (argument === '--to') {
                index += 1;
            }
            if (value === undefined || value.length === 0 || value.startsWith('--')) {
                fail(`${action} --to needs a version.`);
            }
            try {
                validateVersion(value);
            } catch (error) {
                fail(error.message);
            }
            to = value;
            continue;
        }
        if (argument.startsWith('--')) {
            fail(`${action} does not take ${argument}. Usage: ${componentActionUsage(action)}`);
        }
        if (argument === 'web') {
            fail(webComponentRemovalMessage(action));
        }
        if (argument !== 'service' && argument !== 'ide') {
            fail(`${action} expects service or ide, and got ${JSON.stringify(argument)}. Usage: ${componentActionUsage(action)}`);
        }
        if (component) {
            fail(`${action} expects one component, and got a second one: ${JSON.stringify(argument)}. Usage: ${componentActionUsage(action)}`);
        }
        component = argument === 'ide' ? 'ide' : 'agent-service';
    }
    if (!component) {
        fail(`Usage: ${componentActionUsage(action)}`);
    }
    if (json && !check) {
        fail(`${action} --json needs --check. Usage: ${componentActionUsage(action)}`);
    }
    if (noRestart && check) {
        fail(`${action} --check does not take --no-restart. Usage: ${componentActionUsage(action)}`);
    }
    if (cancel) {
        if (component !== 'agent-service') {
            fail('update --cancel only supports the agent service; an Ark Code IDE install waits for its restart through arkcode restart.');
        }
        if (to) {
            fail('update --cancel does not take --to.');
        }
    }
    if (job && !cancel) {
        fail('update --job works with --cancel. Usage: arkcode update service --cancel [--job <id>]');
    }
    return { action, component, to, check, allowPrerelease, noRestart, wait, json, cancel, job };
}

function requireInstalledContext(context) {
    if (!context.installed) {
        fail('Ark Code updates require an installed release.');
    }
    return context.prefix;
}

function readFeedSettingsOrFail(prefix) {
    try {
        return resolveComponentFeed(prefix);
    } catch (error) {
        fail(error.message);
    }
}

/**
 * Prints the release feed candidate of one component. The human output stays line oriented, and
 * `--json` prints one object that the service and the Web UI read.
 */
async function checkComponentUpdate(context, options) {
    if (!context.installed) {
        const reason = 'Ark Code updates require an installed release.';
        if (!options.json) {
            fail(reason);
        }
        process.stdout.write(`${JSON.stringify({ installed: false, reason }, null, 2)}\n`);
        return 0;
    }
    const prefix = context.prefix;
    const feed = readFeedSettingsOrFail(prefix);
    const registry = await readComponents(prefix);
    context.registry = registry;
    const tmpDir = join(prefix, '.tmp', `check-${process.pid}-${Date.now()}`);
    try {
        const component = options.component;
        const entry = registry.components[component];
        if (!entry || !entry.version) {
            throw new Error(`The registry has no current ${component} release in ${registryPath(prefix)}.`);
        }
        const currentVersion = entry.version;
        const serviceApi = component === 'agent-service' ? entry.serviceApi : null;
        const compatibility = component === 'ide'
            ? manifest => ideCompatibilityRejection(context, manifest)
            : manifest => serviceCompatibilityRejection(context, manifest);
        let candidate = null;
        try {
            candidate = await selectReleaseCandidate({
                feed,
                component,
                currentVersion,
                explicitVersion: options.to,
                allowPrerelease: options.allowPrerelease,
                platform: process.platform,
                architecture: process.arch,
                tmpDir,
                serviceApi,
                compatibility
            });
        } catch (error) {
            if (options.json) {
                const output = {
                    installed: true,
                    component,
                    current: currentVersion,
                    candidate: null,
                    compatible: false,
                    reason: error.message
                };
                process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
                return 0;
            }
            if (!options.to && /^No (stable )?(agent-service|ide) release newer than/.test(error.message)) {
                process.stdout.write(`component   ${component}\n`);
                process.stdout.write(`current     ${currentVersion}\n`);
                process.stdout.write('candidate   none\n');
                process.stdout.write('compatible  n/a\n');
                process.stdout.write(`reason      ${error.message}\n`);
                return 0;
            }
            throw error;
        }
        if (options.json) {
            // `compatible` appears inside the candidate as well, because the service reads the flag
            // from there when it builds the maintenance view.
            const output = {
                installed: true,
                component,
                current: currentVersion,
                candidate: {
                    version: candidate.version,
                    size: candidate.size ?? null,
                    source: candidate.source,
                    archive: candidate.archiveName,
                    compatible: true,
                    reason: null
                },
                compatible: true,
                reason: null
            };
            process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
            return 0;
        }
        const lines = [
            `component   ${component}`,
            `current     ${currentVersion}`,
            `candidate   ${candidate.version}`,
            'compatible  true',
            `source      ${candidate.source}`,
            `archive     ${candidate.archiveName}`
        ];
        process.stdout.write(`${lines.join('\n')}\n`);
        return 0;
    } finally {
        await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
}

/** Starts `__update` detached with the update mode that the operator CLI asks for. */
function spawnUpdater(prefix, jobId, until = 'all') {
    const log = jobLogPath(prefix, jobId);
    mkdirSync(dirname(log), { recursive: true });
    prepareLogFile(log);
    const logHandle = openSync(log, 'a');
    let child;
    try {
        child = spawn(process.execPath, [realpathSync(fileURLToPath(import.meta.url)), '__update', '--job', jobId, '--until', until], {
            cwd: prefix,
            detached: true,
            windowsHide: true,
            stdio: ['ignore', logHandle, logHandle],
            env: { ...process.env, ARKCODE_INSTALL_PREFIX: prefix, ARKCODE_HOME: home },
        });
    } finally {
        closeSync(logHandle);
    }
    child.on('error', () => {});
    child.unref();
    if (!Number.isInteger(child.pid) || child.pid <= 0) {
        throw new Error(`The component updater could not be started. See ${log}`);
    }
    return child.pid;
}

async function waitForJob(prefix, jobId, timeoutMilliseconds = 15 * 60 * 1000) {
    const deadline = Date.now() + timeoutMilliseconds;
    let last = null;
    let deadSince = null;
    let takeoverGrace = Date.now() + 20000;
    while (Date.now() < deadline) {
        try {
            last = await readJob(prefix, jobId);
        } catch {
            await delay(500);
            continue;
        }
        if (SETTLED_JOB_STATUSES.has(last.status)) {
            return last;
        }
        const pid = Number(last.pid);
        if (pid === process.pid) {
            if (Date.now() > takeoverGrace) {
                await updateJob(prefix, jobId, {
                    status: 'failed',
                    phase: 'failed',
                    error: 'The component updater did not take over the job.',
                    finishedAt: new Date().toISOString()
                }).catch(() => {});
                return await readJob(prefix, jobId).catch(() => last);
            }
            deadSince = null;
        } else if (!isAlive(pid)) {
            deadSince ??= Date.now();
            if (Date.now() - deadSince > 3000) {
                await updateJob(prefix, jobId, {
                    status: 'failed',
                    phase: 'failed',
                    error: `The component updater process ${pid} exited without a terminal status.`,
                    finishedAt: new Date().toISOString()
                }).catch(() => {});
                return await readJob(prefix, jobId).catch(() => last);
            }
        } else {
            deadSince = null;
            takeoverGrace = Date.now() + 20000;
        }
        await delay(500);
    }
    await updateJob(prefix, jobId, {
        status: 'failed',
        phase: 'failed',
        error: `Timed out waiting for the component updater after ${Math.round(timeoutMilliseconds / 1000)} seconds.`,
        finishedAt: new Date().toISOString()
    }).catch(() => {});
    return await readJob(prefix, jobId).catch(() => last);
}

/**
 * Names the exact command that resolves a `ready` job. The operator CLI restarts the service, and
 * that restart resolves the pending transaction. A caller without an operator command, such as the
 * internal updater of the Web UI, uses the internal helper form.
 */
function readyRestartHint(job, { operatorCommand = true } = {}) {
    return operatorCommand ? 'arkcode restart' : `arkcode __switch --job ${job.jobId}`;
}

function printJobResult(prefix, job, options = {}) {
    if (!job) {
        process.stderr.write('arkcode: the component update job disappeared.\n');
        return 1;
    }
    process.stdout.write(`job         ${job.jobId}\n`);
    process.stdout.write(`status      ${job.status}\n`);
    process.stdout.write(`phase       ${job.phase}\n`);
    if (job.targetVersion) {
        process.stdout.write(`target      ${job.targetVersion}\n`);
    }
    if (job.error) {
        process.stderr.write(`arkcode: ${job.error}\n`);
    }
    const log = job.logPath ?? job.log ?? jobLogPath(prefix, job.jobId);
    const tail = readLogTailFrom(log, 60);
    if (tail.text) {
        process.stdout.write(`\nUpdate log (${log}):\n${tail.text}\n`);
    } else {
        process.stdout.write(`\nUpdate log: ${log}\n`);
    }
    if (job.status === 'ready') {
        process.stdout.write(`\nThe staged release waits for its restart: ${readyRestartHint(job, options)}\n`);
    }
    return SUCCESS_JOB_STATUSES.has(job.status) ? 0 : 1;
}

/**
 * Creates one job and starts its updater. The operator CLI runs the whole update by default, so its
 * updater uses `--until all`; `--no-restart` and the Web UI ask the updater for `--until install`,
 * which ends the job at `ready` with the service still running.
 */
async function createAndRunJob(context, options) {
    const prefix = requireInstalledContext(context);
    const registry = await readComponents(prefix);
    if (options.action === 'rollback' && !options.to) {
        const entry = registry.components[options.component];
        if (!entry.previous) {
            fail(`The registry has no previous ${options.component} release to roll back to.`);
        }
    }
    const job = await createJob(prefix, {
        component: options.component,
        action: options.action,
        targetVersion: options.to ?? null
    });
    if (options.allowPrerelease) {
        await updateJob(prefix, job.jobId, { allowPrerelease: true });
    }
    mkdirSync(dirname(jobLogPath(prefix, job.jobId)), { recursive: true });
    let pid;
    try {
        pid = spawnUpdater(prefix, job.jobId, options.noRestart ? 'install' : 'all');
    } catch (error) {
        await updateJob(prefix, job.jobId, {
            status: 'failed',
            phase: 'failed',
            error: error.message,
            finishedAt: new Date().toISOString()
        }).catch(() => {});
        fail(error.message);
    }
    process.stdout.write(`jobId       ${job.jobId}\n`);
    process.stdout.write(`logPath     ${jobLogPath(prefix, job.jobId)}\n`);
    process.stdout.write(`component   ${options.component}\n`);
    process.stdout.write(`action      ${options.action}\n`);
    process.stdout.write(`target      ${options.to ?? 'automatic'}\n`);
    process.stdout.write(`updaterPid  ${pid}\n`);
    process.stdout.write(`restart     ${options.noRestart ? 'deferred' : 'included'}\n`);
    if (!options.wait) {
        return 0;
    }
    const finished = await waitForJob(prefix, job.jobId);
    return printJobResult(prefix, finished, { operatorCommand: true });
}

/**
 * Cancels a staged agent-service update. The registry drops `pending`, the job becomes `cancelled`,
 * and the running service keeps the release that it already serves.
 */
async function runCancelCommand(context, options) {
    const prefix = requireInstalledContext(context);
    const registry = await readComponents(prefix);
    const pending = registry.pending;
    if (!pending) {
        fail(`No pending component transaction exists in ${registryPath(prefix)}; nothing waits for a restart.`);
    }
    if (pending.component !== 'agent-service') {
        fail(`The pending transaction belongs to ${pending.component} (job ${pending.jobId}); only a staged agent service update waits for a restart.`);
    }
    if (options.job && options.job !== pending.jobId) {
        fail(`The pending transaction belongs to job ${pending.jobId}, and ${options.job} was requested.`);
    }
    const job = await readJob(prefix, pending.jobId).catch(() => null);
    if (!job) {
        fail(`Cannot read job ${pending.jobId}; the pending transaction was kept.`);
    }
    if (job.status !== 'ready') {
        fail(`Job ${pending.jobId} is ${job.status}, and only a ready job can be cancelled. The pending transaction was kept.`);
    }
    await clearPending(prefix);
    const message = `Cancelled the staged agent service ${pending.targetVersion}; the service keeps running ${pending.rollbackVersion}.`;
    await finishJob(prefix, pending.jobId, 'cancelled', 'cancelled', { message, restartRequired: false });
    process.stdout.write(`job         ${pending.jobId}\n`);
    process.stdout.write('status      cancelled\n');
    process.stdout.write(`target      ${pending.targetVersion}\n`);
    process.stdout.write(`running     ${pending.rollbackVersion}\n`);
    process.stdout.write(`${message}\n`);
    return 0;
}

async function runUpdateCommand(context, argumentsList) {
    const options = parseComponentActionArguments('update', argumentsList);
    if (options.check) {
        return await checkComponentUpdate(context, options);
    }
    if (options.cancel) {
        return await runCancelCommand(context, options);
    }
    return await createAndRunJob(context, options);
}

async function runRollbackCommand(context, argumentsList) {
    const options = parseComponentActionArguments('rollback', argumentsList);
    requireInstalledContext(context);
    return await createAndRunJob(context, options);
}

function parseUpdaterArguments(argumentsList) {
    let jobId = null;
    let until = 'install';
    for (let index = 0; index < argumentsList.length; index += 1) {
        const argument = argumentsList[index];
        if (argument === '--until' || argument.startsWith('--until=')) {
            const value = argument === '--until' ? argumentsList[index + 1] : argument.slice('--until='.length);
            if (argument === '--until') {
                index += 1;
            }
            if (value !== 'install' && value !== 'all') {
                fail('__update --until needs install or all.');
            }
            until = value;
            continue;
        }
        if (argument === '--job' || argument.startsWith('--job=')) {
            const value = argument === '--job' ? argumentsList[index + 1] : argument.slice('--job='.length);
            if (argument === '--job') {
                index += 1;
            }
            if (value === undefined || value.length === 0 || value.startsWith('--')) {
                fail('__update --job needs a job id.');
            }
            jobId = value;
            continue;
        }
        fail(`__update does not take ${argument}. Usage: arkcode __update --job <jobId> [--until install|all]`);
    }
    if (!jobId) {
        fail('Usage: arkcode __update --job <jobId> [--until install|all]');
    }
    return { jobId, until };
}

function parseSwitchArguments(argumentsList) {
    let jobId = null;
    for (let index = 0; index < argumentsList.length; index += 1) {
        const argument = argumentsList[index];
        if (argument === '--job' || argument.startsWith('--job=')) {
            const value = argument === '--job' ? argumentsList[index + 1] : argument.slice('--job='.length);
            if (argument === '--job') {
                index += 1;
            }
            if (value === undefined || value.length === 0 || value.startsWith('--')) {
                fail('__switch --job needs a job id.');
            }
            jobId = value;
            continue;
        }
        fail(`__switch does not take ${argument}. Usage: arkcode __switch --job <jobId>`);
    }
    if (!jobId) {
        fail('Usage: arkcode __switch --job <jobId>');
    }
    return { jobId };
}

/**
 * Runs the detached restart of one ready job: it takes the restart lock, records the takeover for
 * the running service, switches to the pending release, and commits, rolls back or keeps pending.
 */
async function runSwitch(jobId) {
    const context = await loadContext();
    if (!context.installed) {
        process.stderr.write('arkcode: Ark Code restarts require an installed release.\n');
        return 1;
    }
    const prefix = context.prefix;
    let job;
    try {
        job = await readJob(prefix, jobId);
    } catch (error) {
        process.stderr.write(`arkcode: cannot read update job ${jobId}: ${error.message}\n`);
        return 1;
    }
    try {
        await acquireRestartLock(prefix, { jobId, pid: process.pid });
    } catch (error) {
        process.stderr.write(`arkcode: ${error.message}\n`);
        return 1;
    }
    const takeoverPath = restartTakeoverPath(prefix);
    const log = jobLogger(prefix, jobId);
    try {
        await atomicJson(takeoverPath, {
            jobId,
            helperPid: process.pid,
            targetVersion: job.targetVersion ?? null,
            startedAt: new Date().toISOString()
        });
        await log(`The restart helper ${process.pid} recorded its takeover in ${takeoverPath}.`);
        const targetLabel = job.component === 'ide'
            ? `Ark Code IDE ${job.targetVersion ?? 'the staged release'}`
            : `agent service ${job.targetVersion ?? 'the staged release'}`;
        await setJobPhase(prefix, jobId, 'switching', {
            status: 'running',
            restartRequired: false,
            pid: process.pid,
            log: jobLogPath(prefix, jobId),
            logPath: jobLogPath(prefix, jobId),
            message: `Restarting into ${targetLabel}.`
        });
        context.registry = await readComponents(prefix);
        const pending = context.registry.pending;
        if (job.component === 'ide') {
            if (!pending || pending.component !== 'ide') {
                const message = `No pending Ark Code IDE release exists in ${registryPath(prefix)} for job ${jobId}; the IDE keeps running.`;
                await finishJob(prefix, jobId, 'failed', 'failed', { message });
                await log(message);
                return 1;
            }
            const result = await switchPendingIde(context, { jobId, pending, log });
            if (SUCCESS_JOB_STATUSES.has(result.status)) {
                await pruneAfterComponentChange(prefix, log);
            }
            return SUCCESS_JOB_STATUSES.has(result.status) ? 0 : 1;
        }
        if (!pending || pending.component !== 'agent-service') {
            const message = `No pending agent service release exists in ${registryPath(prefix)} for job ${jobId}; the service keeps running.`;
            await finishJob(prefix, jobId, 'failed', 'failed', { message });
            await log(message);
            return 1;
        }
        const result = await switchPendingService(context, { jobId, pending, log });
        if (SUCCESS_JOB_STATUSES.has(result.status)) {
            await pruneAfterComponentChange(prefix, log);
        }
        return SUCCESS_JOB_STATUSES.has(result.status) ? 0 : 1;
    } catch (error) {
        const message = `The restart helper failed: ${error.message}. The log is ${jobLogPath(prefix, jobId)}.`;
        await log(message).catch(() => {});
        await finishJob(prefix, jobId, 'failed', 'failed', { message, error: error.message }).catch(() => {});
        return 1;
    } finally {
        await rm(takeoverPath, { force: true }).catch(() => {});
        await releaseRestartLock(prefix, jobId).catch(() => {});
    }
}

function parseInstallArguments(argumentsList) {
    let prefix = null;
    for (let index = 0; index < argumentsList.length; index += 1) {
        const argument = argumentsList[index];
        if (argument === '--prefix' || argument.startsWith('--prefix=')) {
            const value = argument === '--prefix' ? argumentsList[index + 1] : argument.slice('--prefix='.length);
            if (argument === '--prefix') {
                index += 1;
            }
            if (value === undefined || value.length === 0 || value.startsWith('--')) {
                fail('install --prefix needs a path.');
            }
            prefix = value;
            continue;
        }
        fail(`install does not take ${argument}. Usage: arkcode install [--prefix <path>]`);
    }
    return { prefix };
}

function isSourceCheckout() {
    return existsSync(servicePackagePath) && existsSync(webPackagePath) && existsSync(join(appRoot, 'bin', 'platform.mjs'));
}

function readServicePiCoreVersion() {
    const installedPath = join(serviceDir, 'node_modules', '@earendil-works', 'pi-coding-agent', 'package.json');
    if (existsSync(installedPath)) {
        return readPackageVersion(installedPath);
    }
    return readDependencyVersion(servicePackagePath, '@earendil-works/pi-coding-agent');
}

function manifestMatches(existing, expected) {
    return existing?.schemaVersion === expected.schemaVersion
        && existing?.component === expected.component
        && existing?.version === expected.version
        && existing?.platform === expected.platform
        && existing?.architecture === expected.architecture
        && JSON.stringify(existing?.provides ?? {}) === JSON.stringify(expected.provides ?? {});
}

async function stageComponentRelease({ prefix, directory, manifest, stage, writeManifest }) {
    const existing = lstatSync(directory, { throwIfNoEntry: false });
    if (existing) {
        if (!existing.isDirectory()) {
            throw new Error(`Expected a release directory at ${directory}.`);
        }
        if (manifest.component === 'agent-service') {
            assertStandaloneService(prefix, directory);
        }
        if (!manifestMatches(await readManifest(directory), manifest)) {
            throw new Error(`Refusing to overwrite ${directory}: its RELEASE.json does not match ${manifest.component} ${manifest.version}.`);
        }
        await checkRequiredFiles(manifest.component, directory);
        return { directory, reused: true };
    }

    mkdirSync(dirname(directory), { recursive: true });
    const staging = mkdtempSync(join(dirname(directory), `.install-${manifest.component}-`));
    try {
        await stage(staging);
        await writeManifest(staging, manifest);
        await checkRequiredFiles(manifest.component, staging);
        renameSync(staging, directory);
    } catch (error) {
        // Keep failed staging outside releases, under the prefix's temporary retention policy.
        try {
            const temporary = join(prefix, '.tmp');
            mkdirSync(temporary, { recursive: true });
            renameSync(staging, join(temporary, basename(staging)));
        } catch (moveError) {
            process.stderr.write(`arkcode: cannot move failed staging directory ${staging}: ${moveError.message}\n`);
        }
        throw error;
    }
    return { directory, reused: false };
}

// readComponents tolerates damaged registries for readers. An installer must preserve the original.
async function readInstallRegistry(prefix) {
    const path = registryPath(prefix);
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info) {
        return null;
    }
    if (!info.isFile()) {
        throw new Error(`Expected a regular registry file at ${path}.`);
    }
    const registry = validateRegistry(await readJson(path), prefix);
    if (registry.pending) {
        throw new Error(`Finish pending update ${registry.pending.jobId} before installing into ${prefix}.`);
    }
    return registry;
}

function recordInstalledRelease(registry, manifest, directory, now) {
    const entry = registry.components[manifest.component];
    if (entry.version === manifest.version && entry.current && relative(entry.current, directory) === '') {
        return;
    }
    entry.previous = entry.current ?? null;
    entry.current = directory;
    entry.version = manifest.version;
    entry.serviceApi = manifest.provides.serviceApi ?? null;
    entry.installedAt = now;
    entry.failed = null;
}

async function installComponents(argumentsList) {
    const { prefix: requestedPrefix } = parseInstallArguments(argumentsList);
    if (!isSourceCheckout()) {
        fail('arkcode install must run from a source checkout with app/packages/agent-service and app/packages/agents-web.');
    }
    if (!existsSync(componentReleaseScript)) {
        fail(`Component release helper not found at ${componentReleaseScript}.`);
    }
    if (!existsSync(ideLauncherScript)) {
        fail(`The IDE launcher is missing at ${ideLauncherScript}. Restore app/bin/arkcode-ide.mjs before running arkcode install.`);
    }
    const prefix = resolve(requestedPrefix ?? await resolvePrefix({ env: process.env, home }));
    if (existsSync(prefix) && !statSync(prefix).isDirectory()) {
        fail(`The install prefix is not a directory: ${prefix}`);
    }
    if (!existsSync(serviceEntry)) {
        fail(`Service build not found at ${serviceEntry}. Run: ${sourceCli} build`);
    }
    if (!existsSync(join(webDir, 'index.html'))) {
        fail(`Web build not found at ${join(webDir, 'index.html')}. Run: ${sourceCli} build`);
    }
    const { writeManifest, gitState, agentServiceRange } = await import(pathToFileURL(componentReleaseScript).href);
    const serviceVersion = readPackageVersion(servicePackagePath);
    const webVersion = readPackageVersion(webPackagePath);
    try {
        validateVersion(serviceVersion);
        validateVersion(webVersion);
    } catch (error) {
        fail(`Cannot install component versions: ${error.message}`);
    }
    const triple = platformTriple(process.platform, process.arch);
    const builtAt = new Date().toISOString();
    const git = gitState(appRoot);
    const sourceDirty = typeof git?.dirty === 'boolean' ? git.dirty : true;
    const serviceManifest = {
        schemaVersion: SCHEMA_VERSION,
        component: 'agent-service',
        version: serviceVersion,
        builtAt,
        platform: triple.platform,
        architecture: triple.architecture,
        provides: { serviceApi: 1 },
        requires: {},
        piCoreVersion: readServicePiCoreVersion(),
        sourceCommit: git?.commit ?? 'unknown',
        sourceDirty,
    };
    const webManifest = {
        schemaVersion: SCHEMA_VERSION,
        component: 'agent-web',
        version: webVersion,
        builtAt,
        platform: 'any',
        architecture: 'any',
        provides: {},
        requires: { serviceApi: [1], agentService: agentServiceRange(serviceVersion) },
    };
    const lock = await platformAcquireLock(prefix, { component: 'agent-service' });
    try {
        await acquireRestartLock(prefix, lock);
        try {
            await installReleases(prefix, serviceManifest, webManifest, writeManifest);
        } finally {
            await releaseRestartLock(prefix, lock.jobId);
        }
    } finally {
        await releaseLock(prefix, lock.jobId);
    }
}

async function installReleases(prefix, serviceManifest, webManifest, writeManifest) {
    const original = await readInstallRegistry(prefix);
    const serviceVersion = serviceManifest.version;
    const webVersion = webManifest.version;
    const sourceSkills = join(appRoot, 'skills');
    const serviceRelease = componentReleaseDir(prefix, 'agent-service', serviceVersion);
    const serviceResult = await stageComponentRelease({
        prefix,
        directory: serviceRelease,
        manifest: serviceManifest,
        writeManifest,
        stage: async staging => {
            const { stageServiceDependencies } = await import('../scripts/build-release.mjs');
            cpSync(join(serviceDir, 'dist'), join(staging, 'dist'), { recursive: true });
            copyFileSync(servicePackagePath, join(staging, 'package.json'));
            mkdirSync(join(staging, 'scripts'));
            copyFileSync(setupScript, join(staging, 'scripts', 'setup.mjs'));
            if (existsSync(sourceSkills)) {
                cpSync(sourceSkills, join(staging, 'skills'), { recursive: true });
            }
            await stageServiceDependencies(staging);
        },
    });
    const webRelease = componentReleaseDir(prefix, 'agent-web', webVersion);
    const webResult = await stageComponentRelease({
        prefix,
        directory: webRelease,
        manifest: webManifest,
        writeManifest,
        stage: staging => cpSync(webDir, staging, { recursive: true }),
    });
    if (JSON.stringify(await readInstallRegistry(prefix)) !== JSON.stringify(original)) {
        throw new Error(`The registry changed during installation: ${registryPath(prefix)}. Retry the installation.`);
    }
    const prefixBin = join(prefix, 'bin');
    mkdirSync(prefixBin, { recursive: true });
    const cliTarget = join(prefixBin, 'arkcode.mjs');
    const platformTarget = join(prefixBin, 'platform.mjs');
    const ideTarget = join(prefixBin, 'arkcode-ide.mjs');
    copyFileSync(realpathSync(fileURLToPath(import.meta.url)), cliTarget);
    copyFileSync(fileURLToPath(new URL('./platform.mjs', import.meta.url)), platformTarget);
    copyFileSync(ideLauncherScript, ideTarget);
    const arkcodeWrapper = await writeCommandWrapper({ directory: prefixBin, name: 'arkcode', target: cliTarget });
    const ideWrapper = await writeCommandWrapper({ directory: prefixBin, name: 'arkcode-ide', target: ideTarget });
    const registry = original ?? emptyComponents(prefix);
    const now = new Date().toISOString();
    recordInstalledRelease(registry, serviceManifest, serviceRelease, now);
    recordInstalledRelease(registry, webManifest, webRelease, now);
    await writeComponents(prefix, registry);
    await writeInstallRecord(home, { servicePrefix: prefix, writtenBy: 'arkcode install' });
    const files = [cliTarget, platformTarget, ideTarget, arkcodeWrapper, ideWrapper, registryPath(prefix), installRecordPath(home)];
    if (!serviceResult.reused) {
        files.push(join(serviceRelease, 'scripts', 'setup.mjs'), join(serviceRelease, 'RELEASE.json'));
        if (existsSync(join(serviceRelease, 'skills'))) {
            files.push(join(serviceRelease, 'skills'));
        }
    }
    if (!webResult.reused) {
        files.push(join(webRelease, 'RELEASE.json'));
    }
    const lines = [
        'Ark Code components installed.',
        `prefix         ${prefix}`,
        `agent-service  ${serviceVersion}  ${serviceRelease}${serviceResult.reused ? ' (reused)' : ''}`,
        `agent-web      ${webVersion}  ${webRelease}${webResult.reused ? ' (reused)' : ''}`,
        'files',
        ...files.map(file => `  ${file}`),
    ];
    process.stdout.write(`${lines.join('\n')}\n`);
}

function parseReleaseArguments(argumentsList) {
    let component = null;
    let from = null;
    let feed = null;
    let notes = null;
    let noInject = false;
    for (let index = 0; index < argumentsList.length; index += 1) {
        const argument = argumentsList[index];
        if (argument === '--no-publish') {
            continue;
        }
        if (argument === '--no-inject') {
            noInject = true;
            continue;
        }
        if (argument === '--publish') {
            fail('release does not publish any more. Run npm run release:prepare and then npm run release:publish for a formal agent release.');
        }
        if (argument === '--from' || argument.startsWith('--from=')) {
            const value = argument === '--from' ? argumentsList[index + 1] : argument.slice('--from='.length);
            if (argument === '--from') {
                index += 1;
            }
            if (value === undefined || value.length === 0 || value.startsWith('--')) {
                fail('release --from needs a release directory.');
            }
            from = value;
            continue;
        }
        if (argument === '--feed' || argument.startsWith('--feed=')) {
            const value = argument === '--feed' ? argumentsList[index + 1] : argument.slice('--feed='.length);
            if (argument === '--feed') {
                index += 1;
            }
            if (value === undefined || value.length === 0 || value.startsWith('--')) {
                fail('release --feed needs a directory.');
            }
            feed = value;
            continue;
        }
        if (argument === '--notes' || argument.startsWith('--notes=')) {
            const value = argument === '--notes' ? argumentsList[index + 1] : argument.slice('--notes='.length);
            if (argument === '--notes') {
                index += 1;
            }
            if (value === undefined || value.length === 0) {
                fail('release --notes needs text.');
            }
            notes = value;
            continue;
        }
        if (argument.startsWith('--')) {
            fail(`release does not take ${argument}. Usage: arkcode release <service|web|ide> [--from <releaseDir>] [--no-publish] [--no-inject] [--feed <dir>] [--notes <text>]`);
        }
        if (component) {
            fail(`release expects one component of service, web or ide, and got ${JSON.stringify(argument)}.`);
        }
        if (!['service', 'web', 'ide'].includes(argument)) {
            fail(`release expects one component of service, web or ide, and got ${JSON.stringify(argument)}.`);
        }
        component = argument;
    }
    if (!component) {
        fail('Usage: arkcode release <service|web|ide> [--from <releaseDir>] [--no-publish] [--no-inject] [--feed <dir>] [--notes <text>]');
    }
    return { component, from, feed, notes, noInject };
}

async function installedPrefixContaining(component) {
    let prefix;
    try {
        prefix = await resolveCliPrefix();
    } catch {
        return null;
    }
    const path = registryPath(prefix);
    if (!existsSync(path)) {
        return null;
    }
    let raw;
    try {
        raw = JSON.parse(readFileSync(path, 'utf8'));
    } catch {
        return null;
    }
    if (!raw || typeof raw !== 'object' || !raw.components || typeof raw.components !== 'object' || Array.isArray(raw.components)) {
        return null;
    }
    if (!Object.prototype.hasOwnProperty.call(raw.components, component)) {
        return null;
    }
    return prefix;
}

function parseInjectArguments(argumentsList) {
    let token = null;
    let from = null;
    let version = null;
    let prefix = null;
    for (let index = 0; index < argumentsList.length; index += 1) {
        const argument = argumentsList[index];
        if (argument === '--from' || argument.startsWith('--from=')) {
            const value = argument === '--from' ? argumentsList[index + 1] : argument.slice('--from='.length);
            if (argument === '--from') {
                index += 1;
            }
            if (value === undefined || value.length === 0 || value.startsWith('--')) {
                fail('inject --from needs a release feed directory.');
            }
            from = value;
            continue;
        }
        if (argument === '--version' || argument.startsWith('--version=')) {
            const value = argument === '--version' ? argumentsList[index + 1] : argument.slice('--version='.length);
            if (argument === '--version') {
                index += 1;
            }
            if (value === undefined || value.length === 0 || value.startsWith('--')) {
                fail('inject --version needs a version.');
            }
            version = value;
            continue;
        }
        if (argument === '--prefix' || argument.startsWith('--prefix=')) {
            const value = argument === '--prefix' ? argumentsList[index + 1] : argument.slice('--prefix='.length);
            if (argument === '--prefix') {
                index += 1;
            }
            if (value === undefined || value.length === 0 || value.startsWith('--')) {
                fail('inject --prefix needs a path.');
            }
            prefix = value;
            continue;
        }
        if (argument.startsWith('--')) {
            fail(`inject does not take ${argument}. Usage: arkcode inject <service|web|ide> --from <feed-dir> [--version <version>] [--prefix <path>]`);
        }
        if (token) {
            fail(`inject expects one component of service, web or ide, and got ${JSON.stringify(argument)}.`);
        }
        token = argument;
    }
    if (!token) {
        fail('Usage: arkcode inject <service|web|ide> --from <feed-dir> [--version <version>] [--prefix <path>]');
    }
    const components = { service: 'agent-service', web: 'agent-web', ide: 'ide' };
    const component = components[token];
    if (!component) {
        fail(`inject expects service, web or ide, and got ${JSON.stringify(token)}.`);
    }
    if (!from) {
        fail('inject --from needs a release feed directory.');
    }
    if (version) {
        try {
            validateVersion(version);
        } catch (error) {
            fail(error.message);
        }
    }
    return { component, from: resolve(from), version, prefix };
}

async function runInjectCommand(context, argumentsList) {
    const options = parseInjectArguments(argumentsList);
    let prefix;
    if (options.prefix) {
        prefix = resolve(options.prefix);
    } else if (context?.installed) {
        prefix = context.prefix;
    } else {
        try {
            prefix = await resolvePrefix({ env: process.env, home });
        } catch (error) {
            throw new Error(`Cannot resolve the install prefix: ${error.message}`);
        }
    }
    if (!existsSync(registryPath(prefix))) {
        throw new Error(`inject requires an installed prefix with ${registryPath(prefix)}.`);
    }
    let version = options.version;
    if (!version) {
        const componentDirectory = join(options.from, options.component);
        let entries;
        try {
            entries = readdirSync(componentDirectory, { withFileTypes: true }).filter(entry => entry.isDirectory());
        } catch (error) {
            throw new Error(`Cannot read ${componentDirectory}: ${error.message}`);
        }
        if (entries.length !== 1) {
            throw new Error(`inject --version is required when ${componentDirectory} does not hold exactly one version directory.`);
        }
        version = entries[0].name;
        validateVersion(version);
    }
    const sourceDirectory = join(options.from, options.component, version);
    const result = await injectReleaseDirectory({ prefix, component: options.component, version, sourceDirectory });
    const lines = [
        `injected   ${version} into ${result.feed}`,
        `component  ${options.component}`,
        `directory  ${result.versionDirectory}`,
        `index      ${result.index}`
    ];
    process.stdout.write(`${lines.join('\n')}\n`);
    return 0;
}

async function runReleaseCommand(argumentsList) {
    const options = parseReleaseArguments(argumentsList);
    if (!existsSync(appPackagePath) || !existsSync(servicePackagePath) || !existsSync(webPackagePath) || !existsSync(componentReleaseScript)) {
        fail('arkcode release requires a source checkout with app/package.json, packages/agent-service and packages/agents-web.');
    }
    const feed = options.feed ? resolve(options.feed) : null;
    const { releaseComponent } = await import(pathToFileURL(componentReleaseScript).href);
    const result = await releaseComponent({
        appRoot,
        component: options.component,
        from: options.from ? resolve(options.from) : null,
        feed,
        publish: false,
        notes: options.notes,
        build: async (script) => runNpmScript(script)
    });
    let injected = null;
    if (!options.noInject) {
        const installedPrefix = await installedPrefixContaining(result.component);
        if (installedPrefix) {
            await injectReleaseDirectory({
                prefix: installedPrefix,
                component: result.component,
                version: result.version,
                sourceDirectory: result.artifactDirectory
            });
            injected = `injected   ${result.version} into ${installedPrefix}/feed`;
        }
    }
    const lines = [
        `released ${result.component} ${result.version}`,
        `source     ${result.source}${result.built ? ' (built)' : ''}`,
        `archive    ${result.archive}`,
        `size       ${result.size} bytes`,
        `sha256     ${result.sha256}`,
        `index      ${result.index}`,
        `tag        ${result.tag} (metadata only; formal releases use npm run release:prepare and npm run release:publish)`,
        `release    ${result.title} (metadata only; no GitHub Release is created)`
    ];
    if (injected) {
        lines.push(injected);
    }
    process.stdout.write(`${lines.join('\n')}\n`);
}

/**
 * Prints the service state. `--json` answers one compact object with the installed version and the
 * pending release; the default output is the longer object that scripts already read.
 */
async function printStatus(context, json = false) {
    const config = readConfig();
    const state = readState();
    const recordedPid = Number(state?.pid);
    const pidAlive = (!sourceMode || matchesSourceState(state, config.port)) && isAlive(recordedPid);
    const statePort = Number(state?.port);
    const recordedPortIsValid = Number.isInteger(statePort) && statePort > 0 && statePort <= 65535;
    const port = pidAlive && recordedPortIsValid ? statePort : config.port;
    const healthy = await checkHealth(port);
    const configured = {
        host: config.host,
        port: config.port,
        config: configPath,
        exists: config.exists,
    };
    if (config.error) {
        configured.error = config.error;
    }
    const status = {
        running: pidAlive || healthy,
        healthy,
        pid: pidAlive ? recordedPid : null,
        url: serviceUrl(port),
        home,
        log: logPath,
        configured,
    };
    if (json) {
        const registry = context.registry;
        const serviceEntry = registry?.components?.['agent-service'];
        const pending = registry?.pending ?? null;
        let previousVersion = null;
        if (serviceEntry?.previous) {
            previousVersion = (await readManifest(serviceEntry.previous).catch(() => null))?.version ?? null;
        }
        let pendingView = null;
        if (pending) {
            const pendingJob = await readJob(context.prefix, pending.jobId).catch(() => null);
            pendingView = {
                jobId: pending.jobId,
                targetVersion: pending.targetVersion ?? null,
                status: pendingJob?.status ?? null,
            };
        }
        const output = {
            version: readVersions(context).service,
            installed: context.installed,
            ...(sourceMode ? { home } : {}),
            url: serviceUrl(port),
            pid: pidAlive ? recordedPid : null,
            healthy,
            previousVersion,
            pending: pendingView,
        };
        process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
        return healthy ? 0 : 1;
    }
    process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
    return healthy ? 0 : 1;
}

function workspacePathKey(path) {
    let absolute = resolve(path);
    try {
        absolute = realpathSync.native(absolute);
    } catch {
        // A missing or inaccessible directory can still have a live registration.
    }
    return isWindows ? absolute.toLowerCase() : absolute;
}

async function runWorkspaceCommand(command, args) {
    const [target] = args;
    if (command === 'workspaces') {
        if (args.length > 1 || (args.length === 1 && target !== '--json')) {
            fail(`Usage: ${lifecycleCli} workspaces [--json]`);
        }
    } else if (args.length !== 1 || !target.trim() || target.startsWith('-')) {
        fail(`Usage: ${lifecycleCli} detach <workspace-id|path>`);
    }

    const context = await loadContext();
    const config = requireConfig();
    const prefix = context.installed ? context.prefix : home;
    const token = readControlToken(prefix);
    if (!token) {
        fail(`Missing control token at ${join(prefix, 'run', 'control.token')}. Check the running service with ${lifecycleCli} status.`);
    }
    const certPath = config.raw.tls?.certPath;
    if (typeof certPath !== 'string' || !certPath.trim()) {
        fail(`Missing tls.certPath in ${configPath}.`);
    }
    const ca = readFileSync(resolve(home, certPath));
    async function request(method, path, expectedStatus, timeout) {
        const response = await requestControl(config, path, token, { method, ca, timeout });
        if (response.error) {
            throw new Error(`Cannot reach the agent service at ${serviceUrl(config.port)}: ${response.error}`);
        }
        if (response.statusCode !== expectedStatus) {
            const detail = response.body?.error || response.body?.message || `expected HTTP ${expectedStatus}`;
            throw new Error(`${method} ${path} returned HTTP ${response.statusCode}: ${detail}`);
        }
        return response.body;
    }

    const body = await request('GET', '/api/workspaces', 200);
    if (!Array.isArray(body?.workspaces)) {
        throw new Error('The agent service returned an invalid workspace list.');
    }
    const workspaces = body.workspaces.map(workspace => {
        const { id, name, path } = workspace ?? {};
        if (typeof id !== 'string' || !id || typeof name !== 'string' || typeof path !== 'string' || !isAbsolute(path)) {
            throw new Error('The agent service returned an invalid workspace entry.');
        }
        return { id, name, path };
    });
    if (command === 'workspaces') {
        if (target === '--json') {
            process.stdout.write(`${JSON.stringify({ workspaces }, null, 2)}\n`);
        } else {
            const rows = workspaces.map(({ id, name, path }) => `${id}\t${name}\t${path}`);
            process.stdout.write(`ID\tNAME\tPATH\n${rows.length ? `${rows.join('\n')}\n` : ''}`);
        }
        return;
    }

    const key = workspacePathKey(target);
    const matches = workspaces.filter(({ id, path }) => id === target || workspacePathKey(path) === key);
    if (matches.length === 0) {
        throw new Error(`No workspace matches ${JSON.stringify(target)}. Run: ${lifecycleCli} workspaces`);
    }
    if (matches.length > 1) {
        throw new Error(`Ambiguous workspace ${JSON.stringify(target)}. Use an ID or absolute path from ${lifecycleCli} workspaces.`);
    }
    const [workspace] = matches;
    await request('DELETE', `/api/workspaces/${encodeURIComponent(workspace.id)}`, 204, 150000);
    process.stdout.write(`Detached workspace ${workspace.id} (${workspace.path}).\n`);
}

function parseStatusArguments(argumentsList) {
    let json = false;
    for (const argument of argumentsList) {
        if (argument === '--json') {
            json = true;
            continue;
        }
        fail(`status does not take ${argument}. Usage: ${lifecycleCli} status [--json]`);
    }
    return { json };
}

function parseLogArguments(argumentsList) {
    let lines = 50;
    let follow = false;
    for (let index = 0; index < argumentsList.length; index += 1) {
        const argument = argumentsList[index];
        if (argument === '--follow') {
            follow = true;
            continue;
        }
        if (argument === '--lines' || argument.startsWith('--lines=')) {
            const value = argument === '--lines' ? argumentsList[index + 1] : argument.slice('--lines='.length);
            if (argument === '--lines') {
                index += 1;
            }
            if (value === undefined || !/^\d+$/.test(value)) {
                fail('logs --lines needs a whole number.');
            }
            lines = Number(value);
            continue;
        }
        fail(`logs does not take ${argument}. Usage: ${lifecycleCli} logs [--lines <n>] [--follow]`);
    }
    return { lines, follow };
}

function parsePruneArguments(argumentsList) {
    let dryRun = false;
    let prefix = null;
    let json = false;
    for (let index = 0; index < argumentsList.length; index += 1) {
        const argument = argumentsList[index];
        if (argument === '--dry-run') {
            dryRun = true;
            continue;
        }
        if (argument === '--json') {
            json = true;
            continue;
        }
        if (argument === '--prefix' || argument.startsWith('--prefix=')) {
            const value = argument === '--prefix' ? argumentsList[index + 1] : argument.slice('--prefix='.length);
            if (argument === '--prefix') {
                index += 1;
            }
            if (value === undefined || value.length === 0 || value.startsWith('--')) {
                fail('prune --prefix needs a path.');
            }
            prefix = value;
            continue;
        }
        fail(`prune does not take ${argument}. Usage: arkcode prune [--dry-run] [--prefix <path>] [--json]`);
    }
    return { dryRun, prefix, json };
}

function formatPruneMegabytes(bytes) {
    return `${(Number(bytes ?? 0) / (1024 * 1024)).toFixed(2)} MB`;
}

function pruneReportLines(report) {
    const marker = report.dryRun ? 'DRY RUN ' : '';
    const lines = [];
    lines.push(`${marker}prefix      ${report.prefix}`);
    lines.push(`${marker}mode        ${report.dryRun ? 'dry-run' : 'applied'}`);
    lines.push(`${marker}releases    removed ${report.removedReleases.length}`);
    for (const entry of report.removedReleases) {
        lines.push(`${marker}  release   ${entry.component} ${entry.version}  ${entry.path}`);
    }
    const feedIndexState = report.feedIndexChanged ? (report.dryRun ? 'would change' : 'changed') : 'unchanged';
    lines.push(`${marker}feed        removed ${report.removedFeedVersions.length}, index ${feedIndexState}`);
    for (const entry of report.removedFeedVersions) {
        lines.push(`${marker}  feed      ${entry.component} ${entry.version}  ${entry.path}`);
    }
    lines.push(`${marker}jobs        removed ${report.removedJobs.length}`);
    for (const entry of report.removedJobs) {
        lines.push(`${marker}  job       ${entry.jobId}  ${entry.path}`);
    }
    lines.push(`${marker}logs        removed ${report.removedLogs.length}, rotated ${report.rotatedLogs.length > 0 ? 'yes' : 'no'}`);
    for (const entry of report.removedLogs) {
        lines.push(`${marker}  log       ${entry.name}  ${entry.path}`);
    }
    for (const entry of report.rotatedLogs) {
        lines.push(`${marker}  rotate    ${entry.from} -> ${entry.to}`);
    }
    lines.push(`${marker}temp        removed ${report.removedTemp.length}`);
    for (const entry of report.removedTemp) {
        lines.push(`${marker}  temp      ${entry.name}  ${entry.path}`);
    }
    lines.push(`${marker}freed       ${formatPruneMegabytes(report.freedBytes)} (estimated)`);
    for (const warning of report.warnings ?? []) {
        lines.push(`${marker}warning     ${warning}`);
    }
    return lines;
}

async function runPruneCommand(context, argumentsList) {
    const options = parsePruneArguments(argumentsList);
    let prefix;
    if (options.prefix) {
        prefix = resolve(options.prefix);
    } else if (context?.installed) {
        prefix = context.prefix;
    } else {
        fail('prune requires an installed prefix with components.json. Pass --prefix <path>.');
    }
    if (!existsSync(prefix) || !statSync(prefix).isDirectory()) {
        fail(`prune prefix does not exist or is not a directory: ${prefix}`);
    }
    if (!existsSync(registryPath(prefix))) {
        fail(`prune requires an installed prefix with ${registryPath(prefix)}.`);
    }
    const report = await pruneInstalledPrefix(prefix, { dryRun: options.dryRun });
    if (options.json) {
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
        process.stdout.write(`${pruneReportLines(report).join('\n')}\n`);
    }
    return 0;
}

async function followLog(initialPosition) {
    let position = initialPosition;
    let identity = null;
    process.on('SIGINT', () => process.exit(0));
    while (true) {
        await delay(300);
        let stats;
        try {
            stats = statSync(logPath);
        } catch (error) {
            if (error.code === 'ENOENT') {
                position = 0;
                identity = null;
                continue;
            }
            throw error;
        }
        if (!stats.isFile()) {
            continue;
        }
        if (identity && (stats.ino !== identity.ino || stats.dev !== identity.dev)) {
            position = 0;
        }
        identity = { ino: stats.ino, dev: stats.dev };
        if (stats.size < position) {
            position = 0;
        }
        if (stats.size === position) {
            continue;
        }
        const length = stats.size - position;
        const buffer = Buffer.alloc(length);
        const file = openSync(logPath, 'r');
        try {
            readSync(file, buffer, 0, length, position);
        } finally {
            closeSync(file);
        }
        position += length;
        process.stdout.write(buffer);
    }
}

async function printLogs(argumentsList) {
    const { lines, follow } = parseLogArguments(argumentsList);
    if (!existsSync(logPath)) {
        process.stderr.write(`arkcode: no log file at ${logPath}. Run: ${lifecycleCli} start\n`);
        if (!follow) {
            return;
        }
    }
    const { text, position } = readLogTail(lines);
    if (text) {
        process.stdout.write(`${text}\n`);
    }
    if (follow) {
        await followLog(position);
    }
}

const cliArguments = process.argv.slice(sourceMode ? 3 : 2);
if (sourceMode) {
    prepareSourceMode(cliArguments[0]);
} else if (cliArguments[0] === 'service' && ['workspaces', 'detach'].includes(cliArguments[1])) {
    cliArguments.shift();
}
const [command, ...forwardedArguments] = cliArguments;

switch (command) {
    case undefined:
    case 'help':
    case '--help':
    case '-h':
        process.stdout.write(helpTextFor(await loadContext().catch(() => null)));
        break;
    case 'start':
        if (forwardedArguments.length > 0) {
            fail('start takes no arguments.');
        }
        await startService(await loadContext());
        break;
    case 'stop':
        if (forwardedArguments.length > 0) {
            fail('stop takes no arguments.');
        }
        await stopService();
        break;
    case 'restart':
        if (forwardedArguments.length > 0) {
            fail('restart takes no arguments.');
        }
        await restartService();
        break;
    case 'service':
        if (forwardedArguments.length !== 1 || forwardedArguments[0] !== 'restart') {
            fail('Usage: arkcode service restart | workspaces [--json] | detach <workspace-id|path>');
        }
        await runBuild(await loadContext());
        await restartService();
        break;
    case 'workspaces':
    case 'detach':
        try {
            await runWorkspaceCommand(command, forwardedArguments);
        } catch (error) {
            fail(`${command} failed: ${error.message}`);
        }
        break;
    case 'status':
        process.exitCode = await printStatus(await loadContext(), parseStatusArguments(forwardedArguments).json);
        break;
    case 'logs':
        await printLogs(forwardedArguments);
        break;
    case 'serve':
        if (forwardedArguments.length > 0) {
            fail('serve takes no arguments.');
        }
        await runServe(await loadContext());
        break;
    case 'setup':
        await runSetup(await loadContext(), forwardedArguments);
        break;
    case 'build':
        if (forwardedArguments.length > 0) {
            fail('build takes no arguments.');
        }
        await runBuild(await loadContext());
        break;
    case 'install':
        try {
            await installComponents(forwardedArguments);
        } catch (error) {
            fail(`install failed: ${error.message}`);
        }
        break;
    case 'components':
        try {
            await printComponents(forwardedArguments);
        } catch (error) {
            fail(`components failed: ${error.message}`);
        }
        break;
    case 'release':
        try {
            await runReleaseCommand(forwardedArguments);
        } catch (error) {
            fail(`release failed: ${error.message}`);
        }
        break;
    case 'inject':
        try {
            process.exitCode = await runInjectCommand(await loadContext(), forwardedArguments);
        } catch (error) {
            fail(`inject failed: ${error.message}`);
        }
        break;
    case 'prune':
        try {
            process.exitCode = await runPruneCommand(await loadContext(), forwardedArguments);
        } catch (error) {
            fail(`prune failed: ${error.message}`);
        }
        break;
    case 'update':
        try {
            process.exitCode = await runUpdateCommand(await loadContext(), forwardedArguments);
        } catch (error) {
            fail(`update failed: ${error.message}`);
        }
        break;
    case 'rollback':
        try {
            process.exitCode = await runRollbackCommand(await loadContext(), forwardedArguments);
        } catch (error) {
            fail(`rollback failed: ${error.message}`);
        }
        break;
    case '__update':
        try {
            const { jobId, until } = parseUpdaterArguments(forwardedArguments);
            process.exitCode = await runUpdater(jobId, until);
        } catch (error) {
            fail(`__update failed: ${error.message}`);
        }
        break;
    case '__switch':
        try {
            const { jobId } = parseSwitchArguments(forwardedArguments);
            process.exitCode = await runSwitch(jobId);
        } catch (error) {
            fail(`__switch failed: ${error.message}`);
        }
        break;
    case 'desktop':
        runDesktop(forwardedArguments);
        break;
    case 'version':
        if (forwardedArguments.length > 0) {
            fail('version takes no arguments.');
        }
        printVersion(await loadContext());
        break;
    default: {
        process.stderr.write(`arkcode: unknown command: ${command}\n\n`);
        process.stderr.write(helpTextFor(await loadContext().catch(() => null)));
        process.exit(1);
    }
}
