import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const appRoot = resolve(import.meta.dirname, '..');
const required = [
    'lib/agents-host.mjs',
    'lib/agents-web/index.html',
    'lib/agents-web/login.html',
    'lib/agents-web/app.js',
    'lib/agents-web/app.css',
    'lib/backend/main.js'
];
const missing = required.filter(file => !existsSync(join(appRoot, file)));
if (missing.length) {
    console.error(`Missing bundle files:\n${missing.map(file => `- ${file}`).join('\n')}`);
    process.exit(1);
}

const workspace = mkdtempSync(join(tmpdir(), 'arkcode-bundle-check-'));
const home = mkdtempSync(join(tmpdir(), 'arkcode-bundle-home-'));
const child = spawn(process.execPath, [join(appRoot, 'lib/agents-host.mjs'), workspace, home], {
    env: { ...process.env, ARKCODE_AGENTS_FAKE: '1' },
    stdio: ['pipe', 'pipe', 'pipe']
});

let buffer = '';
let requestId = 0;
const pending = new Map();
const request = (method, ...args) => new Promise((resolveRequest, rejectRequest) => {
    const id = ++requestId;
    pending.set(id, { resolveRequest, rejectRequest });
    child.stdin.write(`${JSON.stringify({ type: 'request', id, method, args })}\n`);
});

const timer = setTimeout(() => fail('Host did not become ready within 30 seconds.'), 30_000);
child.stdout.on('data', chunk => {
    buffer += chunk.toString();
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        let message;
        try {
            message = JSON.parse(line);
        } catch {
            continue;
        }
        if (message.type === 'ready') {
            void verify();
        }
        if (message.type === 'response') {
            const entry = pending.get(message.id);
            pending.delete(message.id);
            if (entry) {
                message.error ? entry.rejectRequest(new Error(message.error)) : entry.resolveRequest(message.result);
            }
        }
    }
});
child.stderr.on('data', chunk => process.stderr.write(chunk));
child.on('exit', code => {
    if (code !== 0) {
        fail(`Host exited with code ${code}.`);
    }
});

async function verify() {
    try {
        const state = await request('getState');
        if (!state?.runtime?.workspace?.path) {
            throw new Error('getState did not return a workspace.');
        }
        const session = await request('createSession');
        await request('openSession', session.id);
        await request('deleteSession', session.id);
        await request('shutdown');
        clearTimeout(timer);
        console.log(JSON.stringify({
            ok: true,
            files: required,
            workspace: state.runtime.workspace.path,
            protocolVersion: 1
        }, null, 2));
        setTimeout(() => {
            cleanup();
            process.exit(0);
        }, 500);
    } catch (error) {
        fail(error instanceof Error ? error.message : String(error));
    }
}

function fail(message) {
    clearTimeout(timer);
    console.error(message);
    child.kill();
    cleanup();
    process.exit(1);
}

function cleanup() {
    rmSync(workspace, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
}
