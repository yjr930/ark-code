#!/usr/bin/env node
/**
 * Sets the Ark Code name on the stock Electron bundle that the app runs from.
 *
 * macOS reads the application menu title from CFBundleName of the running bundle. Ark Code runs
 * the stock Electron runtime under node_modules/electron/dist/Electron.app, so without a patch the
 * menu bar and the app switcher show "Electron". This command rewrites CFBundleName,
 * CFBundleDisplayName and CFBundleIdentifier in the bundle Info.plist, then signs the bundle again
 * with an ad-hoc signature, because editing the Info.plist invalidates the existing signature seal
 * and Apple Silicon refuses to start a bundle whose signature does not match its contents.
 *
 * Usage: node scripts/patch-electron-app-name.mjs [root ...]
 *
 * Each root is a directory that holds its own node_modules tree. Snapshots under release/ point
 * their node_modules at the app tree through a symlink, so patching the app root covers them. A
 * root without an Electron bundle is skipped, so installs that do not download Electron keep
 * working. The command is idempotent and leaves the signature untouched when the plist already
 * carries the wanted values. Other platforms skip the command because their menu and taskbar
 * titles do not come from the bundle Info.plist.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIRECTORY = dirname(fileURLToPath(import.meta.url));
const APP_ROOT = resolve(SCRIPT_DIRECTORY, '..');
const PLUTIL = '/usr/bin/plutil';
const CODESIGN = '/usr/bin/codesign';
const APP_NAME = 'Ark Code';
const BUNDLE_IDENTIFIER = 'com.arkcode.ide';
const WANTED_VALUES = [
    ['CFBundleName', APP_NAME],
    ['CFBundleDisplayName', APP_NAME],
    ['CFBundleIdentifier', BUNDLE_IDENTIFIER]
];

/** Returns the Electron bundle path of one root directory. */
function bundlePath(rootDirectory) {
    return join(rootDirectory, 'node_modules', 'electron', 'dist', 'Electron.app');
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

/** Reads one string value of the plist, or undefined when the key is missing. */
function readPlistValue(plistPath, key) {
    const result = run(PLUTIL, ['-extract', key, 'raw', plistPath]);
    return result.status === 0 ? result.stdout.trim() : undefined;
}

/**
 * Patches the Electron bundle of one root directory so macOS shows Ark Code as the app name.
 * Returns { bundle, changed, skipped } and throws when a command fails.
 */
export function patchElectronAppName(root) {
    const rootDirectory = resolve(root);
    const bundle = bundlePath(rootDirectory);
    if (process.platform !== 'darwin' || !existsSync(bundle)) {
        return { bundle, changed: false, skipped: true };
    }
    const plistPath = join(bundle, 'Contents', 'Info.plist');
    const staleValues = WANTED_VALUES.filter(([key, value]) => readPlistValue(plistPath, key) !== value);
    if (staleValues.length === 0) {
        return { bundle, changed: false, skipped: false };
    }
    for (const [key, value] of staleValues) {
        const replace = run(PLUTIL, ['-replace', key, '-string', value, plistPath]);
        if (replace.status !== 0) {
            throw new Error(`plutil failed to set ${key} in ${plistPath}: ${failureText(replace)}`);
        }
    }
    // The ad-hoc signature seals the modified Info.plist, which Apple Silicon checks at launch.
    const sign = run(CODESIGN, ['--force', '--sign', '-', bundle]);
    if (sign.status !== 0) {
        throw new Error(`codesign failed for ${bundle}: ${failureText(sign)}`);
    }
    const verify = run(CODESIGN, ['--verify', '--strict', bundle]);
    if (verify.status !== 0) {
        throw new Error(`codesign verification failed for ${bundle}: ${failureText(verify)}`);
    }
    return { bundle, changed: true, skipped: false };
}

function main() {
    if (process.platform !== 'darwin') return 0;
    const argumentsList = process.argv.slice(2);
    const roots = argumentsList.length > 0 ? argumentsList : [APP_ROOT];
    let status = 0;
    for (const root of roots) {
        const rootDirectory = resolve(root);
        const bundle = bundlePath(rootDirectory);
        if (!existsSync(bundle)) {
            process.stdout.write(`no Electron bundle to patch at ${bundle}\n`);
            continue;
        }
        try {
            const result = patchElectronAppName(rootDirectory);
            if (result.changed) {
                process.stdout.write(`patched Electron.app app name to ${APP_NAME} (${rootDirectory})\n`);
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
