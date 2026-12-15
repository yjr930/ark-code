import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs, { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { layoutFor } from './workspace-layout.mjs';

const scripts = dirname(fileURLToPath(import.meta.url));
const stamp = new Date().toISOString();
const day = resolve(scripts, '../../../.onetime', stamp.slice(0, 10));
const mkdir = path => mkdirSync(path, { recursive: true });
mkdir(day);
const suite = mkdtempSync(join(day, `${stamp.slice(11, 19).replaceAll(':', '')}-workspace-layout-`));
const fixture = () => mkdtempSync(join(suite, 'workspace-'));
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const save = (path, value) => { mkdir(dirname(path)); writeFileSync(path, JSON.stringify(value)); };
const created = n => new Date(Date.UTC(2026, 0, n)).toISOString();
function snapshot(layout, stage, name, n, extra = {}) {
    const path = layout.dir(name, stage);
    const entry = { name, version: name, createdAt: created(n), path, ...extra };
    save(join(path, 'version.json'), entry);
    return entry;
}
function log(directory, name, n) {
    const path = join(directory, 'logs', name);
    save(path, {});
    utimesSync(path, new Date(created(n)), new Date(created(n)));
    return path;
}

test('lookup follows stage order, supports explicit destinations, and validates the launcher label and stage', () => {
    const workspace = fixture();
    const layout = layoutFor(workspace);
    const name = '1.2.3+build-a';
    assert.equal(layout.base, join(workspace, 'release'));
    assert.equal(layout.state, join(layout.base, 'state'));
    assert.equal(layout.dir(name), join(layout.base, 'stable/ide', name));
    assert.equal(layout.dir('1.2.3-dev.1+build'), join(layout.base, 'prerelease/ide/1.2.3-dev.1+build'));
    assert.deepEqual(readdirSync(workspace), []);
    for (const stage of ['stable/ide', 'prerelease/ide', 'preview', 'build']) {
        mkdir(layout.dir(name, stage));
        assert.equal(layout.dir(name), join(layout.base, stage, name));
    }
    for (const value of ['../state', '1.0.0\\logs', '1.0.0/../state', '01.0.0', '1.2.3-01', null]) {
        assert.throws(() => layout.dir(value), /SemVer/);
    }
    for (const stage of ['../state', 'state', 'stable/service', 'constructor']) {
        assert.throws(() => layout.dir(name, stage), /stage/);
    }
});

test('legacy installation resolves all snapshots under versions and skips all retention', () => {
    const workspace = fixture();
    const layout = layoutFor(workspace, { legacy: true });
    assert.equal(layout.state, layout.base);
    assert.equal(layout.base, join(workspace, 'versions'));
    for (let n = 1; n <= 4; n++) snapshot(layout, 'build', `1.0.${n}`, n);
    const stages = join(workspace, 'release/stable/service/stage');
    for (let n = 1; n <= 3; n++) mkdir(join(stages, `1.2.${n}`));
    assert.equal(layout.dir('1.0.1'), join(layout.base, '1.0.1'));
    assert.deepEqual(layout.prune().moves, []);
    assert.equal(readdirSync(layout.base).length, 4);
    assert.equal(readdirSync(stages).length, 3);
    assert.equal(existsSync(join(workspace, '.recycle_bin')), false);
});

test('launcher dry run and actual retention agree; stage quotas use creation times and preserve unrelated state', () => {
    const workspace = fixture();
    const layout = layoutFor(workspace);
    const versions = [];
    const expired = [];
    for (const [stage, prefix, quota] of [['build', 1, 2], ['preview', 2, 2], ['prerelease/ide', 3, 3], ['stable/ide', 4, 2]]) {
        for (let n = 1; n <= quota + 1; n++) {
            const entry = snapshot(layout, stage, `${prefix}.0.${n}${prefix === 3 ? '-dev' : ''}`, 10 - n);
            versions.push(entry);
            if (n > quota) expired.push(entry.path);
        }
    }
    const index = join(layout.state, 'index.json');
    const staleEntry = { name: '0.0.1' };
    const unchanged = { roles: { latest: null, backup: null }, extra: { field: true } };
    save(index, { versions: [...versions, staleEntry], ...unchanged });
    const before = readFileSync(index, 'utf8');
    const run = (...args) => JSON.parse(execFileSync(process.execPath, [join(scripts, 'arkcode.mjs'), 'prune', ...args], {
        cwd: workspace, env: { ...process.env, ARKCODE_IDE_ROOT: workspace }, encoding: 'utf8'
    }));
    const preview = run('--dry-run');
    assert.equal(preview.dryRun, true);
    assert.deepEqual(preview.moves, expired.map(source => ({ source, target: null })));
    assert.equal(readFileSync(index, 'utf8'), before);
    assert.ok(expired.every(path => existsSync(path)));
    assert.equal(existsSync(join(workspace, '.recycle_bin')), false);
    const result = run();
    assert.deepEqual(result.skipped, []);
    assert.deepEqual(result.indexes, [index]);
    assert.deepEqual(result.moves.map(move => move.source), expired);
    for (const { source, target } of result.moves) {
        assert.equal(existsSync(source), false);
        assert.equal(read(join(target, 'version.json')).path, source);
        assert.ok(target.startsWith(join(workspace, '.recycle_bin')));
    }
    assert.deepEqual(read(index), { ...unchanged, versions: [...versions.filter(entry => !expired.includes(entry.path)), staleEntry] });
    assert.deepEqual(layout.prune().moves, []);
    assert.equal(readdirSync(join(workspace, '.recycle_bin')).length, 1);
});

test('a failed snapshot move preserves the entry; a failed index publish restores moved snapshots', t => {
    const layout = layoutFor(fixture());
    const versions = [1, 2, 3, 4].map(n => snapshot(layout, 'build', `1.0.${n}`, n));
    const index = join(layout.state, 'index.json');
    save(index, { versions });
    const rename = fs.renameSync;
    let blockPublish = true;
    const mock = t.mock.method(fs, 'renameSync', (source, target) => {
        if (source === versions[0].path || (blockPublish && target === index)) throw new Error('Simulated lock');
        rename(source, target);
    });
    syncBuiltinESMExports();
    try {
        const rollback = layout.prune();
        assert.deepEqual(rollback.moves, []);
        assert.equal(rollback.skipped.length, 2);
        assert.deepEqual(read(index), { versions });
        assert.ok(versions.every(entry => existsSync(entry.path)));
        blockPublish = false;
        const retry = layout.prune();
        assert.deepEqual(retry.moves.map(item => item.source), [versions[1].path]);
        assert.deepEqual(read(index).versions, [versions[0], versions[2], versions[3]]);
    } finally {
        mock.mock.restore();
        syncBuiltinESMExports();
    }
});

test('roles, live PIDs, pending targets and explicit protections count first and may exceed a quota', () => {
    const layout = layoutFor(fixture());
    const versions = [];
    for (let n = 1; n <= 5; n++) {
        versions.push(snapshot(layout, 'prerelease/ide', `1.0.0-dev.${n}`, n));
        versions.push(snapshot(layout, 'build', `2.0.${n}`, n));
        versions.push(snapshot(layout, 'preview', `3.0.${n}`, n));
    }
    const roles = { latest: '1.0.0-dev.1', backup: '1.0.0-dev.2' };
    const pending = { targetVersion: '2.0.1', rollbackVersion: '2.0.2', previousVersion: '2.0.3' };
    const index = join(layout.state, 'index.json');
    save(index, { versions, roles, pending });
    save(join(layout.state, 'running.json'), { instances: [{ name: '3.0.1', pid: process.pid }] });
    const result = layout.prune({ protect: new Set(['3.0.2']) });
    assert.deepEqual(result.skipped, []);
    assert.deepEqual(read(index).versions.map(entry => entry.name), [
        '1.0.0-dev.1', '2.0.1', '3.0.1', '1.0.0-dev.2', '2.0.2', '3.0.2', '2.0.3', '1.0.0-dev.5'
    ]);
    assert.deepEqual(read(index).pending, pending);
    assert.deepEqual(read(index).roles, roles);
});

test('recognized prev backups, associated logs and orphan histories are recycled without touching arbitrary paths', () => {
    const workspace = fixture();
    const layout = layoutFor(workspace);
    const build = join(layout.base, 'build');
    const outside = join(workspace, 'keep.log');
    save(outside, {});
    const old = snapshot(layout, 'build', '1.0.1', 1, { buildLog: outside });
    const current = snapshot(layout, 'build', '1.0.2-dev', 2);
    const suffix = '.prev-2026-01-02T00-00-00-000Z';
    const prev = current.path + suffix;
    save(join(prev, 'version.json'), current);
    const legal = snapshot(layout, 'build', `1.0.3-dev${suffix}`, 3);
    const index = join(layout.state, 'index.json');
    save(index, { versions: [old, current, legal], update: { jobId: 'job1' } });
    const expired = [prev, old.path];
    for (const ext of ['cmd', 'sh', 'log']) {
        expired.push(log(build, `build-1.0.1.${ext}`, 20), log(build, `build-0.0.1.${ext}`, 1));
    }
    const keep = [outside, current.path, legal.path, log(build, 'build-1.0.2-dev.log', 1), log(build, 'build-bad.log', 1),
        log(build, 'build-0.0.2.log', 2), log(build, 'build-0.0.3.log', 3), log(layout.state, 'other.log', 1)];
    for (let n = 1; n <= 5; n++) (n === 2 ? expired : keep).push(log(layout.state, `update-job${n}.log`, n));
    const result = layout.prune();
    assert.deepEqual(result.skipped, []);
    assert.deepEqual(result.moves.map(item => item.source).sort(), expired.sort());
    assert.deepEqual(read(index).versions, [current, legal]);
    for (const path of keep) assert.ok(existsSync(path), path);
});

test('feed and formal reports accompany service log cleanup, preserving feed/stage containers and retained payloads', () => {
    const workspace = fixture();
    const layout = layoutFor(workspace);
    const service = join(layout.base, 'prerelease/service');
    const feed = join(service, 'feed');
    const versions = [];
    const logs = [];
    for (let n = 1; n <= 4; n++) {
        const version = `2.0.0-dev.${n}`;
        versions.push(version);
        mkdir(join(service, 'stage', version));
        mkdir(join(feed, 'agent-service', version));
        logs.push(log(service, `build-service-${version}.log`, 10 - n));
    }
    save(join(feed, 'index.json'), { schemaVersion: 1, components: { 'agent-service': versions } });
    const preview = layout.prune({ dryRun: true });
    assert.deepEqual(preview.moves.map(move => move.source), [logs[0]]);
    assert.equal(preview.feeds.moves.length, 2);
    assert.equal(preview.formal.dryRun, true);
    assert.equal(existsSync(join(workspace, '.recycle_bin')), false);
    const report = layout.prune();
    assert.deepEqual(report.skipped, []);
    assert.equal(report.feeds.moves.length, 2);
    assert.equal(report.formal.dryRun, false);
    assert.deepEqual(readdirSync(join(service, 'stage')), versions.slice(1));
    assert.deepEqual(read(join(feed, 'index.json')).components['agent-service'], versions.slice(1));
    assert.deepEqual(logs.map(path => existsSync(path)), [false, true, true, true]);
});

test('invalid snapshot metadata and junctions cannot displace valid snapshots or redirect moves', () => {
    const workspace = fixture();
    const layout = layoutFor(workspace);
    const outside = join(workspace, 'other');
    mkdir(outside);
    const build = join(layout.base, 'build');
    const oldest = snapshot(layout, 'build', '1.0.1', 1);
    const keep = [snapshot(layout, 'build', '1.0.2', 2).path, snapshot(layout, 'build', '1.0.3', 3).path, outside];
    for (const [i, fields] of [{ name: '1.0.1' }, { version: '1.0.1' }, { createdAt: '2026-02-31T00:00:00Z' },
        { createdAt: 0 }, { path: outside }].entries()) {
        const name = `2.0.${i}`;
        snapshot(layout, 'build', name, 10, fields);
        keep.push(join(build, name));
    }
    const conflict = snapshot(layout, 'build', '2.1.0', 10);
    keep.push(conflict.path);
    save(join(layout.state, 'index.json'), { versions: [{ ...conflict, path: outside }] });
    symlinkSync(outside, join(build, '3.0.0'), 'junction');
    symlinkSync(outside, join(oldest.path, 'node_modules'), 'junction');
    assert.throws(() => layout.dir('3.0.0'), /directory/);
    const result = layout.prune();
    assert.deepEqual(result.moves.map(move => move.source), [oldest.path]);
    assert.equal(result.skipped.length, 7);
    assert.ok(lstatSync(join(build, '3.0.0')).isSymbolicLink());
    assert.ok(lstatSync(join(result.moves[0].target, 'node_modules')).isSymbolicLink());
    for (const path of keep) assert.ok(existsSync(path), path);
});

function handoff() {
    const workspace = fixture();
    const old = layoutFor(workspace, { legacy: true });
    const layout = layoutFor(workspace);
    const running = join(layout.state, 'running.json');
    const oldRunning = join(old.state, 'running.json');
    const marker = join(layout.state, 'legacy-versions.json');
    function install(where, n) {
        const entry = snapshot(where, 'prerelease/ide', `1.0.0-dev.${n}`, n);
        save(join(entry.path, 'package.json'), { version: entry.name });
        save(join(entry.path, 'lib/backend/electron-main.js'), {});
        return entry;
    }
    function register(where, first) {
        const versions = [install(where, first), install(where, first + 1)];
        const roles = { latest: versions[1].name, backup: versions[0].name };
        save(join(where.state, 'index.json'), { versions, roles });
        return { pid: process.pid, name: roles.latest, versionPath: versions[1].path, ready: true };
    }
    const previous = register(old, 1);
    const current = register(layout, 2);
    save(oldRunning, { instances: [] });
    save(running, { instances: [current] });
    mkdir(join(old.base, 'archive'));
    const record = { schemaVersion: 1, pids: [], labels: readdirSync(old.base).sort() };
    return { workspace, layout, old, marker, record, previous, current, running, oldRunning };
}

test('retirement requires an explicit marker and a verified handoff, supports rotated roles and runs once', () => {
    const { workspace, layout, old, marker, record, previous, oldRunning } = handoff();
    assert.equal(layout.prune().retirement.status, 'unmarked');
    assert.ok(existsSync(old.base));
    const dead = Number(execFileSync(process.execPath, ['-p', 'process.pid'], { encoding: 'utf8' }));
    save(oldRunning, { instances: [{ ...previous, pid: dead }] });
    save(marker, { ...record, pids: [dead] });
    // A real snapshot has managed links. Moving its parent must not traverse them.
    const outside = fixture();
    symlinkSync(outside, join(previous.versionPath, 'node_modules'), 'junction');
    const preview = layout.prune({ dryRun: true });
    assert.equal(preview.retirement.status, 'planned');
    assert.ok(existsSync(marker) && existsSync(old.base));
    assert.equal(existsSync(join(workspace, '.recycle_bin')), false);
    const result = layout.prune().retirement;
    assert.equal(result.status, 'retired', result.reason);
    assert.equal(result.source, old.base);
    assert.ok(result.target.startsWith(join(workspace, '.recycle_bin')));
    assert.deepEqual(readdirSync(result.target).sort(), record.labels);
    assert.ok(lstatSync(join(result.target, previous.name, 'node_modules')).isSymbolicLink());
    assert.deepEqual(readdirSync(outside), []);
    assert.equal(dirname(result.marker), dirname(result.target));
    assert.deepEqual(read(result.marker), { ...record, pids: [dead] });
    assert.equal(existsSync(old.base) || existsSync(marker), false);
    assert.equal(layout.prune().retirement.status, 'unmarked');
    assert.equal(readdirSync(join(workspace, '.recycle_bin')).length, 1);
});

test('live legacy PIDs, legacy references in either running file and incomplete readiness defer retirement', () => {
    const { workspace, layout, old, marker, record, previous, current, running, oldRunning } = handoff();
    function deferred() {
        assert.equal(layout.prune().retirement.status, 'deferred');
        assert.ok(existsSync(old.base) && existsSync(marker));
        assert.equal(existsSync(join(workspace, '.recycle_bin')), false);
    }
    save(marker, { ...record, pids: [process.pid] });
    deferred();
    save(marker, record);
    save(oldRunning, { instances: [previous] });
    deferred();
    save(oldRunning, { instances: [] });
    const exited = Number(execFileSync(process.execPath, ['-p', 'process.pid'], { encoding: 'utf8' }));
    for (const instances of [[current, previous], [], [{ ...current, pid: exited }], [{ ...current, ready: false }], [{ ...current, ready: 'true' }],
        [{ ...current, versionPath: old.base }], [{ ...current, name: '1.0.0-dev.2' }]]) {
        save(running, { instances });
        deferred();
    }
    save(running, { instances: [current] });
    save(join(old.base, 'update.lock'), {});
    save(marker, { ...record, labels: readdirSync(old.base).sort() });
    deferred();
});

test('invalid markers, changed entries, unsafe links and invalid roles preserve the legacy directory', () => {
    const { workspace, layout, old, marker, record, current } = handoff();
    function deferred() {
        assert.equal(layout.prune().retirement.status, 'deferred');
        assert.ok(existsSync(old.base) && existsSync(marker));
        assert.equal(existsSync(join(workspace, '.recycle_bin')), false);
    }
    for (const extra of [{ schemaVersion: 2 }, { path: old.base }, { pids: [-1] }, { pids: ['1'] },
        { labels: record.labels.slice(1) }, { labels: [...record.labels].reverse() }]) {
        save(marker, { ...record, ...extra });
        deferred();
    }
    save(marker, record);
    for (const state of [old.state, layout.state]) {
        const path = join(state, 'index.json');
        const index = read(path);
        save(path, { ...index, roles: { latest: index.roles.latest } });
        deferred();
        save(path, { ...index, roles: { ...index.roles, backup: '1.2.3' } });
        deferred();
        save(path, { ...index, versions: [{ ...index.versions[0], path: workspace }, index.versions[1]] });
        deferred();
        save(path, index);
    }
    const backend = join(current.versionPath, 'lib/backend');
    const elsewhere = join(current.versionPath, 'other-backend');
    fs.renameSync(backend, elsewhere);
    symlinkSync(elsewhere, backend, 'junction');
    deferred();
    fs.renameSync(backend, join(current.versionPath, 'backend-link'));
    fs.renameSync(elsewhere, backend);
    save(join(old.base, 'added.json'), {});
    deferred();
    symlinkSync(fixture(), join(old.base, 'linked'), 'junction');
    save(marker, { ...record, labels: readdirSync(old.base).sort() });
    deferred();
});

test('the legacy directory and marker must be real paths, and marker move failure restores versions', t => {
    const { workspace, layout, old, marker, record } = handoff();
    const external = join(workspace, 'other');
    fs.renameSync(old.base, external);
    symlinkSync(external, old.base, 'junction');
    save(marker, record);
    assert.equal(layout.prune().retirement.status, 'deferred');
    assert.ok(lstatSync(old.base).isSymbolicLink());
    fs.renameSync(old.base, join(workspace, 'other-link'));
    fs.renameSync(external, old.base);
    fs.renameSync(marker, join(layout.state, 'original-marker'));
    symlinkSync(fixture(), marker, 'junction');
    assert.equal(layout.prune().retirement.status, 'deferred');
    fs.renameSync(marker, join(layout.state, 'marker-link'));
    save(marker, record);
    const rename = fs.renameSync;
    const mock = t.mock.method(fs, 'renameSync', (source, target) => {
        if (source === marker) throw new Error('Marker locked');
        rename(source, target);
    });
    syncBuiltinESMExports();
    try {
        const result = layout.prune().retirement;
        assert.equal(result.status, 'deferred');
        assert.equal(result.reason, 'Marker locked');
        assert.deepEqual(readdirSync(old.base).sort(), record.labels);
        assert.deepEqual(read(marker), record);
    } finally {
        mock.mock.restore();
        syncBuiltinESMExports();
    }
});

test('unsafe state, stage ancestors, recycle locations and unreadable controls fail closed', () => {
    for (const part of ['release/state', 'release/prerelease', '.recycle_bin']) {
        const workspace = fixture();
        const layout = layoutFor(workspace);
        const external = fixture();
        const oldest = snapshot(layout, 'build', '1.0.0', 1);
        snapshot(layout, 'build', '1.0.1', 2);
        snapshot(layout, 'build', '1.0.2', 3);
        symlinkSync(external, join(workspace, part), 'junction');
        if (part === 'release/state') assert.throws(() => layoutFor(workspace), /directory/);
        if (part === 'release/prerelease') assert.throws(() => layout.dir('1.0.0-dev'), /directory/);
        const result = layout.prune();
        assert.ok(result.skipped.length);
        assert.ok(existsSync(oldest.path));
        assert.deepEqual(readdirSync(external), []);
    }
    const layout = layoutFor(fixture());
    const oldest = snapshot(layout, 'build', '1.0.0', 1);
    snapshot(layout, 'build', '1.0.1', 2);
    snapshot(layout, 'build', '1.0.2', 3);
    save(join(layout.state, 'running.json'), { instances: {} });
    assert.ok(layout.prune().skipped.length);
    save(join(layout.state, 'running.json'), { instances: [] });
    writeFileSync(join(layout.state, 'index.json'), '{');
    assert.ok(layout.prune().skipped.length);
    assert.ok(existsSync(oldest.path));
});
