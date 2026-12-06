import { copyFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const packageDirectory = resolve(dirname(fileURLToPath(import.meta.url)), '..');

async function copy(sourceRelative, targetRelative) {
    const source = resolve(packageDirectory, sourceRelative);
    const target = resolve(packageDirectory, targetRelative);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(source, target);
}

await copy('src/ui/style/agents.css', 'lib/ui/style/agents.css');
await copy('src/ui/style/terminal.css', 'lib/ui/style/terminal.css');
await copy('src/electron-browser/agents-shell.css', 'lib/electron-browser/agents-shell.css');
