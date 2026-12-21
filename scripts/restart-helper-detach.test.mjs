import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function fixture() {
    const now = new Date().toISOString();
    const time = now.slice(11, 19).replaceAll(':', '');
    const parent = resolve(appRoot, '../.onetime', now.slice(0, 10));
    mkdirSync(parent, { recursive: true });
    return mkdtempSync(join(parent, `${time}-restart-helper-detach-`));
}

async function waitFor(check, description, timeoutMilliseconds = 20000) {
    const deadline = Date.now() + timeoutMilliseconds;
    while (!await check()) {
        assert.ok(Date.now() < deadline, `Timed out waiting for ${description}`);
        await delay(50);
    }
}

function isAlive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return error.code === 'EPERM';
    }
}

function killPid(pid) {
    if (!Number.isInteger(pid) || pid <= 0) {
        return;
    }
    try {
        process.kill(pid, 'SIGKILL');
    } catch {
        // The process already exited.
    }
}

function readPid(file) {
    if (!existsSync(file)) {
        return null;
    }
    const text = readFileSync(file, 'utf8').trim();
    if (text.length === 0) {
        return null;
    }
    const pid = Number(text);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
}

function parentPidOf(pid) {
    const result = spawnSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8' });
    const text = (result.stdout ?? '').trim();
    if (text.length === 0) {
        return null;
    }
    const ppid = Number(text);
    return Number.isInteger(ppid) ? ppid : null;
}

test('the restart helper escapes its original parent tree through an intermediate launcher', async () => {
    const work = fixture();
    const grandchildPidFile = join(work, 'grandchild.pid');
    const grandchildScript = join(work, 'grandchild.mjs');
    writeFileSync(grandchildScript, `
import { writeFileSync } from 'node:fs';
writeFileSync(process.env.ARKCODE_TEST_PIDFILE, String(process.pid));
setTimeout(() => {}, 30000);
`);
    const launcher = [
        "const { spawn } = require('node:child_process');",
        "const child = spawn(process.execPath, [process.env.ARKCODE_TEST_GRANDCHILD], {",
        '    env: process.env,',
        '    detached: true,',
        "    stdio: 'ignore',",
        '    windowsHide: true',
        '});',
        "child.on('error', () => undefined);",
        'child.unref();'
    ].join('\n');
    const parentScript = join(work, 'parent.mjs');
    writeFileSync(parentScript, `
import { spawn } from 'node:child_process';
const launcher = process.env.ARKCODE_TEST_LAUNCHER;
const child = spawn(process.execPath, ['-e', launcher], {
    env: process.env,
    detached: true,
    stdio: 'ignore',
    windowsHide: true
});
child.on('error', () => undefined);
child.unref();
setTimeout(() => {}, 60000);
`);
    const parent = spawn(process.execPath, [parentScript], {
        env: {
            ...process.env,
            ARKCODE_TEST_LAUNCHER: launcher,
            ARKCODE_TEST_GRANDCHILD: grandchildScript,
            ARKCODE_TEST_PIDFILE: grandchildPidFile
        },
        stdio: 'ignore',
        windowsHide: true
    });
    const parentPid = parent.pid;
    let grandchildPid = null;
    try {
        await waitFor(() => readPid(grandchildPidFile) !== null, 'the grandchild pid file');
        grandchildPid = readPid(grandchildPidFile);
        assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0, 'grandchild pid');
        assert.equal(isAlive(grandchildPid), true);
        if (process.platform === 'win32') {
            return;
        }
        await waitFor(() => {
            const ppid = parentPidOf(grandchildPid);
            return ppid !== null && ppid !== parentPid;
        }, 'the grandchild to leave the original parent');
        assert.notEqual(parentPidOf(grandchildPid), parentPid);
        parent.kill('SIGKILL');
        await Promise.race([once(parent, 'exit'), delay(5000)]);
        await delay(200);
        assert.equal(isAlive(grandchildPid), true);
    } finally {
        killPid(grandchildPid);
        killPid(parentPid);
        if (parent.exitCode === null && parent.signalCode === null) {
            const exited = once(parent, 'exit');
            try {
                parent.kill('SIGKILL');
            } catch {
                // The parent already exited.
            }
            await Promise.race([exited, delay(5000)]);
        }
    }
});
