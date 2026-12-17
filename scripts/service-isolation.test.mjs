import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { get } from 'node:https';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { dirname, join, sep } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const app = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const checkout = join(app, 'packages', 'agent-service');
const cli = 'bin/arkcode.mjs';
const host = '127.0.0.1';
const json = path => JSON.parse(readFileSync(path, 'utf8'));
const missing = path => assert.equal(lstatSync(path, { throwIfNoEntry: false }), undefined, path);
const node = (env, args, cwd = app) => execFileSync(process.execPath, args, { cwd, env, encoding: 'utf8', windowsHide: true });

function environment(scratch) {
    const env = {
        HOME: scratch, USERPROFILE: scratch, APPDATA: scratch, LOCALAPPDATA: scratch,
        TEMP: scratch, TMP: scratch, TMPDIR: scratch, npm_config_cache: join(scratch, 'npm'),
        ARKCODE_HOME: join(scratch, 'installed-home'), ARKCODE_SOURCE_HOME: join(scratch, 'source-home'),
    };
    for (const key of ['PATH', 'PATHEXT', 'SystemRoot', 'ComSpec', 'WINDIR', 'LANG']) {
        if (process.env[key]) env[key] = process.env[key];
    }
    return env;
}

function install(scratch, env) {
    const prefix = join(scratch, 'prefix');
    const args = [cli, 'install', '--prefix', prefix];
    missing(prefix);
    node(env, args);
    const registry = () => json(join(prefix, 'components.json'));
    const { components } = registry();
    assert.deepEqual(Object.keys(components).sort(), ['agent-service', 'ide']);
    const service = components['agent-service'].current;
    const web = join(service, 'dist', 'agents-web');
    const modules = join(service, 'node_modules');
    assert.equal(json(join(env.ARKCODE_HOME, 'install.json')).servicePrefix, prefix);
    for (const path of [service, web, modules]) {
        assert.ok(path.startsWith(prefix + sep), path);
        assert.equal(realpathSync(path), path);
        assert.ok(lstatSync(path).isDirectory(), path);
    }
    const before = lstatSync(modules, { bigint: true }).ino;
    const output = node(env, args);
    assert.ok(output.includes(`${service} (reused)`), output);
    assert.deepEqual(registry().components, components);
    assert.equal(lstatSync(modules, { bigint: true }).ino, before);
    for (const entry of readdirSync(modules, { recursive: true, withFileTypes: true })) {
        assert.ok(!entry.isSymbolicLink(), join(entry.parentPath, entry.name));
    }

    // Resolve import-only exports from the active release without loading the service entry point.
    const dependencies = json(join(checkout, 'package.json')).dependencies;
    assert.deepEqual(json(join(service, 'package.json')).dependencies, dependencies);
    const names = Object.keys(dependencies);
    const entries = JSON.parse(node(env, ['--input-type=module', '--eval',
        'console.log(JSON.stringify(process.argv.slice(1).map(name => import.meta.resolve(name))))', ...names], service));
    for (const [i, name] of names.entries()) {
        const entry = realpathSync(fileURLToPath(entries[i]));
        assert.ok(entry.startsWith(join(modules, name) + sep) && lstatSync(entry).isFile(), entry);
    }

    // Make an inherited installed Web directory distinguishable from the original build over HTTP.
    const index = join(web, 'index.html');
    assert.equal(realpathSync(index), index);
    assert.equal(lstatSync(index).nlink, 1);
    appendFileSync(index, '\n<!-- scratch installation -->\n');
    return { prefix, service, web };
}

// The installed CLI can clear stale listeners. Check every address on the port, including IPv6.
function listeners(port, env) {
    const options = { env, encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024 };
    const owners = [];
    if (process.platform === 'win32') {
        const output = execFileSync('netstat', ['-ano', '-p', 'TCP'], options);
        for (const line of output.split(/\r?\n/)) {
            const [, address, , state, pid] = line.trim().split(/\s+/);
            if (state === 'LISTENING' && address.endsWith(`:${port}`)) owners.push([address, Number(pid)]);
        }
    } else {
        const output = execFileSync('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-Fpn'], options);
        let pid;
        for (const line of output.split('\n')) {
            if (line.startsWith('p')) pid = Number(line.slice(1));
            if (line.startsWith('n') && line.endsWith(`:${port}`)) owners.push([line.slice(1), pid]);
        }
    }
    return owners;
}

async function checkFreePort(env, requested = 0) {
    const server = createServer().listen(requested, host);
    await once(server, 'listening');
    try {
        const { port } = server.address();
        assert.ok(![8444, 8445, Number(process.env.ARKCODE_SERVICE_PORT)].includes(port));
        assert.deepEqual(listeners(port, env), [[`${host}:${port}`, process.pid]]);
        return port;
    } finally {
        await new Promise(resolve => server.close(resolve));
    }
}

