// Run with ARKCODE_BUILD_RUST=1 to include isolated Cargo builds and archive round trips.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkRequiredFiles, componentReleaseDir, emptyComponents, extractArchive, pruneInstalledPrefix, stageReleasePayload } from '../bin/platform.mjs';
import { createServiceArchive } from './build-release.mjs';
import { archiveDirectory, copyIdeSnapshot } from './component-release.mjs';
import { checkNativeComponents, stageNativeComponents } from './native-components.mjs';

const app = fileURLToPath(new URL('../', import.meta.url));
const windows = process.platform === 'win32';
const extension = windows ? '.zip' : '.tar.gz';
const binary = name => windows ? `${name}.exe` : name;
const service = 'agent-service';
const stamp = new Date().toISOString();
const day = join(app, '..', '.onetime', stamp.slice(0, 10));
mkdirSync(day, { recursive: true });
const work = mkdtempSync(join(day, `${stamp.slice(11, 19).replaceAll(':', '')}-native-stage-`));

test('default staging ignores build caches and needs neither Cargo nor TypeScript', () => {
    const empty = join(work, 'empty');
    mkdirSync(empty);
    for (const flag of [undefined, '0', 'true']) {
        const env = { PATH: empty, ARKCODE_BUILD_RUST: flag };
        for (const component of ['ide', service]) {
            stageNativeComponents(empty, empty, component, { development: true, env });
            assert.equal(checkNativeComponents(empty, component), false);
        }
    }
    assert.deepEqual(readdirSync(empty), []);
    mkdirSync(join(empty, 'native'));
    assert.throws(() => stageNativeComponents(empty, empty, service, { env: {} }), /reuse native staging/);
    assert.throws(() => checkNativeComponents(empty, service), /Unexpected native contents/);
});

test('IDE packaging skips workspace native outputs while keeping other dependencies', () => {
    const source = join(work, 'default-ide');
    const destination = join(work, 'default-ide-payload');
    const modules = join('node_modules', '@arkcode');
    for (const name of ['agents', 'agent-service']) {
        const pkg = join(source, modules, name);
        mkdirSync(join(pkg, 'native'), { recursive: true });
        writeFileSync(join(pkg, 'native', 'stale'), 'unexpected');
        writeFileSync(join(pkg, 'package.json'), '{}');
    }
    copyIdeSnapshot(source, destination, app);
    for (const name of ['agents', 'agent-service']) {
        assert.deepEqual(readdirSync(join(destination, modules, name)), ['package.json']);
    }
    assert.equal(checkNativeComponents(destination, 'ide'), false);
});

test('rejects a mismatched target before starting the toolchain', () => {
    for (const target of [{ ARKCODE_TARGET_PLATFORM: 'other' }, { ARKCODE_TARGET_ARCH: 'other' }]) {
        const env = { ...target, PATH: '', ARKCODE_BUILD_RUST: '1' };
        assert.throws(() => stageNativeComponents(app, work, 'ide', { env }), /native build host/);
    }
});

