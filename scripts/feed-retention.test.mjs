import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildOutput } from './build-release.mjs';
import { copyIdeSnapshot, latestIdeDirectory, releaseComponent } from './component-release.mjs';
import { packagePaths, pruneFeeds, publishFiles, readFeedIndex, withPackageWork } from './feed-retention.mjs';

const workspace = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const now = new Date().toISOString();
const day = join(workspace, '.onetime', now.slice(0, 10));
const mkdir = directory => mkdirSync(directory, { recursive: true });
mkdir(day);
const fixtures = mkdtempSync(join(day, `${now.slice(11, 19).replaceAll(':', '')}-feed-retention-`));
const fixture = () => mkdtempSync(join(fixtures, 'workspace-'));
const save = (file, data) => { mkdir(dirname(file)); writeFileSync(file, JSON.stringify(data)); };
const dev = ['1.0.0-dev.1', '1.0.0-dev.2', '1.0.0-dev.9', '1.0.0-dev.10'];
const stable = ['1.0.0', '1.0.2', '1.0.10'];

function seed(base, component, versions) {
    const paths = packagePaths(base, component, versions[0]);
    const index = join(paths.feed, 'index.json');
    const data = readFeedIndex(index);
    data.components[component] = versions;
    data.extra = 'preserve';
    for (const version of versions) {
        mkdir(join(paths.feed, component, version));
        mkdir(packagePaths(base, component, version).stage);
    }
    save(index, data);
    return { ...paths, index };
}

test('local defaults separate channels and IDE feeds; CI and explicit outputs take precedence', () => {
    const base = fixture();
    const app = join(base, 'app');
    const service = packagePaths(base, 'service', dev[0]);
    const web = packagePaths(base, 'web', stable[0]);
    assert.equal(service.feed, join(base, 'release', 'prerelease', 'service', 'feed'));
    assert.equal(web.feed, join(base, 'release', 'stable', 'service', 'feed'));
    assert.equal(packagePaths(base, 'ide', stable[0]).feed, join(base, 'release', 'stable', 'ide', 'feed'));
    assert.equal(buildOutput(app, service, null, {}), join(base, 'release', 'prerelease', 'service', 'stage', dev[0]));
    assert.equal(buildOutput(app, web, null, { CI: 'true' }), join(app, 'dist', 'release'));
    assert.equal(buildOutput(app, web, 'custom', { GITHUB_ACTIONS: 'true' }), join(app, 'custom'));
    assert.throws(() => packagePaths(base, 'web', '../escape'));
});

test('dry-run plans the same moves without writes; prune updates indexes and recycles whole version directories', () => {
    const base = fixture();
    const service = seed(base, 'agent-service', dev);
    seed(base, 'agent-web', dev.slice(0, 3));
    const ide = seed(base, 'ide', stable);
    const probe = pruneFeeds(base, { dryRun: true });
    assert.equal(probe.moves.length, 3); // old service, old IDE and its stage; web still uses the old service stage
    assert.equal(probe.indexes.length, 2);
    assert.equal(existsSync(join(base, '.recycle_bin')), false);
    assert.deepEqual(readFeedIndex(ide.index).components.ide, stable);
    assert.ok(probe.moves.every(move => existsSync(move.source)));
    const report = pruneFeeds(base);
    assert.deepEqual(report.skipped, []);
    assert.deepEqual(report.moves.map(move => move.source), probe.moves.map(move => move.source));
    for (const { source, target } of report.moves) {
        assert.equal(existsSync(source), false);
        assert.ok(target.startsWith(join(base, '.recycle_bin')) && existsSync(target));
    }
    assert.equal(readFeedIndex(service.index).extra, 'preserve');
    assert.deepEqual(readFeedIndex(service.index).components['agent-service'], dev.slice(1));
    assert.deepEqual(readFeedIndex(service.index).components['agent-web'], dev.slice(0, 3));
    assert.ok(existsSync(service.stage));
    assert.deepEqual(readFeedIndex(ide.index).components.ide, stable.slice(1));
    const batches = readdirSync(join(base, '.recycle_bin'));
    assert.deepEqual(pruneFeeds(base).moves, []);
    assert.deepEqual(readdirSync(join(base, '.recycle_bin')), batches);
});

