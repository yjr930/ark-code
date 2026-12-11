#!/usr/bin/env node
/**
 * Ark Code command line entry point for the agent service.
 *
 * The lifecycle commands manage one service process per ARKCODE_HOME. The state file lives in
 * <home>/run/arkcode.json, the service log lives in <home>/logs/arkcode.log, and the health check
 * targets https://127.0.0.1:<port>/api/health with the self-signed service certificate.
 *
 * `desktop` delegates to the unchanged desktop development launcher at
 * app/scripts/arkcode-dev/arkcode.mjs. The service commands never call the desktop launcher.
 *
 * The script uses Node built-ins only.
 */
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const isWindows = process.platform === 'win32';
const appRoot = dirname(dirname(realpathSync(fileURLToPath(import.meta.url))));
const serviceDir = join(appRoot, 'packages', 'agent-service');
const serviceEntry = join(serviceDir, 'dist', 'index.js');
const servicePackagePath = join(serviceDir, 'package.json');
const setupScript = join(serviceDir, 'scripts', 'setup.mjs');
const desktopScript = join(appRoot, 'scripts', 'arkcode-dev', 'arkcode.mjs');
const appPackagePath = join(appRoot, 'package.json');
const home = resolve(process.env.ARKCODE_HOME || join(homedir(), '.arkcode'));
const configPath = join(home, 'config.json');
const runDir = join(home, 'run');
const statePath = join(runDir, 'arkcode.json');
const logsDir = join(home, 'logs');
const logPath = join(logsDir, 'arkcode.log');
const defaultPort = 8444;
const startTimeoutMs = 30000;

const helpText = `Ark Code agent service

Usage:
  arkcode <command> [options]
  arkcode-agent <command> [options]   (alias)

Commands:
  start                 Start the service in the background and wait for /api/health.
  stop                  Stop the recorded service process tree.
  restart               Stop the service, then start it again.
  status                Print service state as JSON. Exits nonzero when unhealthy.
  logs [--lines <n>]    Print the log tail. --follow streams appended lines.
  serve                 Run the service in the foreground with inherited stdio.
  setup [args...]       Forward to the service setup script.
  build                 Build the Web UI first, then the service.
  desktop <args...>     Delegate to the desktop development launcher.
  version               Print the app, service and pi SDK versions.
  help                  Print this help.

Environment:
  ARKCODE_HOME          Service home directory. Default: ${join(homedir(), '.arkcode')}

Files:
  config                ${configPath}
  state                 ${statePath}
  log                   ${logPath}

Startup errors:
  Missing config        Run: arkcode setup --username <name> --password <password> --workspace <path>
  Missing service build Run: arkcode build
`;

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
    const setupHint = 'Run: arkcode setup --username <name> --password <password> --workspace <path>';
    if (!config.exists) {
        fail(`No configuration at ${configPath}. ${setupHint}`);
    }
    if (config.error) {
        fail(`Cannot read configuration at ${configPath}: ${config.error}. ${setupHint}`);
    }
    return config;
}

function requireServiceBuild() {
    if (!existsSync(serviceEntry)) {
        fail(`Service build not found at ${serviceEntry}. Run: arkcode build`);
    }
}

function serviceUrl(port) {
    return `https://127.0.0.1:${port}`;
}

/** Checks /api/health over HTTPS. The service uses a self-signed certificate. */
function checkHealth(port, timeoutMilliseconds = 2000) {
    return new Promise((resolvePromise) => {
        let settled = false;
        const finish = (value) => {
            if (!settled) {
                settled = true;
                resolvePromise(value);
            }
        };
        const request = https.request({
            host: '127.0.0.1',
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
                try {
                    finish(response.statusCode === 200 && JSON.parse(body).status === 'ok');
                } catch {
                    finish(false);
                }
            });
            response.on('error', () => finish(false));
        });
        request.on('timeout', () => {
            request.destroy();
            finish(false);
        });
        request.on('error', () => finish(false));
        request.end();
    });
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

