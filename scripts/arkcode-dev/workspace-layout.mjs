/** Snapshot lookup and synchronous retention for the development launcher. */
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { isStableVersion, validateVersion } from '../../bin/platform.mjs';
import { checkDirectory, pruneFeeds } from '../feed-retention.mjs';
import { pruneFormal } from '../formal-retention.mjs';

const stages = new Map([['build', 2], ['preview', 2], ['prerelease/ide', 3], ['stable/ide', 2]]);
const stat = path => lstatSync(path, { throwIfNoEntry: false });
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const key = name => name.toLowerCase(); // Protect aliases on case-insensitive volumes.
const newest = (a, b) => b.time - a.time || b.name.localeCompare(a.name, 'en', { numeric: true });

function label(name) {
    try { return validateVersion(name); } catch { return undefined; }
}

function regularFile(path) {
    const info = stat(path);
    if (info && !info.isFile()) throw new Error(`Expected a regular file: ${path}`);
    return info;
}

function readObject(path, fallback) {
    if (!regularFile(path)) return fallback;
    const value = JSON.parse(readFileSync(path, 'utf8'));
    if (!object(value)) throw new Error(`Invalid metadata: ${path}`);
    return value;
}

function alive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) throw new Error('Invalid running instance pid');
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return error.code !== 'ESRCH';
    }
}

function protections(index, running, protect) {
    const { roles = {}, versions = [], pending } = index;
    const { instances = [] } = running;
    if (!object(roles) || !Array.isArray(versions) || !Array.isArray(instances)
        || (pending != null && !object(pending)) || versions.some(entry => !label(entry?.name))) {
        throw new Error('Invalid release index or running instances');
    }
    const names = new Set();
    for (const name of [...protect, roles.latest, roles.backup, pending?.targetVersion, pending?.rollbackVersion, pending?.previousVersion]) {
        if (name != null) names.add(key(validateVersion(name)));
    }
    for (const entry of instances) {
        if (!alive(entry?.pid)) continue;
        names.add(key(validateVersion(entry.name)));
        if (entry.versionPath) names.add(key(basename(entry.versionPath)));
    }
    return names;
}

function timestamp(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value)) return NaN;
    const time = Date.parse(value);
    return Number.isFinite(time) && new Date(time).toISOString().startsWith(value.slice(0, 19)) ? time : NaN;
}

// A prerelease label can itself end in .prev-<timestamp>. Only the original name
// in version.json distinguishes an archived directory from a snapshot with that label.
function snapshot(directory, name) {
    const previous = /^(.*)\.prev-(\d{4}-\d\d-\d\dT\d\d)-(\d\d)-(\d\d)-(\d{3}Z)$/.exec(name);
    if (!label(name) && !label(previous?.[1])) return;
    const source = join(directory, name);
    if (!stat(source)?.isDirectory()) throw new Error('Expected a snapshot directory without links');
    const metadata = readObject(join(source, 'version.json'));
    const time = timestamp(metadata?.createdAt);
    const original = metadata?.name;
    if (!label(original) || !Number.isFinite(time) || (metadata.version !== undefined && metadata.version !== original)) {
        throw new Error('Invalid version.json');
    }
    const backup = original !== name;
    if (backup && (previous?.[1] !== original || !Number.isFinite(timestamp(`${previous[2]}:${previous[3]}:${previous[4]}.${previous[5]}`)))) {
        throw new Error('Snapshot name does not match version.json');
    }
    if (metadata.path !== undefined && (!isAbsolute(metadata.path)
        || (relative(source, metadata.path) !== '' && relative(join(directory, original), metadata.path) !== ''))) {
        throw new Error('Unexpected snapshot path in version.json');
    }
    return { name, source, time, backup, original };
}

