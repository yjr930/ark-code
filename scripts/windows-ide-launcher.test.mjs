import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { refreshPrefixBootstrap } from '../bin/platform.mjs';
import { buildWindowsIdeLauncher } from './component-release.mjs';

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const windowsOnly = { skip: process.platform !== 'win32' };

function fixture() {
    const now = new Date().toISOString();
    const time = now.slice(11, 19).replaceAll(':', '');
    const directory = resolve(appRoot, '../.onetime', now.slice(0, 10), `${time}-launcher-test`);
    mkdirSync(directory, { recursive: true });
    return mkdtempSync(join(directory, 'run-'));
}

function checkGuiAndIcon(executable) {
    const image = readFileSync(executable);
    const pe = image.readUInt32LE(0x3c);
    assert.equal(image.toString('ascii', pe, pe + 4), 'PE\0\0');
    const optionalHeader = pe + 24;
    assert.equal(image.readUInt16LE(optionalHeader + 68), 2, 'IMAGE_SUBSYSTEM_WINDOWS_GUI');

    // MSVC puts the resource directory at the start of the .rsrc section.
    const sections = optionalHeader + image.readUInt16LE(pe + 20);
    const count = image.readUInt16LE(pe + 6);
    const resources = Array.from({ length: count }, (_, i) => sections + 40 * i)
        .find(offset => image.toString('ascii', offset, offset + 5) === '.rsrc');
    assert.ok(resources, 'missing .rsrc section');
    const directory = image.readUInt32LE(resources + 20);
    const entries = image.readUInt16LE(directory + 12) + image.readUInt16LE(directory + 14);
    const types = Array.from({ length: entries }, (_, i) => image.readUInt32LE(directory + 16 + 8 * i));
    assert.ok(types.includes(3), 'missing RT_ICON');
    assert.ok(types.includes(14), 'missing RT_GROUP_ICON');
}

test('Windows IDE launcher runs the sibling script with the caller’s arguments and streams', windowsOnly, async t => {
    const work = fixture();
    const prefix = join(work, '安装 Ark Code');
    const bin = join(prefix, 'bin');
    const cwd = join(work, '工作区 & spaces');
    mkdirSync(cwd);
    const executable = buildWindowsIdeLauncher(appRoot, bin, work);
    assert.equal(executable, join(bin, 'arkcode-ide.exe'));
    await t.test('builds a GUI executable with embedded icons', () => checkGuiAndIcon(executable));

    writeFileSync(join(bin, 'arkcode-ide.mjs'), `
        const args = process.argv.slice(2);
        process.stdout.write(JSON.stringify({ args, cwd: process.cwd(), prefix: process.env.ARKCODE_INSTALL_PREFIX }));
        process.stderr.write('诊断');
        process.exitCode = args.length ? 37 : 0;
    `);
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
        !/^(ARKCODE_INSTALL_PREFIX|ARKCODE_NODE|PATH)$/i.test(key)));
    function checkInvocation(args, status, nodeEnv) {
        const result = spawnSync(executable, args, {
            cwd, env: { ...env, ...nodeEnv }, encoding: 'utf8', windowsHide: true, timeout: 15000
        });
        assert.ifError(result.error);
        assert.equal(result.status, status, result.stderr);
        assert.equal(result.stderr, '诊断');
        assert.deepEqual(JSON.parse(result.stdout), { args, cwd, prefix });
    }
    await t.test('passes no arguments by default and finds Node on PATH', () => {
        checkInvocation([], 0, { PATH: dirname(process.execPath) });
    });
    await t.test('preserves quoted arguments, shell metacharacters and the exit code', () => {
        checkInvocation(['launch', `${cwd}\\`, '%PATH% ! & | ^ < >', 'a "quoted" value', ''], 37, {
            ARKCODE_NODE: process.execPath
        });
    });
});