/** Reads the last lines of the log without loading a large file into memory. */
function readLogTail(lineCount = 40) {
    if (lineCount <= 0 || !existsSync(logPath)) {
        return { text: '', position: existsSync(logPath) ? statSync(logPath).size : 0 };
    }
    const stats = statSync(logPath);
    if (stats.size === 0) {
        return { text: '', position: 0 };
    }
    const maximumBytes = 256 * 1024;
    const start = Math.max(0, stats.size - maximumBytes);
    const buffer = Buffer.alloc(stats.size - start);
    const file = openSync(logPath, 'r');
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

function logTailMessage(lineCount = 30) {
    const { text } = readLogTail(lineCount);
    return text ? `Last log lines:\n${text}\n` : '';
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

async function startService() {
    const config = requireConfig();
    requireServiceBuild();
    const url = serviceUrl(config.port);

    const state = readState();
    const recordedPid = Number(state?.pid);
    const recordedAlive = isAlive(recordedPid);
    const healthy = await checkHealth(config.port);

    if (recordedAlive) {
        if (!healthy) {
            fail(`Recorded process ${recordedPid} is alive but ${url}/api/health is not healthy.\n${logTailMessage(30)}Run: arkcode logs --lines 50`);
        }
        reportStarted({ pid: recordedPid, url, alreadyRunning: true });
        return;
    }
    if (healthy) {
        process.stdout.write(`arkcode is already healthy at ${url}.\n`);
        process.stdout.write(`pid    unknown (no live state file)\nurl    ${url}\nhome   ${home}\nlog    ${logPath}\n`);
        return;
    }
    if (state) {
        removeStateFile();
    }

    mkdirSync(logsDir, { recursive: true });
    const logHandle = openSync(logPath, 'a');
    let child;
    try {
        child = spawn(process.execPath, [serviceEntry], {
            cwd: serviceDir,
            detached: true,
            windowsHide: true,
            stdio: ['ignore', logHandle, logHandle],
            env: { ...process.env, ARKCODE_HOME: home },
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
        command: `${process.execPath} ${serviceEntry}`,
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
    fail(`The service did not become healthy: ${reason}.\n${logTailMessage(30)}${stillAlive ? `The process ${pid} is still running. Run: arkcode logs --follow\n` : ''}`);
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

async function stopService() {
    const state = readState();
    if (!state) {
        const config = readConfig();
        if (await checkHealth(config.port)) {
            process.stdout.write(`arkcode is healthy at ${serviceUrl(config.port)} but has no state file at ${statePath}.\n`);
        } else {
            process.stdout.write('arkcode is already stopped.\n');
        }
        return;
    }

    const pid = Number(state.pid);
    if (!Number.isInteger(pid) || pid <= 1) {
        fail(`State file ${statePath} has an invalid pid: ${state.pid}`);
    }
    if (!isAlive(pid)) {
        removeStateFile();
        process.stdout.write(`arkcode is already stopped. Removed stale state file ${statePath}.\n`);
        return;
    }

    process.stdout.write(`Stopping arkcode (pid ${pid})...\n`);
    if (isWindows) {
        const result = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { encoding: 'utf8' });
        if (result.error) {
            fail(`taskkill failed: ${result.error.message}`);
        }
        await waitForExit(pid, 5000);
    } else {
        signalProcessGroup(pid, 'SIGTERM');
        const terminated = await waitForExit(pid, 5000);
        if (!terminated) {
            signalProcessGroup(pid, 'SIGKILL');
            await waitForExit(pid, 2000);
        }
    }

    if (isAlive(pid)) {
        fail(`Process ${pid} is still running. State file ${statePath} was kept. ${logTailMessage(20)}`);
    }
    removeStateFile();
    process.stdout.write(`arkcode stopped (pid ${pid}).\n`);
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

async function runBuild() {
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
    process.stdout.write('arkcode build finished.\n');
}

async function runServe() {
    const config = requireConfig();
    requireServiceBuild();
    process.stderr.write(`arkcode serve: ${serviceUrl(config.port)} (foreground, not recorded in ${statePath})\n`);
    const child = spawn(process.execPath, [serviceEntry], {
        cwd: serviceDir,
        stdio: 'inherit',
        env: { ...process.env, ARKCODE_HOME: home },
    });
    const code = await new Promise((resolvePromise) => {
        child.once('error', (error) => {
            process.stderr.write(`arkcode: failed to start the service: ${error.message}\n`);
            resolvePromise(1);
        });
        child.once('exit', (exitCode, signal) => {
            resolvePromise(exitCode ?? (signal ? 1 : 0));
        });
    });
    process.exit(code);
}

function runSetup(forwardedArguments) {
    if (!existsSync(setupScript)) {
        fail(`Setup script not found at ${setupScript}.`);
    }
    const result = spawnSync(process.execPath, [setupScript, ...forwardedArguments], {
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

function printVersion() {
    const rows = [
        ['app', readPackageVersion(appPackagePath)],
        ['service', readPackageVersion(servicePackagePath)],
        ['pi SDK', readPiSdkVersion()],
    ];
    const width = Math.max(...rows.map(([label]) => label.length));
    process.stdout.write(`${rows.map(([label, version]) => `${label.padEnd(width)}  ${version}`).join('\n')}\n`);
}

async function printStatus() {
    const config = readConfig();
    const state = readState();
    const recordedPid = Number(state?.pid);
    const pidAlive = isAlive(recordedPid);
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
    process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
    process.exit(healthy ? 0 : 1);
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
        fail(`logs does not take ${argument}. Usage: arkcode logs [--lines <n>] [--follow]`);
    }
    return { lines, follow };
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
        process.stderr.write(`arkcode: no log file at ${logPath}. Run: arkcode start\n`);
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

const [command, ...forwardedArguments] = process.argv.slice(2);

switch (command) {
    case undefined:
    case 'help':
    case '--help':
    case '-h':
        process.stdout.write(helpText);
        break;
    case 'start':
        if (forwardedArguments.length > 0) {
            fail('start takes no arguments.');
        }
        await startService();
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
        await stopService();
        await startService();
        break;
    case 'status':
        if (forwardedArguments.length > 0) {
            fail('status takes no arguments.');
        }
        await printStatus();
        break;
    case 'logs':
        await printLogs(forwardedArguments);
        break;
    case 'serve':
        if (forwardedArguments.length > 0) {
            fail('serve takes no arguments.');
        }
        await runServe();
        break;
    case 'setup':
        runSetup(forwardedArguments);
        break;
    case 'build':
        if (forwardedArguments.length > 0) {
            fail('build takes no arguments.');
        }
        await runBuild();
        break;
    case 'desktop':
        runDesktop(forwardedArguments);
        break;
    case 'version':
        if (forwardedArguments.length > 0) {
            fail('version takes no arguments.');
        }
        printVersion();
        break;
    default:
        process.stderr.write(`arkcode: unknown command: ${command}\n\n`);
        process.stderr.write(helpText);
        process.exit(1);
}
