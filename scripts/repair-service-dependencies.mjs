/** Replace a legacy source install's dependency link without changing its service release. */
import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, renameSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import {
    acquireLock, acquireRestartLock, checkRequiredFiles, componentReleaseDir, jobIdFor, lockPath,
    manifestPath, platformTriple, readComponents, readManifest, registryPath, releaseLock,
    releaseRestartLock, restartLockPath, validateManifest,
} from '../bin/platform.mjs';
import { stageServiceDependencies } from './build-release.mjs';

const component = 'agent-service';
const workspacePackage = fileURLToPath(new URL('../packages/agent-service/package.json', import.meta.url));
const usage = 'Usage: node scripts/repair-service-dependencies.mjs --prefix <absolute path> [--dry-run]';

function readJson(path) {
    if (!lstatSync(path).isFile()) throw new Error(`Expected a regular file: ${path}`);
    return JSON.parse(readFileSync(path, 'utf8'));
}

function identity(info) {
    return `${info.dev}:${info.ino}:${info.birthtimeNs}`;
}

function directoryId(path, device) {
    const info = lstatSync(path, { bigint: true });
    if (!info.isDirectory() || relative(path, realpathSync.native(path)) !== '') {
        throw new Error(`Expected a canonical directory without links: ${path}`);
    }
    if (device !== undefined && info.dev !== device) throw new Error(`Different installation volume: ${path}`);
    return identity(info);
}

// Read the link itself, including a dangling or relative link. Its target is never a destination.
function linkId(path) {
    const info = lstatSync(path, { bigint: true });
    if (!info.isSymbolicLink()) throw new Error(`Expected a legacy dependency link: ${path}`);
    return `${identity(info)}:${readlinkSync(path)}`;
}

function requireVacant(path) {
    if (lstatSync(path, { throwIfNoEntry: false })) throw new Error(`Refusing to overwrite ${path}`);
}

async function inspect(prefix) {
    const prefixId = directoryId(prefix);
    const device = lstatSync(prefix, { bigint: true }).dev;
    const registry = readJson(registryPath(prefix));
    const state = await readComponents(prefix);
    const service = state.components[component];
    if (state.pending != null || registry.pending != null) throw new Error('A component transaction is pending.');
    if (!service.version || registry.servicePrefix !== prefix || !isDeepStrictEqual(registry.components?.[component], service)) {
        throw new Error(`Missing or inconsistent service registration in ${registryPath(prefix)}`);
    }
    const release = componentReleaseDir(prefix, component, service.version);
    if (service.current !== release || service.previous === release) {
        throw new Error(`Expected the current service release at ${release} and a distinct previous release.`);
    }
    function releaseId() {
        if (directoryId(prefix) !== prefixId) throw new Error(`Installation directory changed: ${prefix}`);
        directoryId(dirname(dirname(release)), device);
        directoryId(dirname(release), device);
        return directoryId(release, device);
    }
    const originalRelease = releaseId();
    const manifest = await readManifest(release);
    validateManifest(manifest, { component, version: service.version, ...platformTriple() });
    const local = readJson(workspacePackage);
    const packagePath = join(release, 'package.json');
    const installed = readJson(packagePath);
    if (service.serviceApi !== manifest.provides.serviceApi || service.version !== local.version ||
        manifest.piCoreVersion !== local.dependencies?.['@earendil-works/pi-coding-agent']) {
        throw new Error('Service version, serviceApi or piCoreVersion differs between registry, release and workspace.');
    }
    for (const key of ['name', 'version', 'dependencies', 'optionalDependencies']) {
        if (!isDeepStrictEqual(installed[key], local[key])) throw new Error(`${packagePath}: ${key} differs from the workspace.`);
    }

    // Repeat the checks synchronously before the swap so no asynchronous work separates them from rename.
    function recheck() {
        if (releaseId() !== originalRelease) throw new Error(`Release directory changed: ${release}`);
        for (const [path, expected] of [
            [registryPath(prefix), registry], [manifestPath(release), manifest],
            [packagePath, installed], [workspacePackage, local],
        ]) {
            if (!isDeepStrictEqual(readJson(path), expected)) throw new Error(`Installation inputs changed: ${path}`);
        }
    }
    recheck();
    const modules = join(release, 'node_modules');
    if (lstatSync(modules).isDirectory()) {
        await checkRequiredFiles(component, release);
        console.log(`Service dependencies are already self-contained: ${modules}`);
        return;
    }
    return { prefix, device, release, modules, originalLink: linkId(modules), originalRelease, releaseId, recheck };
}