function planSnapshots(workspace, directory, limit, protectedNames, indexed, report, plan) {
    const candidates = [];
    const keep = new Set(protectedNames);
    const removed = new Set();
    if (checkDirectory(workspace, directory)) {
        for (const name of readdirSync(directory)) {
            try {
                const item = snapshot(directory, name);
                if (!item) continue;
                if (item.backup) {
                    if (!keep.has(key(name)) && !protectedNames.has(key(item.original))) plan.push(item);
                    continue;
                }
                const path = indexed.get(name)?.path;
                if (path !== undefined && (!isAbsolute(path) || relative(item.source, path) !== '')) {
                    throw new Error('Unexpected snapshot path in index.json');
                }
                candidates.push(item);
            } catch (error) {
                keep.add(key(name));
                report.skipped.push({ source: join(directory, name), reason: error.message });
            }
        }
    }
    // Protected snapshots consume slots, even if they predate every other build.
    let slots = limit - candidates.filter(item => keep.has(key(item.name))).length;
    for (const item of candidates.sort(newest)) {
        if (keep.has(key(item.name))) continue;
        if (slots-- > 0) keep.add(key(item.name));
        else {
            removed.add(key(item.name));
            plan.push(item);
        }
    }
    planLogs(workspace, directory, /^build-(.+)\.(?:log|cmd|sh)$/, limit, keep, removed, plan);
}

// Keep scripts with their build log. Orphaned/failed attempts have their own
// bounded diagnostic history, independent of the count of successful builds.
function planLogs(workspace, directory, pattern, limit, keep, removed, plan) {
    const logs = join(directory, 'logs');
    if (!checkDirectory(workspace, logs)) return;
    const groups = new Map();
    for (const name of readdirSync(logs)) {
        const id = pattern.exec(name)?.[1];
        if (!id || (name.startsWith('build-') && !label(id)) || keep.has(key(id))) continue;
        const source = join(logs, name);
        const info = stat(source);
        if (!info?.isFile()) continue;
        const group = groups.get(id) ?? { name: id, time: 0, files: [] };
        group.time = Math.max(group.time, info.mtimeMs);
        group.files.push({ source, file: true });
        groups.set(id, group);
    }
    for (const group of [...groups.values()].sort(newest)) {
        if (removed.has(key(group.name)) || limit-- <= 0) plan.push(...group.files);
    }
}

function planServiceLogs(workspace, base, feeds, plan) {
    const directory = join(base, 'prerelease', 'service');
    if (!checkDirectory(workspace, directory) || stat(join(directory, '.packaging'))) return;
    const removed = new Set(feeds.moves.filter(({ source }) => dirname(source) === join(directory, 'stage')
        || dirname(source) === join(directory, 'feed', 'agent-service')).map(({ source }) => key(basename(source))));
    const keep = new Set();
    for (const parent of [join(directory, 'stage'), join(directory, 'feed', 'agent-service')]) {
        if (!checkDirectory(workspace, parent)) continue;
        for (const name of readdirSync(parent)) {
            if (label(name) && !removed.has(key(name))) keep.add(key(name));
        }
    }
    planLogs(workspace, directory, /^build-service-(.+)\.(?:log|cmd|sh)$/, 3, keep, removed, plan);
}

