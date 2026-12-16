/**
 * Applies build-time patches to downloaded plugins.
 *
 * The full build runs this command right after `theia download:plugins` and
 * `prune-plugins.mjs`. It removes the TypeScript task provider registration
 * from `vscode.typescript-language-features` and strips debug and task
 * contributions from plugin manifests. The command is idempotent.
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Script } from 'node:vm';

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(scriptDirectory, '..');
const pluginsRoot = join(appRoot, 'plugins');

const typescriptExtensionManifest = join(pluginsRoot, 'vscode.typescript-language-features', 'extension', 'dist', 'extension.js');
const typescriptTaskProviderFragment =
    'Promise.resolve().then(()=>s(n(7176))).then(e=>{c.add(e.register(new x.Lazy(()=>d.value.serviceClient)))})';
const typescriptTaskProviderModule = 'n(7176)';

const removedContributionKeys = ['debuggers', 'breakpoints', 'taskDefinitions'];
const removedActivationPrefixes = ['onDebug', 'onTaskType'];

/** Counts the occurrences of needle in text without overlapping matches. */
function countOccurrences(text, needle) {
    if (needle.length === 0) return 0;
    let count = 0;
    let index = text.indexOf(needle);
    while (index !== -1) {
        count += 1;
        index = text.indexOf(needle, index + needle.length);
    }
    return count;
}

/** Patches the TypeScript extension bundle; returns the patch state for reporting. */
function patchTypescriptExtension() {
    if (!existsSync(typescriptExtensionManifest)) {
        return { state: 'missing' };
    }
    const source = readFileSync(typescriptExtensionManifest, 'utf8');
    const occurrences = countOccurrences(source, typescriptTaskProviderFragment);
    if (occurrences === 1) {
        const removalCandidates = [
            `,${typescriptTaskProviderFragment}`,
            `${typescriptTaskProviderFragment},`,
        ];
        const removalCandidate = removalCandidates.find(candidate => source.includes(candidate));
        const patchedSource = removalCandidate === undefined
            ? source.replace(typescriptTaskProviderFragment, '')
            : source.replace(removalCandidate, '');
        try {
            new Script(patchedSource);
        } catch (error) {
            return {
                state: 'error',
                message: `Patched TypeScript extension bundle does not parse in ${typescriptExtensionManifest}: ${error?.message ?? error}`,
            };
        }
        writeFileSync(typescriptExtensionManifest, patchedSource);
        return { state: 'patched' };
    }
    if (occurrences > 1) {
        return {
            state: 'error',
            message: `Expected the TypeScript task provider fragment once in ${typescriptExtensionManifest}, found ${occurrences} occurrences`,
        };
    }
    if (!source.includes(typescriptTaskProviderModule)) {
        return { state: 'skipped' };
    }
    return {
        state: 'error',
        message: `Found ${typescriptTaskProviderModule} without the expected task provider fragment in ${typescriptExtensionManifest}`,
    };
}

/** Removes debug and task contributions from one package.json; returns true when changed. */
function patchManifest(manifestPath) {
    let manifest;
    try {
        manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    } catch (error) {
        process.stdout.write(`Skipped invalid plugin manifest ${manifestPath}: ${error?.message ?? error}\n`);
        return false;
    }
    if (!manifest || typeof manifest !== 'object') return false;

    let changed = false;
    const contributes = manifest.contributes;
    if (contributes && typeof contributes === 'object' && !Array.isArray(contributes)) {
        for (const key of removedContributionKeys) {
            if (key in contributes) {
                delete contributes[key];
                changed = true;
            }
        }
    }
    if (Array.isArray(manifest.activationEvents)) {
        const filtered = manifest.activationEvents.filter(event => {
            if (typeof event !== 'string') return true;
            return !removedActivationPrefixes.some(prefix => event.startsWith(prefix));
        });
        if (filtered.length !== manifest.activationEvents.length) {
            manifest.activationEvents = filtered;
            changed = true;
        }
    }
    if (!changed) return false;

    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    return true;
}

/** Lists the manifest paths of one plugin directory in the same order plugin-excludes uses. */
function pluginManifestPaths(pluginDirectory) {
    const candidates = [
        join(pluginDirectory, 'extension', 'package.json'),
        join(pluginDirectory, 'package.json'),
    ];
    return candidates.filter(candidate => {
        try {
            return statSync(candidate).isFile();
        } catch {
            return false;
        }
    });
}

/** Patches every plugin manifest under the plugins root; returns the changed manifest paths. */
function patchAllManifests() {
    let entries;
    try {
        entries = readdirSync(pluginsRoot, { withFileTypes: true });
    } catch {
        return [];
    }
    const changed = [];
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
        if (!entry.isDirectory()) continue;
        for (const manifestPath of pluginManifestPaths(join(pluginsRoot, entry.name))) {
            if (patchManifest(manifestPath)) changed.push(manifestPath);
        }
    }
    return changed;
}

const typescriptPatch = patchTypescriptExtension();
if (typescriptPatch.state === 'error') {
    process.stderr.write(`${typescriptPatch.message}\n`);
    process.exit(1);
}
if (typescriptPatch.state === 'patched') {
    process.stdout.write(`Patched TypeScript extension bundle ${typescriptExtensionManifest}\n`);
} else if (typescriptPatch.state === 'skipped') {
    process.stdout.write(`TypeScript extension bundle already patched ${typescriptExtensionManifest}\n`);
}

const changedManifests = patchAllManifests();
if (changedManifests.length === 0) {
    process.stdout.write('No plugin manifests to patch\n');
} else {
    process.stdout.write(`Patched plugin manifests: ${changedManifests.join(', ')}\n`);
}
process.exitCode = 0;
