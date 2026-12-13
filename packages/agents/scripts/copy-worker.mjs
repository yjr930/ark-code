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

// Every style sheet the frontend imports, in the order of `agents-electron-frontend-module.ts` and
// `agents-app-v2.tsx`. `tsc` emits JavaScript only, so the assets are copied next to the output.
// `palette.generated.css` comes first because `agents.css` starts with its `@import`.
await copy('src/ui/style/palette.generated.css', 'lib/ui/style/palette.generated.css');
await copy('src/ui/style/tokens.css', 'lib/ui/style/tokens.css');
await copy('src/ui/style/agents.css', 'lib/ui/style/agents.css');
await copy('src/ui/style/conversation-parity.css', 'lib/ui/style/conversation-parity.css');
await copy('src/ui/style/settings-parity.css', 'lib/ui/style/settings-parity.css');
await copy('src/ui/style/pages-parity.css', 'lib/ui/style/pages-parity.css');
await copy('src/ui/style/composer-parity.css', 'lib/ui/style/composer-parity.css');
await copy('src/ui/style/terminal.css', 'lib/ui/style/terminal.css');
await copy('src/ui/conversation/session-parity.css', 'lib/ui/conversation/session-parity.css');
await copy('src/electron-browser/agents-shell.css', 'lib/electron-browser/agents-shell.css');