function setup(env, command, port, service, web, installed) {
    const home = installed ? env.ARKCODE_HOME : env.ARKCODE_SOURCE_HOME;
    const workspace = join(home, 'workspace');
    mkdirSync(workspace, { recursive: true });
    node({ ...env, ARKCODE_USERNAME: randomUUID(), ARKCODE_PASSWORD: randomUUID() },
        [...command, 'setup', '--host', host, '--port', String(port), '--workspace', workspace]);
    const statePath = join(home, 'run', 'arkcode.json');
    const config = join(home, 'config.json');
    const ca = readFileSync(join(home, 'tls', 'server.crt'));
    const run = (...args) => node(env, [...command, ...args]);
    return { env, home, workspace, port, service, web, installed, statePath, config, ca, run };
}

function checkConfig({ home, config, port, workspace }) {
    assert.equal(realpathSync(home), home);
    assert.equal(realpathSync(config), config);
    const { listen, workspaces } = json(config);
    assert.deepEqual(listen, { host, port });
    assert.equal(workspaces[0].path, workspace);
}

async function request({ port, ca }, path) {
    const req = get({ host, port, path, ca, agent: false, signal: AbortSignal.timeout(5000) });
    const [response] = await once(req, 'response');
    assert.equal(response.statusCode, 200, path);
    let body = '';
    for await (const chunk of response.setEncoding('utf8')) body += chunk;
    return body;
}

async function checkOwner(instance) {
    const { env, home, config, statePath, port, service } = instance;
    checkConfig(instance);
    assert.equal(realpathSync(statePath), statePath);
    const state = json(statePath);
    assert.equal(state.home, home);
    assert.equal(state.config, config);
    assert.equal(state.host, host);
    assert.equal(state.port, port);
    assert.equal(state.command, `${process.execPath} ${join(service, 'dist', 'index.js')}`);
    assert.ok(Number.isSafeInteger(state.pid) && state.pid > 1);
    const health = JSON.parse(await request(instance, '/api/health'));
    assert.equal(health.status, 'ok');
    assert.equal(health.home, home);
    assert.deepEqual(listeners(port, env), [[`${host}:${port}`, state.pid]]);
    return state.pid;
}

async function checkRunning(instance) {
    const { run, installed, home, port, service, web } = instance;
    const pid = await checkOwner(instance);
    const status = JSON.parse(run('status', '--json'));
    assert.equal(status.healthy, true);
    assert.equal(status.installed, installed);
    assert.equal(status.pid, pid);
    assert.equal(status.url, `https://${host}:${port}`);
    if (!installed) assert.equal(status.home, home);
    const html = await request(instance, '/');
    assert.match(html, /<html\b/i);
    assert.equal(html, readFileSync(join(web, 'index.html'), 'utf8'));
    const { exa, playwright } = json(join(home, 'pi-agent', 'mcp.json')).mcpServers;
    const resolveFromService = createRequire(join(service, 'dist', 'mcp.js'));
    const playwrightCli = join(dirname(resolveFromService.resolve('@playwright/mcp')), 'cli.js');
    assert.equal(exa.command, process.execPath);
    assert.equal(playwright.command, process.execPath);
    assert.equal(realpathSync(exa.args[0]), join(service, 'dist', 'agent-tools', 'exa-proxy.js'));
    assert.equal(realpathSync(playwright.args[0]), playwrightCli);
}

async function withService(instance, verify) {
    const { env, run, port, statePath } = instance;
    checkConfig(instance);
    missing(statePath);
    await checkFreePort(env, port);
    try {
        run('start');
        await verify();
    } finally {
        if (lstatSync(statePath, { throwIfNoEntry: false })) {
            await checkOwner(instance);
            run('stop');
            missing(statePath);
        }
        await checkFreePort(env, port);
    }
}

test('standalone installation and explicit checkout serve separate homes, Web roots and MCP paths', async t => {
    const now = new Date().toISOString();
    const day = join(dirname(app), '.onetime', now.slice(0, 10));
    mkdirSync(day, { recursive: true });
    const scratch = realpathSync(mkdtempSync(join(day, `${now.slice(11, 19).replaceAll(':', '')}-isolation-`)));
    t.diagnostic(`Scratch: ${scratch}`);
    const env = environment(scratch);
    const { prefix, service, web } = install(scratch, env);
    const installed = setup(env, [join(prefix, cli)], await checkFreePort(env), service, web, true);
    // Complete both setups before launching either service. A misdirected setup must fail before
    // it can change the configuration used to stop an already-running scratch service.
    const inherited = { ...env, ARKCODE_INSTALL_PREFIX: prefix, ARKCODE_WEB_DIR: web };
    let sourcePort;
    do { sourcePort = await checkFreePort(env); } while (sourcePort === installed.port);
    const source = setup(inherited, [cli, 'source'], sourcePort, checkout, join(app, 'lib', 'agents-web'), false);
    t.diagnostic(`Loopback ports: installed=${installed.port}, source=${source.port}`);
    const token = () => readFileSync(join(prefix, 'run', 'control.token'), 'utf8').trim();
    await withService(installed, async () => {
        const original = token();
        assert.ok(original);
        await withService(source, async () => {
            await checkRunning(installed);
            await checkRunning(source);
            const separate = readFileSync(join(source.home, 'run', 'control.token'), 'utf8').trim();
            assert.ok(separate && separate !== original);
            assert.ok(token() === original, 'Source startup changed the installed control token');
        });
        await checkRunning(installed);
        assert.ok(token() === original, 'Source shutdown changed the installed control token');
    });
});
