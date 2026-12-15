/**
 * Moves excluded plugin directories to the recycle directory.
 *
 * The full build runs this command after `theia download:plugins`, using the
 * `theiaPluginsExcludeIds` list in `app/package.json`.
 */
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pruneExcludedPlugins } from './plugin-excludes.mjs';

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(scriptDirectory, '..');
const ideRoot = process.env.ARKCODE_IDE_ROOT
    ? resolve(process.env.ARKCODE_IDE_ROOT)
    : resolve(appRoot, '..');

const { moved } = pruneExcludedPlugins({
    pluginsRoot: join(appRoot, 'plugins'),
    packageJsonPath: join(appRoot, 'package.json'),
    recycleRoot: join(ideRoot, '.recycle_bin'),
});

if (moved.length === 0) {
    process.stdout.write('No excluded plugins to move\n');
} else {
    for (const item of moved) {
        process.stdout.write(`Moved excluded plugin ${item.directory} to ${item.to}\n`);
    }
}
process.exitCode = 0;