test('CLI update staging retains optional files for the pending, current and previous release', async () => {
    const version = '1.0.1';
    const electron = { win32: 'electron.exe', linux: 'electron', darwin: 'Electron.app/Contents/MacOS/Electron' }[process.platform];
    for (const component of [service, 'ide']) {
        const prefix = join(work, 'update', component);
        const source = join(prefix, 'fixture');
        const manifest = {
            schemaVersion: 1, component, version, builtAt: stamp, platform: process.platform, architecture: process.arch,
            ...component === service
                ? { provides: { serviceApi: 2 }, requires: {}, piCoreVersion: '1.0.0', sourceCommit: 'fixture', sourceDirty: false }
                : { provides: {}, requires: { serviceApi: [1, 2] } }
        };
        const required = component === service ? [
            'dist/index.js', 'dist/agents-web/index.html', 'dist/agents-web/arkcode.svg', 'dist/agents-web/assets/index.js',
            'node_modules/node-pty/index.js', 'node_modules/@earendil-works/pi-coding-agent/package.json'
        ] : [
            'lib/backend/electron-main.js', 'lib/backend/start.js', 'plugins/example/package.json',
            'node_modules/electron/package.json', `node_modules/electron/dist/${electron}`
        ];
        const helpers = component === service
            ? [binary('source_status'), binary('session_search'), binary('arkcode-pty-host'), 'rust-pty.cjs'].map(name => join('native', name))
            : [join('packages/agents/native', binary('arkcode-pty-host'))];
        for (const name of ['package.json', ...required, ...helpers]) {
            const path = join(source, name);
            mkdirSync(dirname(path), { recursive: true });
            writeFileSync(path, helpers.includes(name) ? name : '{}', { mode: 0o755 });
        }
        writeFileSync(join(source, 'RELEASE.json'), JSON.stringify(manifest));
        const archivePath = await archiveDirectory(source, join(prefix, `fixture${extension}`));
        const tmpDir = join(prefix, '.tmp', 'fixture');
        const target = componentReleaseDir(prefix, component, version);
        const staged = await stageReleasePayload({ prefix, component, version, manifest, archivePath, tmpDir });
        assert.deepEqual(staged, { directory: target, reused: false });
        assert.equal(existsSync(join(tmpDir, 'payload')), false);
        assert.equal(await checkRequiredFiles(component, target), true);
        checkNativeComponents(target, component, { required: true });
        const old = componentReleaseDir(prefix, component, '1.0.0');
        const expired = componentReleaseDir(prefix, component, '0.9.0');
        mkdirSync(old);
        mkdirSync(expired);
        const registry = emptyComponents(prefix);
        for (const role of ['pending', 'current', 'previous']) {
            const current = role === 'current';
            Object.assign(registry.components[component], {
                version: current ? version : '1.0.0', current: current ? target : old,
                previous: role === 'pending' ? null : current ? old : target
            });
            registry.pending = role === 'pending' ? {
                jobId: 'fixture', component, action: 'update', targetVersion: version, targetPath: target,
                rollbackVersion: '1.0.0', rollbackPath: old
            } : null;
            writeFileSync(join(prefix, 'components.json'), JSON.stringify(registry));
            const report = await pruneInstalledPrefix(prefix, { dryRun: true });
            assert.deepEqual(report.removedReleases.map(item => item.version), ['0.9.0']);
        }
        for (const name of helpers) assert.equal(readFileSync(join(target, name), 'utf8'), name);
    }
});

test('native archives contain the selected host executables and a standalone CommonJS service adapter', {
    skip: process.env.ARKCODE_BUILD_RUST !== '1'
}, async t => {
    t.diagnostic(work);
    const env = { ...process.env, CARGO_TARGET_DIR: join(work, 'target') };
    assert.throws(() => stageNativeComponents(app, work, 'ide', {
        env: { ...env, CARGO_BUILD_TARGET: 'other' }
    }), /CARGO_BUILD_TARGET/);
    const stage = join(work, 'service');
    for (const name of ['bin', 'dist', 'node_modules', 'scripts', 'skills']) {
        mkdirSync(join(stage, name), { recursive: true });
        writeFileSync(join(stage, name, 'index.js'), '');
    }
    for (const name of ['install.cmd', 'install.mjs', 'install.ps1', 'install.sh', 'package.json', 'RELEASE.json']) {
        writeFileSync(join(stage, name), '{}');
    }
    stageNativeComponents(app, stage, service, { env });
    const archive = join(work, `service${extension}`);
    await createServiceArchive({ staging: stage, archive, zip: windows });
    const payload = await extractArchive(archive, join(work, 'service-extracted'));
    const native = join(payload, 'dist', '..', 'native');
    assert.deepEqual(readdirSync(native).sort(), [binary('source_status'), binary('session_search'), binary('arkcode-pty-host'), 'rust-pty.cjs'].sort());
    const adapter = createRequire(import.meta.url)(join(native, 'rust-pty.cjs'));
    assert.equal(typeof adapter.spawnRustPty, 'function');
    checkNativeComponents(payload, service, { required: true, smoke: true });

    const snapshot = join(work, 'snapshot');
    stageNativeComponents(app, snapshot, 'ide', { development: true, env });
    const ide = join(work, 'ide');
    copyIdeSnapshot(snapshot, ide, app);
    const ideArchive = await archiveDirectory(ide, join(work, `ide${extension}`), { dereference: false });
    const extracted = await extractArchive(ideArchive, join(work, 'ide-extracted'));
    assert.deepEqual(readdirSync(join(extracted, 'packages/agents/native')), [binary('arkcode-pty-host')]);
    assert.equal(existsSync(join(extracted, 'native')), false);
    checkNativeComponents(extracted, 'ide', { required: true, smoke: true });
    const clean = join(work, 'clean');
    stageNativeComponents(app, clean, service, { env: { ...env, ARKCODE_BUILD_RUST: '0' } });
    assert.equal(existsSync(join(clean, 'native')), false);
});
