#!/usr/bin/env node
/**
 * Regenerate the launcher's plugin set from app/plugins and plugin-defaults.json.
 * ARKCODE_IDE_ROOT selects the IDE state directory, just as in arkcode.mjs.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(scriptDirectory, '..', '..');
const ideRoot = process.env.ARKCODE_IDE_ROOT ? resolve(process.env.ARKCODE_IDE_ROOT) : resolve(appRoot, '..');
const pluginsRoot = join(appRoot, 'plugins');
const outputPath = join(ideRoot, 'release', 'state', 'plugin-set.json');
const defaults = new Set(JSON.parse(readFileSync(join(scriptDirectory, 'plugin-defaults.json'), 'utf8')));
const previous = existsSync(outputPath) ? JSON.parse(readFileSync(outputPath, 'utf8')) : {};

function readPackageManifest(directory) {
    for (const candidate of [join(directory, 'extension', 'package.json'), join(directory, 'package.json')]) {
        try {
            return JSON.parse(readFileSync(candidate, 'utf8'));
        } catch {
            // Some plugins keep their manifest directly in the plugin directory.
        }
    }
}

function describePlugin(dir) {
    const pck = readPackageManifest(join(pluginsRoot, dir));
    const publisher = pck?.publisher;
    const name = pck?.name;
    return {
        dir,
        id: publisher && name ? `${publisher}.${name}` : dir,
        displayName: pck?.displayName ?? name ?? dir,
        categories: Array.isArray(pck?.categories) ? pck.categories : [],
        version: pck?.version ?? null,
        description: typeof pck?.description === 'string' ? pck.description.replace(/\s+/g, ' ').trim() : '',
        mb: null,
        installed: true
    };
}

const installed = new Set(readdirSync(pluginsRoot).filter(dir => {
    try {
        return statSync(join(pluginsRoot, dir)).isDirectory();
    } catch {
        // Skip dangling plugin links.
        return false;
    }
}).sort());

const defaultPlugins = [...defaults].filter(dir => installed.has(dir)).map(describePlugin);
const optional = [...installed].filter(dir => !defaults.has(dir)).map(describePlugin);
const keepInstalled = dirs => [...new Set((dirs ?? []).filter(dir => installed.has(dir)))];
const now = new Date().toISOString();
const pluginSet = {
    createdAt: previous.createdAt ?? now,
    updatedAt: now,
    pluginsRoot: 'app/plugins',
    source: 'app/scripts/arkcode-dev/plugin-defaults.json',
    description: 'Ark Code plugin set. Use the launcher plugin commands to enable optional plugins or disable default plugins.',
    counts: { installed: installed.size, default: defaultPlugins.length, optional: optional.length },
    default: defaultPlugins,
    optional,
    enabledExtras: keepInstalled(previous.enabledExtras),
    disabled: keepInstalled(previous.disabled),
    notes: [
        'The launcher regenerates plugins-enabled for each version on start.',
        'Disabled plugins take precedence over defaults and enabled extras.'
    ]
};

mkdirSync(dirname(outputPath), { recursive: true });
writeFileSync(outputPath, `${JSON.stringify(pluginSet, null, 2)}\n`);
process.stdout.write(`${JSON.stringify({ outputPath, ...pluginSet.counts, enabledExtras: pluginSet.enabledExtras }, null, 2)}\n`);