test('an explicit managed feed publishes, then removes expired versions and stale index entries', async () => {
    const base = fixture();
    const paths = seed(base, 'agent-service', dev.slice(0, 3));
    const next = packagePaths(base, 'service', dev[3]);
    const payload = join(next.feed, 'agent-service', dev[3], 'archive');
    await withPackageWork(next, 'feed', paths.feed, async (work, managed) => {
        assert.equal(managed, true);
        const archive = join(work, 'archive');
        save(archive, 'ready');
        const value = readFeedIndex(paths.index);
        value.components['agent-service'].push(dev[3], '1.0.0-dev.11');
        publishFiles(work, [[archive, payload]], { path: paths.index, value });
    });
    assert.equal(JSON.parse(readFileSync(payload, 'utf8')), 'ready');
    assert.deepEqual(readFeedIndex(paths.index).components['agent-service'], dev.slice(1));
    assert.equal(existsSync(paths.stage), false);
});

test('stage-only builds are bounded; malformed directories and other channels stay intact', () => {
    const base = fixture();
    const stage = dirname(packagePaths(base, 'service', dev[0]).stage);
    for (const version of [...dev, stable[0], '.work', '1.2.3-dev.01']) mkdir(join(stage, version));
    const report = pruneFeeds(base);
    assert.deepEqual(report.moves.map(move => move.source), [join(stage, dev[0])]);
    assert.equal(readdirSync(stage).length, 6);
});

test('unsafe indexes, links and redirected recycle locations leave original payloads intact', () => {
    for (const fault of ['json', 'version', 'component', 'recycle', 'incomplete']) {
        const base = fixture();
        const paths = seed(base, 'agent-service', stable);
        if (fault === 'json') writeFileSync(paths.index, '{');
        if (fault === 'incomplete') save(join(paths.stage, '.tmp-archive'), 'partial');
        if (fault === 'version') save(paths.index, { schemaVersion: 1, components: { 'agent-service': ['../escape'] } });
        if (fault === 'component') {
            const linked = join(paths.feed, 'agent-web');
            symlinkSync(paths.directory, linked, 'junction');
            save(paths.index, { schemaVersion: 1, components: { 'agent-service': stable, 'agent-web': stable } });
        }
        if (fault === 'recycle') symlinkSync(paths.directory, join(base, '.recycle_bin'), 'junction');
        const original = readFileSync(paths.index, 'utf8');
        const report = pruneFeeds(base);
        assert.equal(report.skipped.length, 1);
        assert.deepEqual(report.moves, []);
        assert.equal(readFileSync(paths.index, 'utf8'), original);
        assert.ok(existsSync(paths.stage));
    }
});

test('managed writes lock the whole family, protect newly published versions and recycle failed work', async () => {
    const base = fixture();
    const paths = seed(base, 'agent-service', stable);
    await withPackageWork(paths, 'feed', paths.feed, async (work, managed) => {
        assert.ok(managed && existsSync(work));
        assert.equal(pruneFeeds(base).skipped.length, 1);
        await assert.rejects(withPackageWork(paths, 'stage', paths.stage, async () => {}), /EEXIST/);
    });
    assert.deepEqual(readFeedIndex(paths.index).components['agent-service'], [stable[0], stable[2]]);
    assert.ok(existsSync(paths.stage));
    await assert.rejects(withPackageWork(paths, 'stage', paths.stage, async work => {
        writeFileSync(join(work, 'unfinished'), 'partial');
        throw new Error('build interrupted');
    }), /build interrupted/);
    assert.equal(existsSync(join(paths.directory, '.packaging')), false);
    const recycled = join(base, '.recycle_bin');
    assert.ok(readdirSync(recycled).some(batch => existsSync(join(recycled, batch, '.packaging', 'unfinished'))));
});

test('custom destinations preserve all versions; failed publication restores the previous files', async () => {
    const base = fixture();
    const paths = seed(base, 'agent-service', stable);
    const destination = join(base, 'custom');
    const target = join(destination, 'artifact');
    save(target, 'previous');
    const custom = seed(destination, 'agent-service', stable);
    await withPackageWork(paths, 'feed', destination, async (work, managed) => {
        assert.equal(managed, false);
        const next = join(work, 'archive');
        save(next, 'new');
        assert.throws(() => publishFiles(work, [[next, target]], { path: join(work, 'missing', 'index.json'), value: {} }));
        assert.equal(JSON.parse(readFileSync(target, 'utf8')), 'previous');
    });
    assert.deepEqual(readFeedIndex(paths.index).components['agent-service'], stable);
    assert.deepEqual(readFeedIndex(custom.index).components['agent-service'], stable);
});