function bootstrapFixture(t) {
    const work = fixture();
    const previousAppData = process.env.APPDATA;
    process.env.APPDATA = join(work, '用户 AppData');
    t.after(() => {
        if (previousAppData === undefined) {
            delete process.env.APPDATA;
        } else {
            process.env.APPDATA = previousAppData;
        }
    });
    const shortcut = join(process.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Ark Code.lnk');
    const prefix = join(work, '安装 Ark Code');
    const release = join(prefix, 'releases', 'ide', '2.0.0');
    const installed = join(prefix, 'bin', 'arkcode-ide.exe');
    mkdirSync(dirname(shortcut), { recursive: true });
    mkdirSync(dirname(installed), { recursive: true });
    mkdirSync(join(release, 'bin'), { recursive: true });
    writeFileSync(join(release, 'bin', 'arkcode-ide.exe'), 'new launcher');
    return { work, prefix, release, installed, shortcut };
}

function shortcutCommand(shortcut, script, env = {}) {
    const command = `
        $ErrorActionPreference = 'Stop'
        [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
        $shell = New-Object -ComObject WScript.Shell
        $link = $shell.CreateShortcut($env:TEST_SHORTCUT)
        ${script}
    `;
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
        env: { ...process.env, TEST_SHORTCUT: shortcut, ...env }, encoding: 'utf8', windowsHide: true, timeout: 15000
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
}

function createLegacyShortcut(shortcut, prefix) {
    const target = join(prefix, 'bin', 'arkcode-ide.cmd');
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, '@echo off');
    shortcutCommand(shortcut, `
        $link.TargetPath = $env:TEST_TARGET
        $link.Arguments = 'launch'
        $link.WorkingDirectory = $env:TEST_PREFIX
        $link.Save()
    `, { TEST_TARGET: target, TEST_PREFIX: prefix });
}

for (const alreadyCopied of [false, true]) {
    const state = alreadyCopied ? 'already installed' : 'newly copied';
    test(`bootstrap refresh migrates the legacy Start Menu shortcut when the launcher is ${state}`, windowsOnly, async t => {
        const { prefix, release, installed, shortcut } = bootstrapFixture(t);
        if (alreadyCopied) {
            writeFileSync(installed, 'new launcher');
        }
        createLegacyShortcut(shortcut, prefix);
        await refreshPrefixBootstrap(prefix, release);

        const link = JSON.parse(shortcutCommand(shortcut, `
            $link | Select-Object TargetPath, IconLocation, Arguments, WorkingDirectory | ConvertTo-Json -Compress
        `));
        assert.equal(link.TargetPath, installed);
        assert.equal(link.IconLocation.replace(/,\s*0$/, ',0'), `${installed},0`);
        assert.equal(link.Arguments, 'launch');
        assert.equal(link.WorkingDirectory, prefix);
    });
}

test('bootstrap refresh preserves a Start Menu shortcut for another prefix', windowsOnly, async t => {
    const { work, prefix, release, shortcut } = bootstrapFixture(t);
    createLegacyShortcut(shortcut, join(work, 'Other Ark Code'));
    const before = readFileSync(shortcut);
    await refreshPrefixBootstrap(prefix, release);
    assert.deepEqual(readFileSync(shortcut), before);
});

test('bootstrap refresh replaces the launcher, preserves it for older releases and skips absent shortcuts', windowsOnly, async t => {
    const { prefix, release, installed, shortcut } = bootstrapFixture(t);
    const legacy = join(prefix, 'releases', 'ide', '1.0.0');
    const script = join(prefix, 'bin', 'arkcode-ide.mjs');
    mkdirSync(join(legacy, 'bin'), { recursive: true });
    writeFileSync(installed, 'old launcher');
    writeFileSync(join(legacy, 'bin', 'arkcode-ide.mjs'), 'legacy script');

    assert.deepEqual(await refreshPrefixBootstrap(prefix, release), [installed]);
    assert.equal(existsSync(shortcut), false);
    assert.equal(readFileSync(installed, 'utf8'), 'new launcher');
    assert.deepEqual(await refreshPrefixBootstrap(prefix, legacy), [script]);
    assert.equal(readFileSync(script, 'utf8'), 'legacy script');
    assert.equal(readFileSync(installed, 'utf8'), 'new launcher');
});
