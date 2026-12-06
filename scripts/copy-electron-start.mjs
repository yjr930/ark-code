/**
 * Copy the Electron entry shim into the generated backend sources and the built backend bundle.
 *
 * The build regenerates lib/backend, so the copy runs after the Theia build in the app build
 * chain and in the launcher fast build path.
 */
import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(scriptDirectory, '..');
const template = join(scriptDirectory, 'electron-start.js');
const generated = join(appRoot, 'src-gen', 'backend', 'start.js');
const bundled = join(appRoot, 'lib', 'backend', 'start.js');

mkdirSync(dirname(generated), { recursive: true });
copyFileSync(template, generated);
mkdirSync(dirname(bundled), { recursive: true });
copyFileSync(generated, bundled);

process.stdout.write(`Electron entry shim copied to ${bundled}\n`);