function probeDependencies(directory) {
    // Staging checks declared ESM entries. The service imports the transitive dependency pi-mcp directly.
    // Exit the probe before renaming so Windows releases the native module file handle.
    execFileSync(process.execPath, ['--input-type=module', '--eval', `
        import { realpathSync, statSync } from 'node:fs';
        import { createRequire } from 'node:module';
        import { join, sep } from 'node:path';
        import { fileURLToPath } from 'node:url';
        const require = createRequire(import.meta.url);
        const modules = realpathSync('node_modules');
        function check(name, entry) {
            const file = realpathSync(entry);
            if (!file.startsWith(join(modules, name) + sep) || !statSync(file).isFile()) {
                throw new Error(name + ' resolved outside its staged package: ' + file);
            }
        }
        check('@earendil-works/pi-mcp', fileURLToPath(import.meta.resolve('@earendil-works/pi-mcp')));
        check('node-pty', require.resolve('node-pty'));
        require('node-pty');
    `], { cwd: directory, windowsHide: true, timeout: 30000, stdio: 'pipe' });
}

async function repair(plan, jobId) {
    const { prefix, device, release, modules, originalLink, originalRelease, releaseId, recheck } = plan;
    const recycle = join(prefix, '.recycle_bin');
    if (!lstatSync(recycle, { throwIfNoEntry: false })) mkdirSync(recycle);
    directoryId(recycle, device);
    const work = mkdtempSync(join(recycle, 'service-deps-'));
    const workId = directoryId(work, device);
    const staged = join(work, 'node_modules');
    const backup = join(work, 'original-node_modules');
    console.log(`Retained repair directory: ${work}`);
    await stageServiceDependencies(work);
    const stagedId = directoryId(staged, device);
    probeDependencies(work);

    for (const path of [lockPath(prefix), restartLockPath(prefix)]) {
        if (readJson(path).jobId !== jobId) throw new Error(`Lost maintenance lock: ${path}`);
    }
    if (directoryId(work, device) !== workId || directoryId(staged, device) !== stagedId) {
        throw new Error(`Staging directory changed: ${work}`);
    }
    requireVacant(backup);
    recheck();
    if (linkId(modules) !== originalLink) throw new Error(`Dependency link changed: ${modules}`);
    renameSync(modules, backup);
    let installed = false;
    try {
        requireVacant(modules);
        renameSync(staged, modules);
        installed = true;
        await checkRequiredFiles(component, release);
        recheck();
        if (directoryId(modules, device) !== stagedId || linkId(backup) !== originalLink) {
            throw new Error('Dependency tree or original link changed during verification.');
        }
    } catch (error) {
        try {
            if (releaseId() !== originalRelease || directoryId(work, device) !== workId || linkId(backup) !== originalLink) {
                throw new Error('Release or backup identity changed.');
            }
            if (installed) {
                if (directoryId(modules, device) !== stagedId) throw new Error(`Installed tree changed: ${modules}`);
                requireVacant(staged);
                renameSync(modules, staged);
            }
            requireVacant(modules);
            renameSync(backup, modules);
        } catch (rollback) {
            throw new Error(`${error.message} Rollback failed: ${rollback.message} Inspect ${backup} and ${modules}.`);
        }
        throw new Error(`${error.message} Restored the original link. Failed dependencies retained at ${staged}.`);
    }
    console.log(`Repaired ${modules}\nOriginal link retained at ${backup}`);
}

async function main() {
    const { values, tokens } = parseArgs({
        options: { prefix: { type: 'string' }, 'dry-run': { type: 'boolean' } }, tokens: true,
    });
    if (!values.prefix || !isAbsolute(values.prefix) || tokens.length !== Object.keys(values).length) throw new Error(usage);
    const prefix = resolve(values.prefix);
    const plan = await inspect(prefix);
    if (!plan) return;
    if (values['dry-run']) {
        console.log(`Dry run: would replace ${plan.modules} -> ${readlinkSync(plan.modules)} with staged service dependencies.`);
        return;
    }
    const jobId = jobIdFor('repair-service-dependencies');
    await acquireLock(prefix, { component, jobId });
    try {
        await acquireRestartLock(prefix, { jobId });
        try {
            plan.recheck();
            await repair(plan, jobId);
        } finally {
            await releaseRestartLock(prefix, jobId);
        }
    } finally {
        await releaseLock(prefix, jobId);
    }
}

main().catch(error => {
    console.error(`Service dependency repair: ${error.message}`);
    process.exitCode = 1;
});
