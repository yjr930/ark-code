/** Local package destinations and synchronous retention. Installed releases do not use this module. */
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { compareVersions, isStableVersion, validateVersion } from '../bin/platform.mjs';

const limits = { prerelease: 3, stable: 2 };
const components = { service: ['agent-service'], ide: ['ide'] };
const stat = path => lstatSync(path, { throwIfNoEntry: false });
const channelFor = version => isStableVersion(version) ? 'stable' : 'prerelease';

export function packagePaths(workspace, component, version) {
    const channel = channelFor(version);
    const family = component === 'ide' ? 'ide' : 'service';
    const directory = resolve(workspace, 'release', channel, family);
    return {
        workspace: resolve(workspace), channel, family, version, directory,
        feed: join(directory, 'feed'), stage: join(directory, 'stage', version)
    };
}

/** Check every existing ancestor, including junctions and dangling links, before creating or moving a path. */
export function checkDirectory(workspace, directory) {
    const path = relative(workspace, directory);
    if (isAbsolute(path) || path.split(sep).includes('..')) throw new Error(`Outside workspace: ${directory}`);
    let current = resolve(workspace);
    for (const part of ['', ...path.split(sep)]) {
        current = join(current, part);
        const info = stat(current);
        if (!info) return false;
        if (!info.isDirectory()) throw new Error(`Expected a real directory: ${current}`);
    }
    return true;
}

function recycleBatch(workspace) {
    const storage = join(workspace, '.recycle_bin');
    checkDirectory(workspace, storage);
    mkdirSync(storage, { recursive: true });
    return mkdtempSync(join(storage, `release-${Date.now()}-`));
}

export function recycleWork(workspace, work) {
    const target = join(recycleBatch(workspace), basename(work));
    renameSync(work, target);
    return target;
}

export function readFeedIndex(path) {
    const info = stat(path);
    if (!info) return { schemaVersion: 1, components: {} };
    if (!info.isFile()) throw new Error(`Expected a regular feed index: ${path}`);
    const index = JSON.parse(readFileSync(path, 'utf8'));
    if (index?.schemaVersion !== 1 || !index.components || typeof index.components !== 'object' || Array.isArray(index.components)) {
        throw new Error(`Invalid feed index: ${path}`);
    }
    for (const [component, versions] of Object.entries(index.components)) {
        if (!Array.isArray(versions) || new Set(versions).size !== versions.length) {
            throw new Error(`Invalid versions for ${component} in ${path}`);
        }
        versions.forEach(validateVersion);
    }
    return index;
}

// Prepare and publish in the same filesystem. Restore replaced payloads if the last step
// (atomically publishing the index) fails. The caller recycles the whole work directory.
export function publishFiles(work, files, index = null) {
    const undo = [];
    try {
        for (const [source, target] of files) {
            mkdirSync(dirname(target), { recursive: true });
            const old = stat(target);
            if (old) {
                if (old.isSymbolicLink() || old.isFile() !== stat(source).isFile()) throw new Error(`Unsafe package target: ${target}`);
                const backup = join(work, `previous-${basename(target)}`);
                renameSync(target, backup);
                undo.push(() => renameSync(backup, target));
            }
            renameSync(source, target);
            undo.push(() => renameSync(target, source));
        }
        if (index) writeIndex(work, index.path, index.value);
    } catch (error) {
        for (const restore of undo.reverse()) restore();
        throw error;
    }
}

function writeIndex(work, path, value) {
    const temp = join(work, 'index.tmp');
    writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    renameSync(temp, path);
}

function expired(versions, limit, current) {
    // Keep a newly built older version even when newer versions already exist.
    const ordered = versions.sort((a, b) => compareVersions(b, a));
    if (ordered.includes(current)) {
        ordered.splice(ordered.indexOf(current), 1);
        ordered.unshift(current);
    }
    return ordered.slice(limit);
}

