import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { selectProcessTree } from '../bin/platform.mjs';

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function fixture() {
    const now = new Date().toISOString();
    const time = now.slice(11, 19).replaceAll(':', '');
    const directory = resolve(appRoot, '../.onetime', now.slice(0, 10), `${time}-process-tree`);
    mkdirSync(directory, { recursive: true });
    return mkdtempSync(join(directory, 'run-'));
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

test('selectProcessTree collects the root and its descendants', () => {
    const pairs = [[100, 1], [101, 100], [102, 100], [103, 101], [104, 2], [105, 104]];
    assert.deepEqual(selectProcessTree(pairs, 100), {
        tree: [100, 101, 102, 103],
        targets: [100, 101, 102, 103],
        selfInside: false
    });
});

test('selectProcessTree protects preservePid and its descendants when preservePid is in the tree', () => {
    const pairs = [[100, 1], [101, 100], [102, 100], [103, 101], [104, 103], [105, 2]];
    assert.deepEqual(selectProcessTree(pairs, 100, 101), {
        tree: [100, 101, 102, 103, 104],
        targets: [100, 102],
        selfInside: true
    });
    assert.deepEqual(selectProcessTree(pairs, 100, 104), {
        tree: [100, 101, 102, 103, 104],
        targets: [100, 101, 102, 103],
        selfInside: true
    });
});

test('selectProcessTree reports selfInside false when preservePid is outside the tree', () => {
    const pairs = [[100, 1], [101, 100], [200, 1], [201, 200]];
    assert.deepEqual(selectProcessTree(pairs, 100, 200), {
        tree: [100, 101],
        targets: [100, 101],
        selfInside: false
    });
});

test('selectProcessTree ignores invalid pairs', () => {
    const pairs = [
        [100, 1],
        ['101', 100],
        [102, '100'],
        [103, 100.5],
        [104.5, 100],
        [105],
        null,
        [106, -1],
        [107, 100]
    ];
    assert.deepEqual(selectProcessTree(pairs, 100), {
        tree: [100, 107],
        targets: [100, 107],
        selfInside: false
    });
});

test('selectProcessTree guards against parent cycles', () => {
    const pairs = [[200, 201], [201, 200], [202, 201], [203, 203], [204, 202]];
    assert.deepEqual(selectProcessTree(pairs, 200), {
        tree: [200, 201, 202, 204],
        targets: [200, 201, 202, 204],
        selfInside: false
    });
    assert.deepEqual(selectProcessTree(pairs, 203), {
        tree: [203],
        targets: [203],
        selfInside: false
    });
});

test('terminateProcessTree keeps a detached helper alive while ending the parent tree', async () => {
    const work = fixture();
    const marker = join(work, 'helper.pid');
    const childPidFile = join(work, 'child.pid');
    const platformUrl = pathToFileURL(join(appRoot, 'bin', 'platform.mjs')).href;
    writeFileSync(join(work, 'child.mjs'), 'setTimeout(() => {}, 60000);\n');
    writeFileSync(join(work, 'helper.mjs'), `
import { writeFileSync } from 'node:fs';
const parentPid = Number(process.argv[2]);
await new Promise(resolve => setTimeout(resolve, 300));
const { terminateProcessTree } = await import(${JSON.stringify(platformUrl)});
terminateProcessTree(parentPid, { preservePid: process.pid });
writeFileSync(${JSON.stringify(marker)}, String(process.pid));
setTimeout(() => {}, 15000);
`);
    writeFileSync(join(work, 'parent.mjs'), `
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const [childScript, helperScript, childPidFile] = process.argv.slice(2);
const child = spawn(process.execPath, [childScript], { stdio: 'ignore', windowsHide: true });
writeFileSync(childPidFile, String(child.pid));
const helper = spawn(process.execPath, [helperScript, String(process.pid)], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true
});
helper.unref();
setTimeout(() => {}, 60000);
`);
    const parent = spawn(process.execPath, [
        join(work, 'parent.mjs'),
        join(work, 'child.mjs'),
        join(work, 'helper.mjs'),
        childPidFile
    ], { stdio: 'ignore', windowsHide: true });
    const parentPid = parent.pid;
    let helperPid = null;
    try {
        await waitFor(() => existsSync(marker) && readFileSync(marker, 'utf8').trim().length > 0, 'the helper marker');
        assert.ok(existsSync(marker));
        helperPid = Number(readFileSync(marker, 'utf8').trim());
        assert.ok(Number.isInteger(helperPid) && helperPid > 0, 'helper pid');
        await waitFor(() => existsSync(childPidFile) && readFileSync(childPidFile, 'utf8').trim().length > 0, 'the child pid file');
        const childPid = Number(readFileSync(childPidFile, 'utf8').trim());
        assert.ok(Number.isInteger(childPid) && childPid > 0, 'child pid');
        await waitFor(() => !isAlive(parentPid) && !isAlive(childPid), 'the parent and child processes to exit', 5000);
        assert.throws(() => process.kill(parentPid, 0));
        assert.throws(() => process.kill(childPid, 0));
        assert.equal(isAlive(helperPid), true);
    } finally {
        let childPid = null;
        if (existsSync(childPidFile)) {
            childPid = Number(readFileSync(childPidFile, 'utf8').trim());
        }
        killPid(helperPid);
        killPid(childPid);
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
