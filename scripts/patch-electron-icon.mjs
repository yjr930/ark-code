#!/usr/bin/env node
/**
 * Sets the Ark Code icon on the stock Electron bundle that the app runs from.
 *
 * macOS shows the bundle icon of Electron.app in the Dock and the app switcher, so this command
 * copies arkcode-ide.icns over Electron.app/Contents/Resources/electron.icns and signs the bundle
 * again with an ad-hoc signature. Replacing the icon invalidates the existing signature seal, and
 * Apple Silicon refuses to start a bundle whose signature does not match its contents. On every
 * platform this command also copies arkcode-ide.png and arkcode-ide.ico into
 * node_modules/electron/dist/resources, where the main process loads the window icon from
 * process.resourcesPath.
 *
 * The source assets live in app/packaging/icons next to this script, so the paths stay valid for
 * release snapshots under release/, which carry only lib, package.json and a node_modules symlink.
 *
 * Usage: node scripts/patch-electron-icon.mjs [root ...]
 *
 * Each root is a directory that holds its own node_modules tree. Snapshots under release/ point
 * their node_modules at the app tree through a symlink, so patching the app root covers them. A
 * root without an Electron dist directory is skipped, so installs that do not download Electron
 * keep working. The command is idempotent and leaves the bundle and signature untouched when the
 * icon files already have the wanted bytes. The command fails when a required source asset is
 * missing.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIRECTORY = dirname(fileURLToPath(import.meta.url));
const APP_ROOT = resolve(SCRIPT_DIRECTORY, '..');
const ICON_SOURCE_DIRECTORY = resolve(SCRIPT_DIRECTORY, '..', 'packaging', 'icons');
const CODESIGN = '/usr/bin/codesign';
const ICNS_SOURCE = join(ICON_SOURCE_DIRECTORY, 'arkcode-ide.icns');
const PNG_SOURCE = join(ICON_SOURCE_DIRECTORY, 'arkcode-ide.png');
const ICO_SOURCE = join(ICON_SOURCE_DIRECTORY, 'arkcode-ide.ico');

/** Returns the Electron dist directory of one root directory. */
function distPath(rootDirectory) {
    return join(rootDirectory, 'node_modules', 'electron', 'dist');
}

/** Returns the Electron bundle path of one root directory. */
function bundlePath(rootDirectory) {
    return join(distPath(rootDirectory), 'Electron.app');
}

/** Runs one command and returns the spawn result, including the case of a missing executable. */
function run(command, argumentsList) {
    const result = spawnSync(command, argumentsList, { encoding: 'utf8' });
    if (result.error) throw new Error(`${command} could not start: ${result.error.message}`);
    return result;
}

/** Returns the error text of one failed command, or the exit status when it wrote nothing. */
function failureText(result) {
    const output = `${result.stderr ?? ''}${result.stdout ?? ''}`.trim();
    return output || `exit status ${result.status}`;
}

/** Reads one source asset and throws when the asset file is missing. */
function readSourceAsset(sourcePath) {
    if (!existsSync(sourcePath)) {
        throw new Error(`Ark Code icon source is missing: ${sourcePath}`);
    }
    return readFileSync(sourcePath);
}

/** Writes target when the bytes differ and returns whether the write happened. */
function writeWhenDifferent(target, bytes) {
    if (existsSync(target) && readFileSync(target).equals(bytes)) {
        return false;
    }
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes);
    return true;
}

/**
 * Patches the Electron runtime of one root directory so macOS shows the Ark Code icon and the
 * main process finds the window icon resources on every platform.
 * Returns { bundle, resources, changed, skipped } and throws when an asset or command fails.
 */
export function patchElectronIcon(root) {
    const rootDirectory = resolve(root);
    const dist = distPath(rootDirectory);
    const bundle = bundlePath(rootDirectory);
    const resources = join(dist, 'resources');
    if (!existsSync(dist)) {
        return { bundle, resources, changed: false, skipped: true };
    }
    const isMac = process.platform === 'darwin';
    const pngBytes = readSourceAsset(PNG_SOURCE);
    const icoBytes = readSourceAsset(ICO_SOURCE);
    let changed = false;
    if (isMac) {
        const icnsBytes = readSourceAsset(ICNS_SOURCE);
        const target = join(bundle, 'Contents', 'Resources', 'electron.icns');
        if (existsSync(bundle) && writeWhenDifferent(target, icnsBytes)) {
            changed = true;
            // The ad-hoc signature seals the replaced icon file, which Apple Silicon checks at launch.
            const sign = run(CODESIGN, ['--force', '--sign', '-', bundle]);
            if (sign.status !== 0) {
                throw new Error(`codesign failed for ${bundle}: ${failureText(sign)}`);
            }
            const verify = run(CODESIGN, ['--verify', '--strict', bundle]);
            if (verify.status !== 0) {
                throw new Error(`codesign verification failed for ${bundle}: ${failureText(verify)}`);
            }
        }
    }
    const resourceAssets = [
        ['arkcode-ide.png', pngBytes],
        ['arkcode-ide.ico', icoBytes]
    ];
    for (const [name, bytes] of resourceAssets) {
        if (writeWhenDifferent(join(resources, name), bytes)) {
            changed = true;
        }
    }
    return { bundle, resources, changed, skipped: false };
}

function main() {
    const argumentsList = process.argv.slice(2);
    const roots = argumentsList.length > 0 ? argumentsList : [APP_ROOT];
    let status = 0;
    for (const root of roots) {
        const rootDirectory = resolve(root);
        const dist = distPath(rootDirectory);
        if (!existsSync(dist)) {
            process.stdout.write(`no Electron dist to patch at ${dist}\n`);
            continue;
        }
        try {
            const result = patchElectronIcon(rootDirectory);
            if (result.changed) {
                process.stdout.write(`patched Electron icon (${rootDirectory})\n`);
            }
        } catch (error) {
            process.stderr.write(`${error.message}\n`);
            status = 1;
        }
    }
    return status;
}

/** Tells whether this file is the process entry point, following symlinks of both paths. */
function isDirectRun() {
    const entry = process.argv[1];
    if (!entry) return false;
    try {
        return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
    } catch {
        return false;
    }
}

if (isDirectRun()) {
    process.exitCode = main();
}
