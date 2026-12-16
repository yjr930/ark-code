import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkRequiredFiles, componentReleaseDir, stageReleasePayload } from '../bin/platform.mjs';

const workspace = fileURLToPath(new URL('../../', import.meta.url));
const directoryLink = process.platform === 'win32' ? 'junction' : 'dir';
const component = 'agent-service';
const version = '1.0.0';
const manifest = {
    schemaVersion: 1, component, version, platform: process.platform, architecture: process.arch,
    builtAt: '2026-01-01T00:00:00Z', provides: { serviceApi: 1 }, requires: {},
    piCoreVersion: '1.0.0', sourceCommit: 'fixture', sourceDirty: false
};

async function fixture() {
    const now = new Date().toISOString();
    const time = now.slice(11, 19).replaceAll(':', '');
    const day = join(workspace, '.onetime', now.slice(0, 10));
    await mkdir(day, { recursive: true });
    const prefix = await mkdtemp(join(day, `${time}-service-payload-`));
    const payloadPath = join(prefix, 'source');
    const tmpDir = join(prefix, 'staging');
    return { prefix, component, version, manifest, payloadPath, tmpDir };
}

async function writeService(directory, { withModules = true } = {}) {
    await mkdir(join(directory, 'dist'), { recursive: true });
    await writeFile(join(directory, 'dist', 'index.js'), '');
    await writeFile(join(directory, 'package.json'), '{}');
    await writeFile(join(directory, 'RELEASE.json'), JSON.stringify(manifest));
    if (withModules) {
        const modules = join(directory, 'node_modules');
        const agent = join(modules, '@earendil-works', 'pi-coding-agent');
        await mkdir(agent, { recursive: true });
        await writeFile(join(agent, 'package.json'), '{}');
        await mkdir(join(modules, 'node-pty'));
        await writeFile(join(modules, 'node-pty', 'index.js'), 'module.exports = {};');
    }
}

test('staging rejects missing service dependencies even when the current release has them', async () => {
    const options = await fixture();
    const currentReleasePath = componentReleaseDir(options.prefix, component, '0.9.0');
    await writeService(currentReleasePath);
    await writeService(options.payloadPath, { withModules: false });
    await assert.rejects(stageReleasePayload({ ...options, currentReleasePath }), /node_modules/);
    await assert.rejects(lstat(join(options.tmpDir, 'payload', 'node_modules')), { code: 'ENOENT' });
});

test('staging accepts a self-contained service and its installed files pass rollback validation', async () => {
    const options = await fixture();
    await writeService(options.payloadPath);
    const target = componentReleaseDir(options.prefix, component, version);
    assert.deepEqual(await stageReleasePayload(options), { directory: target, reused: false });
    assert.equal(await checkRequiredFiles(component, target), true);
});

test('rollback validation rejects a linked service release directory', async () => {
    const { prefix, payloadPath } = await fixture();
    await writeService(payloadPath);
    const linked = join(prefix, 'linked-release');
    await symlink(payloadPath, linked, directoryLink);
    await assert.rejects(checkRequiredFiles(component, linked), /real directory.*linked-release/);
});

test('rollback validation rejects node_modules linked to a complete dependency tree', async () => {
    const { prefix, payloadPath } = await fixture();
    const target = componentReleaseDir(prefix, component, version);
    await writeService(payloadPath);
    await writeService(target, { withModules: false });
    await symlink(join(payloadPath, 'node_modules'), join(target, 'node_modules'), directoryLink);
    await assert.rejects(checkRequiredFiles(component, target), /real directory.*node_modules/);
});

test('reuse rejects a nested dependency link outside the required file list', async () => {
    const options = await fixture();
    const target = componentReleaseDir(options.prefix, component, version);
    await writeService(options.payloadPath);
    await writeService(target);
    const link = join(target, 'node_modules', '@earendil-works', 'pi-coding-agent', 'linked-package');
    await symlink(join(options.payloadPath, 'node_modules'), link, directoryLink);
    await assert.rejects(stageReleasePayload(options), /symbolic link.*linked-package/);
});