test('the IDE copy materializes launcher links and rejects unrelated external links', () => {
    const base = fixture();
    const app = join(base, 'app');
    const snapshot = join(packagePaths(base, 'ide', dev[0]).directory, dev[0]);
    const target = join(base, 'copy');
    const modules = join(app, 'node_modules');
    const enabled = join(snapshot, 'plugins-enabled');
    mkdir(enabled);
    mkdir(modules);
    save(join(app, 'packages', 'example', 'package.json'), { version: dev[0] });
    save(join(app, 'plugins', 'example', 'plugin.json'), {});
    symlinkSync(join(app, 'packages', 'example'), join(modules, 'example'), 'junction');
    symlinkSync(modules, join(snapshot, 'node_modules'), 'junction');
    symlinkSync(enabled, join(snapshot, 'plugins'), 'junction');
    symlinkSync(join(app, 'plugins', 'example'), join(enabled, 'example'), 'junction');
    copyIdeSnapshot(snapshot, target, app);
    for (const dir of ['plugins', 'plugins-enabled', 'node_modules']) {
        assert.equal(lstatSync(join(target, dir, 'example')).isDirectory(), true);
    }
    mkdir(join(base, 'other'));
    symlinkSync(join(base, 'other'), join(enabled, 'foreign'), 'junction');
    assert.throws(() => copyIdeSnapshot(snapshot, join(base, 'rejected'), app), /outside the payload/);
});

test('stable IDE packaging selects the indexed app version while latest stays prerelease', async () => {
    const base = fixture();
    const appRoot = join(base, 'app');
    const version = stable[0];
    const snapshot = join(base, 'release', 'stable', 'ide', version);
    const latest = join(base, 'release', 'prerelease', 'ide', dev[0]);
    const index = join(base, 'release', 'state', 'index.json');
    const roles = { latest: dev[0] };
    const versions = [{ name: dev[0], path: latest }, { name: version, path: snapshot }];
    mkdir(snapshot);
    mkdir(latest);
    save(index, { roles, versions });
    assert.equal(latestIdeDirectory(base, version), snapshot);
    assert.equal(latestIdeDirectory(base, dev[0]), latest);
    save(join(appRoot, 'package.json'), { version });
    for (const name of ['agent-service', 'agents-web']) save(join(appRoot, 'packages', name, 'package.json'), { version: dev[0] });
    // Stop at payload validation so the fixture never invokes an archiver.
    await assert.rejects(releaseComponent({ appRoot, component: 'ide' }), error =>
        error.message.includes(join(snapshot, 'lib', 'backend', 'electron-main.js')));
    assert.deepEqual(JSON.parse(readFileSync(index, 'utf8')), { roles, versions });
    save(index, { versions });
    assert.equal(latestIdeDirectory(base, version), snapshot);
    assert.throws(() => latestIdeDirectory(base, dev[0]), /latest IDE/);
    save(index, { roles, versions: [...versions, versions[1]] });
    assert.throws(() => latestIdeDirectory(base, version), /Invalid IDE snapshot path/);
    save(index, { roles, versions: [{ name: version, path: latest }] });
    assert.throws(() => latestIdeDirectory(base, version), /Invalid IDE snapshot path/);
});

test('IDE packaging validates the indexed latest directory and uses the independent IDE version', async () => {
    const base = fixture();
    const version = dev[0];
    const ide = packagePaths(base, 'ide', version);
    const snapshot = join(ide.directory, version);
    const index = join(base, 'release', 'state', 'index.json');
    const record = path => save(index, { roles: { latest: version }, versions: [{ name: version, path }] });
    mkdir(snapshot);
    record(snapshot);
    assert.equal(latestIdeDirectory(base, version), snapshot);
    assert.throws(() => latestIdeDirectory(base, dev[1]), /latest IDE/);
    assert.throws(() => latestIdeDirectory(base, stable[0]), /Invalid IDE snapshot path/);
    const linked = join(ide.directory, dev[1]);
    symlinkSync(snapshot, linked, 'junction');
    save(index, { roles: { latest: dev[1] }, versions: [{ name: dev[1], path: linked }] });
    assert.throws(() => latestIdeDirectory(base, dev[1]), /real directory/);
    record(join(base, 'other', version));
    assert.throws(() => latestIdeDirectory(base, version), /Invalid IDE snapshot path/);
    const appRoot = join(base, 'app');
    save(join(appRoot, 'package.json'), { version });
    for (const name of ['agent-service', 'agents-web']) save(join(appRoot, 'packages', name, 'package.json'), { version: stable[0] });
    await assert.rejects(releaseComponent({ appRoot, component: 'ide' }), /Invalid IDE snapshot path/);
    assert.equal(existsSync(join(ide.directory, '.packaging')), false);
});