function applyPlan(workspace, state, index, running, plan, report) {
    if (!plan.length) return;
    const indexPath = join(state, 'index.json');
    const recycle = join(workspace, '.recycle_bin');
    checkDirectory(workspace, recycle);
    let batch;
    if (!report.dryRun) {
        checkDirectory(workspace, state);
        if (JSON.stringify(index) !== JSON.stringify(readObject(indexPath, {}))
            || JSON.stringify(running) !== JSON.stringify(readObject(join(state, 'running.json'), {}))) {
            throw new Error('Release state changed during retention');
        }
        mkdirSync(recycle, { recursive: true });
        batch = mkdtempSync(join(recycle, `snapshots-${Date.now()}-`));
    }
    const removed = new Set();
    for (const { source, name, backup, file } of plan) {
        try {
            let target = null;
            if (batch) {
                checkDirectory(workspace, dirname(source));
                const info = stat(source);
                if (!(file ? info?.isFile() : info?.isDirectory())) throw new Error('Source changed during retention');
                target = join(batch, relative(workspace, source));
                mkdirSync(dirname(target), { recursive: true });
                renameSync(source, target);
            }
            report.moves.push({ source, target });
            if (!file && !backup) removed.add(name);
        } catch (error) {
            report.skipped.push({ source, reason: error.message });
        }
    }
    const versions = (index.versions ?? []).filter(entry => !removed.has(entry.name));
    if (versions.length === (index.versions ?? []).length) return;
    if (batch) {
        try {
            const temporary = join(batch, 'index.tmp');
            writeFileSync(temporary, `${JSON.stringify({ ...index, versions }, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
            checkDirectory(workspace, state);
            if (JSON.stringify(index) !== JSON.stringify(readObject(indexPath, {}))) throw new Error('Release index changed');
            renameSync(temporary, indexPath);
        } catch (error) {
            for (const { source, target } of report.moves.reverse()) renameSync(target, source);
            report.moves.length = 0;
            throw error;
        }
    }
    report.indexes.push(indexPath);
}

// Both installations must still have usable roles. They can name different builds
// after a prerelease. Derive every path from the layout, never from a state file.
function retirementIndex(workspace, state, locate) {
    const index = readObject(join(state, 'index.json'));
    const { latest, backup } = index?.roles ?? {};
    if (!Array.isArray(index?.versions) || index.pending != null || !label(latest) || !label(backup)
        || key(latest) === key(backup) || stat(join(state, 'update.lock'))) {
        throw new Error(`Missing roles or unfinished update: ${state}`);
    }
    const entries = new Map();
    for (const entry of index.versions) {
        if (!label(entry?.name) || entries.has(entry.name) || entry.version !== entry.name
            || entry.path !== locate(entry.name) || !Number.isFinite(timestamp(entry.createdAt))) {
            throw new Error(`Invalid version index: ${state}`);
        }
        entries.set(entry.name, entry);
    }
    function verify(name) {
        const entry = entries.get(name);
        if (!entry || entry.status === 'failed') throw new Error(`Missing usable snapshot in ${state}`);
        const directory = locate(name);
        const item = snapshot(dirname(directory), name);
        const backend = join(directory, 'lib', 'backend');
        if (item.backup || item.time !== timestamp(entry.createdAt) || !regularFile(join(directory, 'package.json'))
            || !checkDirectory(workspace, backend) || !regularFile(join(backend, 'electron-main.js'))) {
            throw new Error(`Incomplete snapshot: ${directory}`);
        }
        return directory;
    }
    verify(latest);
    verify(backup);
    return verify;
}

function checkLegacyEntries(workspace, source, labels) {
    if (!checkDirectory(workspace, source)) throw new Error('Legacy directory missing');
    const entries = readdirSync(source, { withFileTypes: true });
    if (entries.some(entry => (!entry.isDirectory() && !entry.isFile()) || /\.lock$/i.test(entry.name))
        || JSON.stringify(entries.map(entry => entry.name).sort()) !== JSON.stringify(labels)) {
        throw new Error('Legacy directory changed, linked or locked');
    }
}

function checkHandoff(workspace, state, dir, source, marker) {
    if (marker.schemaVersion !== 1 || Object.keys(marker).length !== 3 || !Array.isArray(marker.labels)
        || !Array.isArray(marker.pids) || marker.pids.some(pid => !Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff)) {
        throw new Error('Invalid legacy migration marker');
    }
    if (marker.pids.some(alive)) throw new Error('A recorded legacy process is still running');
    checkLegacyEntries(workspace, source, marker.labels);
    retirementIndex(workspace, source, name => join(source, name));
    const verify = retirementIndex(workspace, state, dir);
    let ready = false;
    for (const directory of [source, state]) {
        const running = readObject(join(directory, 'running.json'));
        if (!Array.isArray(running?.instances)) throw new Error(`Invalid running instances: ${directory}`);
        for (const instance of running.instances) {
            if (!alive(instance?.pid)) continue;
            // A stale or unknown live path is not evidence that versions/ is unused.
            if (!label(instance.name) || instance.versionPath !== dir(instance.name)) {
                throw new Error(`Live legacy or unknown instance: ${instance.pid}`);
            }
            if (directory === state && instance.ready === true && instance.versionPath === verify(instance.name)) ready = true;
        }
    }
    if (!ready) throw new Error('Waiting for a ready live instance in release/');
}

function retireLegacy(workspace, state, dir, dryRun) {
    const source = join(workspace, 'versions');
    const markerPath = join(state, 'legacy-versions.json');
    try {
        checkDirectory(workspace, state);
        const marker = readObject(markerPath);
        if (!marker) return { status: 'unmarked' };
        checkHandoff(workspace, state, dir, source, marker);
        if (dryRun) return { status: 'planned', source, marker: markerPath };
        const recycle = join(workspace, '.recycle_bin');
        checkDirectory(workspace, recycle);
        mkdirSync(recycle, { recursive: true });
        const batch = mkdtempSync(join(recycle, `legacy-${Date.now()}-`));
        const target = join(batch, 'versions');
        const retiredMarker = join(batch, 'legacy-versions.json');
        // Recheck the authorization and both launchers immediately before the move.
        checkDirectory(workspace, state);
        if (JSON.stringify(readObject(markerPath)) !== JSON.stringify(marker)) throw new Error('Migration marker changed');
        checkHandoff(workspace, state, dir, source, marker);
        checkDirectory(workspace, batch);
        renameSync(source, target);
        try {
            checkLegacyEntries(workspace, target, marker.labels);
            checkDirectory(workspace, state);
            if (JSON.stringify(readObject(markerPath)) !== JSON.stringify(marker)) throw new Error('Migration marker changed');
            renameSync(markerPath, retiredMarker);
        } catch (error) {
            if (!stat(source)) renameSync(target, source);
            throw error;
        }
        return { status: 'retired', source, target, marker: retiredMarker };
    } catch (error) {
        return { status: 'deferred', source, reason: error.message };
    }
}

export function layoutFor(ideRoot, { legacy = false } = {}) {
    const workspace = resolve(ideRoot);
    const base = join(workspace, legacy ? 'versions' : 'release');
    const state = legacy ? base : join(base, 'state');
    // The launcher also opens these paths itself, before it calls prune().
    checkDirectory(workspace, state);
    checkDirectory(workspace, join(state, 'logs'));
    for (const file of ['index.json', 'running.json', 'plugin-set.json', 'update.lock']) regularFile(join(state, file));

    function dir(name, stage) {
        validateVersion(name);
        if (stage !== undefined && !stages.has(stage)) throw new Error(`Invalid snapshot stage: ${stage}`);
        if (!legacy && stage === undefined) {
            for (const candidate of stages.keys()) {
                const path = join(base, candidate, name);
                if (checkDirectory(workspace, path)) return path;
            }
            stage = isStableVersion(name) ? 'stable/ide' : 'prerelease/ide';
        }
        const directory = legacy ? base : join(base, stage);
        const path = join(directory, name);
        checkDirectory(workspace, path);
        checkDirectory(workspace, join(directory, 'logs'));
        return path;
    }

    function prune({ dryRun = false, protect = [] } = {}) {
        const report = { dryRun, legacy, moves: [], indexes: [], skipped: [] };
        if (legacy) return report;
        try {
            checkDirectory(workspace, state);
            checkDirectory(workspace, join(workspace, '.recycle_bin'));
            const index = readObject(join(state, 'index.json'), {});
            const running = readObject(join(state, 'running.json'), {});
            const names = protections(index, running, protect);
            const indexed = new Map((index.versions ?? []).map(entry => [entry.name, entry]));
            if (indexed.size !== (index.versions ?? []).length) throw new Error('Duplicate version in index.json');
            const plan = [];
            for (const [stage, limit] of stages) {
                planSnapshots(workspace, join(base, stage), limit, names, indexed, report, plan);
            }
            const jobs = new Set([index.pending, index.update, index.failed].flatMap(job => {
                const ids = [job?.jobId];
                if (typeof job?.log === 'string') ids.push(/^update-(.+)\.log$/.exec(basename(job.log))?.[1]);
                return ids.filter(id => typeof id === 'string').map(key);
            }));
            planLogs(workspace, state, /^update-([a-zA-Z0-9_.-]+)\.log$/, 3, jobs, new Set(), plan);
            report.feeds = pruneFeeds(workspace, { dryRun });
            report.formal = pruneFormal(workspace, { dryRun });
            planServiceLogs(workspace, base, report.feeds, plan);
            applyPlan(workspace, state, index, running, plan, report);
            report.retirement = retireLegacy(workspace, state, dir, dryRun);
        } catch (error) {
            report.skipped.push({ source: base, reason: error.message });
            report.retirement = { status: 'deferred', reason: error.message };
        }
        return report;
    }

    return { base, state, legacy, dir, prune };
}
