import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { stageServiceRelease } from '../install.mjs';
import { checkRequiredFiles, componentReleaseDir, pruneInstalledPrefix, readComponents, resolveInstalledWebDirectory, stageReleasePayload, validateRegistry, writeComponents } from '../bin/platform.mjs';

const workspace = fileURLToPath(new URL('../../', import.meta.url));
const directoryLink = process.platform === 'win32' ? 'junction' : 'dir';
const component = 'agent-service';
const version = '1.0.0';
const manifest = {
    schemaVersion: 1, component, version, platform: process.platform, architecture: process.arch,
    builtAt: '2026-01-01T00:00:00Z', provides: { serviceApi: 2 }, requires: {},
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

async function writeService(directory, { withModules = true, withWeb = true } = {}) {
    await mkdir(join(directory, 'dist'), { recursive: true });
    await writeFile(join(directory, 'dist', 'index.js'), '');
    await writeFile(join(directory, 'package.json'), '{}');
    await writeFile(join(directory, 'RELEASE.json'), JSON.stringify(manifest));
    if (withWeb) {
        const web = join(directory, 'dist', 'agents-web');
        await mkdir(join(web, 'assets'), { recursive: true });
        await writeFile(join(web, 'index.html'), '<html></html>');
        await writeFile(join(web, 'arkcode.svg'), '<svg></svg>');
    }
    if (withModules) {
        const modules = join(directory, 'node_modules');
        const agent = join(modules, '@earendil-works', 'pi-coding-agent');
        await mkdir(agent, { recursive: true });
        await writeFile(join(agent, 'package.json'), '{}');
        await mkdir(join(modules, 'node-pty'));
        await writeFile(join(modules, 'node-pty', 'index.js'), 'module.exports = {};');
    }
}

test('service validation requires the merged Web UI files under dist/agents-web', async () => {
    const { payloadPath } = await fixture();
    await writeService(payloadPath, { withWeb: false });
    await assert.rejects(checkRequiredFiles(component, payloadPath), /dist\/agents-web\/index\.html/);
    const web = join(payloadPath, 'dist', 'agents-web');
    await mkdir(web, { recursive: true });
    await writeFile(join(web, 'index.html'), '<html></html>');
    await writeFile(join(web, 'arkcode.svg'), '<svg></svg>');
    await assert.rejects(checkRequiredFiles(component, payloadPath), /dist\/agents-web\/assets/);
    await mkdir(join(web, 'assets'));
    assert.equal(await checkRequiredFiles(component, payloadPath), true);
});

test('installed runtime resolves the merged Web UI before the legacy split directory', async () => {
    const { prefix } = await fixture();
    const release = componentReleaseDir(prefix, component, version);
    await writeService(release, { withModules: false, withWeb: false });
    const legacy = join(prefix, 'releases', 'agents-web', version);
    await mkdir(legacy, { recursive: true });
    await writeFile(join(legacy, 'index.html'), 'legacy');
    assert.equal(resolveInstalledWebDirectory(prefix, release), legacy);
    const merged = join(release, 'dist', 'agents-web');
    await mkdir(merged, { recursive: true });
    await writeFile(join(merged, 'index.html'), 'merged');
    assert.equal(resolveInstalledWebDirectory(prefix, release), merged);
    const missing = componentReleaseDir(prefix, component, '1.0.1');
    assert.throws(() => resolveInstalledWebDirectory(prefix, missing, '1.0.1'), /has no Web UI/);
});

test('legacy components.json with agent-web is readable and normalized when written', async () => {
    const { prefix } = await fixture();
    const now = new Date().toISOString();
    const currentService = join(prefix, 'releases', 'agent-service', '0.8.1-dev.16');
    const currentWeb = join(prefix, 'releases', 'agents-web', '0.8.1-dev.16');
    const targetService = join(prefix, 'releases', 'agent-service', '0.8.1-dev.17');
    const targetWeb = join(prefix, 'releases', 'agents-web', '0.8.1-dev.17');
    const legacy = {
        schemaVersion: 1,
        servicePrefix: prefix,
        updatedAt: now,
        components: {
            'agent-service': { version: '0.8.1-dev.16', serviceApi: 1, current: currentService, previous: null, installedAt: now, failed: null },
            'agent-web': { version: '0.8.1-dev.16', serviceApi: null, current: currentWeb, previous: null, installedAt: now, failed: null },
            ide: { version: null, serviceApi: null, current: null, previous: null, installedAt: null, failed: null }
        },
        pending: {
            jobId: 'legacy-job',
            component: 'agent-service',
            action: 'update',
            targetVersion: '0.8.1-dev.17',
            targetPath: targetService,
            rollbackVersion: '0.8.1-dev.16',
            rollbackPath: currentService,
            previousVersion: null,
            previousPath: null,
            startedAt: now,
            pid: 1234,
            log: join(prefix, 'logs', 'update-legacy-job.log'),
            webPayload: {
                targetVersion: '0.8.1-dev.17',
                targetPath: targetWeb,
                rollbackVersion: '0.8.1-dev.16',
                rollbackPath: currentWeb
            }
        }
    };
    await writeFile(join(prefix, 'components.json'), JSON.stringify(legacy));
    assert.doesNotThrow(() => validateRegistry(legacy, prefix));
    const read = await readComponents(prefix);
    assert.equal(read.components['agent-web'], undefined);
    assert.equal(read.pending.webPayload, undefined);
    await writeComponents(prefix, legacy);
    const normalized = JSON.parse(await readFile(join(prefix, 'components.json'), 'utf8'));
    assert.equal(normalized.components['agent-web'], undefined);
    assert.deepEqual(Object.keys(normalized.components).sort(), ['agent-service', 'ide']);
    assert.equal(normalized.pending.webPayload, undefined);
    assert.equal(normalized.pending.jobId, 'legacy-job');
});

test('installed prune ignores legacy agent-web directories and drops the feed index entry', async () => {
    const { prefix } = await fixture();
    const now = new Date().toISOString();
    const currentService = join(prefix, 'releases', 'agent-service', '1.0.0');
    const legacyWeb = join(prefix, 'releases', 'agents-web', '0.8.1-dev.16');
    const legacyFeedWeb = join(prefix, 'feed', 'agent-web', '0.8.1-dev.16');
    await mkdir(currentService, { recursive: true });
    await mkdir(join(prefix, 'releases', 'agent-service', '0.9.0'), { recursive: true });
    await mkdir(legacyWeb, { recursive: true });
    await mkdir(legacyFeedWeb, { recursive: true });
    await mkdir(join(prefix, 'feed', 'agent-service', '1.0.0'), { recursive: true });
    await mkdir(join(prefix, 'feed', 'agent-service', '0.9.0'), { recursive: true });
    await writeFile(join(prefix, 'components.json'), JSON.stringify({
        schemaVersion: 1,
        servicePrefix: prefix,
        updatedAt: now,
        components: {
            'agent-service': { version: '1.0.0', serviceApi: 1, current: currentService, previous: null, installedAt: now, failed: null },
            'agent-web': { version: '0.8.1-dev.16', serviceApi: null, current: legacyWeb, previous: null, installedAt: now, failed: null },
            ide: { version: null, serviceApi: null, current: null, previous: null, installedAt: null, failed: null }
        },
        pending: null
    }));
    await writeFile(join(prefix, 'feed', 'index.json'), JSON.stringify({
        schemaVersion: 1,
        components: { 'agent-service': ['1.0.0', '0.9.0'], 'agent-web': ['0.8.1-dev.16'] }
    }));
    const report = await pruneInstalledPrefix(prefix);
    assert.deepEqual(report.skipped, []);
    assert.equal((await lstat(join(prefix, 'releases', 'agent-service', '0.9.0')).catch(() => null)), null);
    assert.ok((await lstat(currentService)).isDirectory());
    assert.ok((await lstat(legacyWeb)).isDirectory());
    assert.ok((await lstat(legacyFeedWeb)).isDirectory());
    const index = JSON.parse(await readFile(join(prefix, 'feed', 'index.json'), 'utf8'));
    assert.equal(index.components['agent-web'], undefined);
    assert.deepEqual(Object.keys(index.components), ['agent-service']);
});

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

test('installer stages optional native helpers and skills independently from the service archive', async () => {
    const suffix = process.platform === 'win32' ? '.exe' : '';
    const helpers = ['source_status', 'session_search', 'arkcode-pty-host'].map(name => name + suffix);
    const entries = {
        native: [...helpers, 'rust-pty.cjs'],
        skills: ['example/SKILL.md']
    };
    for (const included of [[], ['skills'], ['native'], ['skills', 'native']]) {
        const { prefix, payloadPath, tmpDir } = await fixture();
        await writeService(payloadPath);
        await mkdir(join(payloadPath, 'scripts'));
        await writeFile(join(payloadPath, 'scripts', 'setup.mjs'), '');
        for (const entry of included) {
            for (const file of entries[entry]) {
                const path = join(payloadPath, entry, file);
                await mkdir(dirname(path), { recursive: true });
                await writeFile(path, file);
            }
        }
        const release = await stageServiceRelease(prefix, manifest, tmpDir, payloadPath);
        assert.equal(release, componentReleaseDir(prefix, component, version));
        for (const [entry, files] of Object.entries(entries)) {
            if (!included.includes(entry)) {
                await assert.rejects(lstat(join(release, entry)), { code: 'ENOENT' });
                continue;
            }
            for (const file of files) {
                assert.equal(await readFile(join(release, entry, file), 'utf8'), file);
            }
        }
    }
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
