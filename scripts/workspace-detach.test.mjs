import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, symlinkSync } from 'node:fs';
import { request } from 'node:https';
import { createServer } from 'node:net';
import { join, relative, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { defaultPrefix, emptyComponents, writeComponents } from '../bin/platform.mjs';

const app = fileURLToPath(new URL('../', import.meta.url));
const read = path => readFileSync(path, 'utf8');
const publicFields = ({ id, name, path }) => ({ id, name, path });

async function waitFor(check, description) {
    const deadline = Date.now() + 30000;
    while (!await check()) {
        assert.ok(Date.now() < deadline, `Timed out waiting for ${description}`);
        await delay(50);
    }
}

function client(port, ca) {
    return async (method, path, status, headers = {}, body) => {
        const options = { host: '127.0.0.1', port, ca, method, path, headers, signal: AbortSignal.timeout(15000) };
        if (body) options.headers = { ...headers, 'content-type': 'application/json' };
        const response = await new Promise((resolve, reject) => {
            request(options, resolve).on('error', reject).end(JSON.stringify(body));
        });
        let text = '';
        for await (const chunk of response.setEncoding('utf8')) text += chunk;
        assert.equal(response.statusCode, status, `${method} ${path}: ${text}`);
        return { headers: response.headers, data: text && JSON.parse(text) };
    };
}

for (const mode of ['source', 'installed']) {
    test(`${mode} service: CLI detaches workspaces, exits the PTY and preserves files and Memory`,
        () => checkDetach(mode === 'installed'));
}

async function checkDetach(installed) {
    const now = new Date().toISOString();
    const day = resolve(app, '../.onetime', now.slice(0, 10));
    mkdirSync(day, { recursive: true });
    const cwd = mkdtempSync(join(day, `${now.slice(11, 19).replaceAll(':', '')}-workspace-detach-`));
    const home = join(cwd, 'home');
    const agent = join(home, 'pi-agent');
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
        /^(PATH|PATHEXT|SystemRoot|ComSpec|WINDIR|TEMP|TMP|TMPDIR|LANG)$/i.test(key)));
    Object.assign(env, {
        HOME: cwd, USERPROFILE: cwd, LOCALAPPDATA: join(cwd, 'local'), APPDATA: join(cwd, 'roaming'),
        ARKCODE_HOME: home, ARKCODE_AGENT_DIR: agent, PI_CODING_AGENT_DIR: agent,
    });
    assert.ok(!existsSync(join(defaultPrefix(process.platform, env, home), 'components.json')), 'Expected source mode');
    const run = (...args) => execFileSync(process.execPath, [join(app, 'bin/arkcode.mjs'), ...args], {
        cwd, env, encoding: 'utf8', stdio: 'pipe', timeout: 30000, windowsHide: true,
    });
    const credentials = { username: 'detach-test', password: randomUUID() };
    const workspace = join(cwd, 'by path');
    mkdirSync(workspace);
    const reservation = createServer().listen(0, '127.0.0.1');
    await once(reservation, 'listening');
    const { port } = reservation.address();
    let serviceEntry = join(app, 'packages/agent-service/dist/index.js');
    try {
        run('setup', '--username', credentials.username, '--password', credentials.password,
            '--workspace', workspace, '--port', String(port));
        if (installed) {
            const prefix = join(cwd, 'install');
            env.ARKCODE_INSTALL_PREFIX = prefix;
            const serviceVersion = JSON.parse(read(join(app, 'packages/agent-service/package.json'))).version;
            const releaseRoot = join(prefix, 'releases', 'agent-service', serviceVersion);
            mkdirSync(releaseRoot, { recursive: true });
            cpSync(join(app, 'packages/agent-service/dist'), join(releaseRoot, 'dist'), { recursive: true });
            if (existsSync(join(app, 'lib/agents-web'))) {
                cpSync(join(app, 'lib/agents-web'), join(releaseRoot, 'dist/agents-web'), { recursive: true });
            }
            copyFileSync(join(app, 'packages/agent-service/package.json'), join(releaseRoot, 'package.json'));
            symlinkSync(join(app, 'node_modules'), join(releaseRoot, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
            const registry = emptyComponents(prefix);
            registry.components['agent-service'] = {
                ...registry.components['agent-service'],
                version: serviceVersion,
                serviceApi: 1,
                current: releaseRoot,
                installedAt: now,
            };
            await writeComponents(prefix, registry);
            serviceEntry = join(releaseRoot, 'dist', 'index.js');
        }
    } finally {
        await new Promise(resolve => reservation.close(resolve));
    }
    const cli = installed ? (...args) => run('service', ...args) : run;
    const config = () => JSON.parse(read(join(home, 'config.json')));
    const [first] = config().workspaces;
    const api = client(port, read(config().tls.certPath));
    const child = fork(serviceEntry, [], {
        cwd, env, execArgv: [], stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    });
    try {
        await waitFor(async () => {
            assert.equal(child.exitCode, null, 'Service exited before startup');
            try {
                assert.equal((await api('GET', '/api/health', 200)).data.home, home);
                return true;
            } catch (error) {
                if (error.code !== 'ECONNREFUSED') throw error;
                return false;
            }
        }, 'the test service');
        const token = read(join(env.ARKCODE_INSTALL_PREFIX ?? home, 'run/control.token')).trim();
        assert.ok(token);
        const bearer = { authorization: `Bearer ${token}` };
        const login = await api('POST', '/api/auth/login', 200, {}, credentials);
        const session = { cookie: login.headers['set-cookie'][0].split(';')[0] };
        const list = '/api/workspaces';
        const target = `${list}/${first.id}`;
        const add = async path => (await api('POST', list, 201, session, { path })).data;
        const checkList = async (...expected) => {
            const current = (await api('GET', list, 200, bearer)).data.workspaces.map(publicFields);
            assert.deepEqual(current, expected);
            assert.deepEqual(JSON.parse(cli('workspaces', '--json')), { workspaces: current });
            assert.deepEqual(config().workspaces.map(publicFields), expected);
        };
        for (const headers of [{}, { authorization: 'Bearer invalid' }]) {
            await api('GET', list, 401, headers);
            await api('DELETE', target, 401, headers);
        }
        await api('GET', `${list}?query=1`, 401, bearer);
        await api('GET', `${target}/files`, 401, bearer);
        await api('POST', list, 401, bearer, { path: cwd });
        await api('DELETE', `${target}?deleteMemory=true`, 401, bearer);
        await api('DELETE', `${target}?deleteMemory=false`, 401, bearer);

        mkdirSync(join(cwd, 'by-id'));
        mkdirSync(join(cwd, 'keep'));
        const second = await add(join(cwd, 'by-id'));
        const keep = await add(join(cwd, 'keep'));
        await api('PATCH', `${target}/memory/settings`, 200, session, { enabled: true });
        await api('POST', `${target}/memory/entries`, 201, session, {
            type: 'project', title: 'Test', summary: 'Detach', body: 'Keep this entry', pinned: false, tags: [],
        });
        const memory = join(home, 'memory', `${config().workspaces[0].memoryStoreId}.json`);
        const before = read(memory);
        await checkList(first, second, keep);
        assert.throws(() => cli('detach', 'unknown-workspace'), error => error.status > 0);
        await checkList(first, second, keep);

        // A real PTY holds the workspace as its current directory without loading user shell profiles.
        await api('PUT', '/api/settings/terminal', 200, session, {
            shell: 'custom', executable: process.execPath, env: {},
            args: ['-e', "require('node:fs').writeFileSync('pty.ready', String(process.pid)); setTimeout(() => {}, 60000)"],
        });
        const terminal = (await api('POST', `${target}/terminals`, 201, session, {})).data;
        const marker = join(workspace, 'pty.ready');
        await waitFor(() => existsSync(marker) && read(marker).length > 0, 'PTY startup in the workspace');
        const pid = Number(read(marker));
        assert.ok(Number.isSafeInteger(pid) && pid > 0);
        await api('DELETE', `${target}/terminals/${terminal.id}`, 401, bearer);
        const moved = join(cwd, 'renamed');
        assert.equal(process.kill(pid, 0), true);
        cli('detach', installed ? relative(cwd, workspace) : workspace);
        assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
        renameSync(workspace, moved);
        assert.equal(read(join(moved, 'pty.ready')), String(pid));
        assert.equal(read(memory), before);
        await checkList(second, keep);
        cli('detach', second.id);
        await checkList(keep);
        const added = await add(moved);
        await api('DELETE', `${list}/${added.id}`, 204, bearer);
        await checkList(keep);
    } finally {
        if (child.connected) {
            const exited = once(child, 'exit');
            child.send({ type: 'arkcode-shutdown' });
            assert.deepEqual(await exited, [0, null]);
        }
    }
}