function pruneFamily({ workspace, channel, family, directory }, report, current) {
    const feed = join(directory, 'feed');
    const stage = join(directory, 'stage');
    const path = join(feed, 'index.json');
    checkDirectory(workspace, feed);
    const index = readFeedIndex(path);
    const limit = limits[channel];
    const pending = [];
    const retained = new Set();
    const removed = new Set();
    let changed = false;
    for (const legacy of ['agent-web']) {
        if (Object.hasOwn(index.components, legacy)) {
            delete index.components[legacy];
            changed = true;
        }
    }
    for (const component of components[family]) {
        const versions = index.components[component];
        if (!versions) continue;
        const available = [];
        const missing = new Set();
        for (const version of versions) {
            if (channelFor(version) !== channel) continue;
            const payload = join(feed, component, version);
            if (checkDirectory(workspace, payload)) available.push(version);
            else missing.add(version);
        }
        const stale = expired(available, limit, current);
        for (const version of stale) {
            pending.push(join(feed, component, version));
            removed.add(version);
        }
        const keep = versions.filter(version => !missing.has(version) && !stale.includes(version));
        for (const version of keep) retained.add(version);
        if (keep.length !== versions.length) {
            changed = true;
            index.components[component] = keep;
        }
    }
    // Stage-only builds have no feed entry.
    if (checkDirectory(workspace, stage)) {
        const versions = readdirSync(stage, { withFileTypes: true }).filter(entry => {
            if (!entry.isDirectory()) return false;
            try { return channelFor(entry.name) === channel; } catch { return false; }
        }).map(entry => entry.name);
        const stale = expired(versions.slice(), limit, current);
        for (const version of versions) {
            if (version !== current && !retained.has(version) && (removed.has(version) || stale.includes(version))) {
                pending.push(join(stage, version));
            }
        }
    }
    if (!changed && !pending.length) return;
    // A partially copied payload or a linked archive must not be treated as a completed version.
    for (const source of pending) {
        const unsafe = readdirSync(source, { withFileTypes: true }).find(entry =>
            entry.isSymbolicLink() || /^\.(?:tmp|in-progress|lock|packaging|staging)(?:$|[.-])/.test(entry.name));
        if (unsafe) throw new Error(`Unsafe or unfinished package: ${join(source, unsafe.name)}`);
    }
    const moves = [];
    if (!report.dryRun) {
        const batch = recycleBatch(workspace);
        try {
            for (const source of pending) {
                checkDirectory(workspace, source);
                const target = join(batch, relative(workspace, source));
                mkdirSync(dirname(target), { recursive: true });
                renameSync(source, target);
                moves.push({ source, target });
            }
            if (changed) writeIndex(batch, path, index);
        } catch (error) {
            for (const { source, target } of moves.reverse()) renameSync(target, source);
            throw error;
        }
    }
    report.moves.push(...(report.dryRun ? pending.map(source => ({ source, target: null })) : moves));
    if (changed) report.indexes.push(path);
}

// A directory created without recursive:true is the per-family writer lock. A concurrent prune
// skips the entire family while a package is being built.
const lockPath = directory => join(directory, '.packaging');
const newReport = dryRun => ({ dryRun, moves: [], indexes: [], skipped: [] });

export function pruneFeeds(workspace, { dryRun = false } = {}) {
    workspace = resolve(workspace);
    const report = newReport(dryRun);
    for (const channel of Object.keys(limits)) {
        for (const family of Object.keys(components)) {
            const directory = join(workspace, 'release', channel, family);
            const lock = lockPath(directory);
            try {
                if (!checkDirectory(workspace, directory)) continue;
                if (stat(lock)) throw new Error(`Package in progress: ${lock}`);
                const paths = { workspace, directory, channel, family };
                // Avoid creating locks and recycle batches on routine no-op launcher calls.
                checkDirectory(workspace, join(workspace, '.recycle_bin'));
                const preview = dryRun ? report : newReport(true);
                pruneFamily(paths, preview);
                if (dryRun || (!preview.moves.length && !preview.indexes.length)) continue;
                mkdirSync(lock);
                try {
                    pruneFamily(paths, report);
                } finally {
                    recycleWork(workspace, lock);
                }
            } catch (error) {
                report.skipped.push({ directory, reason: error.message });
            }
        }
    }
    return report;
}

/** Explicit custom destinations and CI outputs get isolated scratch space, never retention. */
export async function withPackageWork(paths, kind, destination, write) {
    const { workspace, directory, version } = paths;
    const managed = relative(paths[kind], destination) === '';
    const parent = managed ? directory : destination;
    checkDirectory(workspace, join(workspace, '.recycle_bin'));
    if (managed) checkDirectory(workspace, destination);
    mkdirSync(parent, { recursive: true });
    const work = managed ? lockPath(directory) : mkdtempSync(join(parent, '.packaging-'));
    if (managed) mkdirSync(work);
    let success = false;
    try {
        const result = await write(work, managed);
        success = true;
        return result;
    } finally {
        if (managed) {
            try {
                pruneFamily(paths, newReport(false), success ? version : undefined);
            } catch (error) {
                console.warn(`Skipped package retention for ${directory}: ${error.message}`);
            }
        }
        try {
            recycleWork(workspace, work);
        } catch (error) {
            console.warn(`Cannot recycle ${work}: ${error.message}`);
        }
    }
}
