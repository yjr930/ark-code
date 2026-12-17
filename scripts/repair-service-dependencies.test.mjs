import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
    copyFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync,
    symlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
    checkRequiredFiles, componentReleaseDir, emptyComponents, lockPath, manifestPath, platformTriple,
    registryPath, restartLockPath, SCHEMA_VERSION, writeComponents,
} from '../bin/platform.mjs';

const workspace = fileURLToPath(new URL('../../', import.meta.url));
const cli = fileURLToPath(new URL('./repair-service-dependencies.mjs', import.meta.url));
const servicePackage = join(workspace, 'app', 'packages', 'agent-service', 'package.json');
const component = 'agent-service';

async function legacyRelease(t, { missingEntry = false } = {}) {
    const now = new Date().toISOString();
    const time = now.slice(11, 19).replaceAll(':', '');
    const directory = join(workspace, '.onetime', now.slice(0, 10), `${time}-repair-test`);
    mkdirSync(directory, { recursive: true });
    const scratch = mkdtempSync(join(realpathSync.native(directory), missingEntry ? 'rollback-' : 'migration-'));
    t.diagnostic(`Retained fixture: ${scratch}`);
    const prefix = join(scratch, 'prefix');
    const { version, dependencies } = JSON.parse(readFileSync(servicePackage, 'utf8'));
    const release = componentReleaseDir(prefix, component, version);
    mkdirSync(join(release, 'dist'), { recursive: true });
    if (!missingEntry) writeFileSync(join(release, 'dist', 'index.js'), 'export {};\n');
    mkdirSync(join(release, 'dist', 'agents-web', 'assets'), { recursive: true });
    writeFileSync(join(release, 'dist', 'agents-web', 'index.html'), '<html></html>');
    writeFileSync(join(release, 'dist', 'agents-web', 'arkcode.svg'), '<svg></svg>');
    copyFileSync(servicePackage, join(release, 'package.json'));
    const registry = emptyComponents(prefix);
    const service = registry.components[component];
    Object.assign(service, { version, current: release, installedAt: now });
    const { platform, architecture } = platformTriple();
    writeFileSync(manifestPath(release), JSON.stringify({
        schemaVersion: SCHEMA_VERSION, component, version, platform, architecture, builtAt: now,
        provides: { serviceApi: service.serviceApi }, requires: {}, sourceCommit: 'fixture', sourceDirty: false,
        piCoreVersion: dependencies['@earendil-works/pi-coding-agent'],
    }));
    await writeComponents(prefix, registry);
    const originalRegistry = readFileSync(registryPath(prefix), 'utf8');
    const modules = join(release, 'node_modules');
    const external = join(scratch, 'external');
    mkdirSync(external);
    writeFileSync(join(external, 'marker'), 'legacy');
    symlinkSync(external, modules, process.platform === 'win32' ? 'junction' : 'dir');
    const originalInode = lstatSync(modules, { bigint: true }).ino;

    function assertOriginalLink(path) {
        const info = lstatSync(path, { bigint: true });
        assert.ok(info.isSymbolicLink(), path);
        assert.equal(info.ino, originalInode);
        assert.equal(realpathSync.native(path), external);
    }

    function run({ dryRun = false, status = 0 } = {}) {
        const args = [cli, '--prefix', prefix];
        if (dryRun) args.push('--dry-run');
        const result = spawnSync(process.execPath, args, {
            cwd: scratch, encoding: 'utf8', windowsHide: true,
            env: {
                ...process.env, ARKCODE_HOME: join(scratch, 'home'), ARKCODE_INSTALL_PREFIX: prefix,
                npm_config_cache: join(scratch, 'npm-cache'),
            },
        });
        assert.ifError(result.error);
        assert.equal(result.status, status, `${result.stdout}\n${result.stderr}`);
        assert.equal(readFileSync(registryPath(prefix), 'utf8'), originalRegistry);
        for (const lock of [lockPath(prefix), restartLockPath(prefix)]) {
            assert.equal(lstatSync(lock, { throwIfNoEntry: false }), undefined, lock);
        }
        assert.deepEqual(readdirSync(external), ['marker']);
        assert.equal(readFileSync(join(external, 'marker'), 'utf8'), 'legacy');
        return result;
    }

    return { release, modules, recycle: join(prefix, '.recycle_bin'), assertOriginalLink, run };
}

function assertPackages(modules) {
    assert.ok(lstatSync(modules).isDirectory());
    const mcp = join(modules, '@earendil-works', 'pi-mcp');
    assert.ok(lstatSync(join(mcp, 'dist', 'index.js')).isFile());
    const pty = JSON.parse(readFileSync(join(modules, 'node-pty', 'package.json'), 'utf8'));
    assert.equal(pty.version, '1.1.0');
    assert.ok(lstatSync(join(modules, 'node-pty', pty.main)).isFile());
}

test('repair previews a legacy link, replaces it once and retains the original link', async t => {
    const { release, modules, recycle, assertOriginalLink, run } = await legacyRelease(t);
    assert.match(run({ dryRun: true }).stdout, /Dry run/);
    assertOriginalLink(modules);
    assert.equal(lstatSync(recycle, { throwIfNoEntry: false }), undefined);

    run();
    assertPackages(modules);
    await checkRequiredFiles(component, release);
    const retained = readdirSync(recycle);
    assert.equal(retained.length, 1);
    const backup = join(recycle, retained[0], 'original-node_modules');
    assertOriginalLink(backup);
    const installedInode = lstatSync(modules, { bigint: true }).ino;

    assert.match(run().stdout, /already self-contained/);
    assert.equal(lstatSync(modules, { bigint: true }).ino, installedInode);
    assert.deepEqual(readdirSync(recycle), retained);
    assertOriginalLink(backup);
    assertPackages(modules);
});

test('repair restores the legacy link when post-swap verification finds dist/index.js missing', async t => {
    const { modules, recycle, assertOriginalLink, run } = await legacyRelease(t, { missingEntry: true });
    const { stderr } = run({ status: 1 });
    assert.match(stderr, /missing dist\/index\.js/);
    assert.match(stderr, /Restored the original link/);
    assertOriginalLink(modules);
    const retained = readdirSync(recycle);
    assert.equal(retained.length, 1);
    assertPackages(join(recycle, retained[0], 'node_modules'));
});
