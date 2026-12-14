#!/usr/bin/env node
/**
 * Restores the execute bit on node-pty's POSIX spawn helpers after an install.
 *
 * node-pty 1.1.0 publishes `prebuilds/<platform>-<arch>/spawn-helper` without the execute bit, and
 * installers that unpack without file modes drop the bit as well. Without the bit `pty.spawn`
 * throws "posix_spawnp failed." and the Terminal app cannot start a shell on macOS. This command
 * repairs every node-pty copy of the checkout, including workspace and nested copies.
 *
 * Usage: node scripts/fix-node-pty-permissions.mjs [--check] [directory ...]
 *
 * `--check` reports the helpers that miss the bit and exits nonzero instead of changing them.
 * Directories default to the app root; their node_modules trees are scanned. The agent service
 * repairs the helper it resolves at runtime, so a read-only install still starts terminals.
 * Windows has no execute bit and is skipped.
 */
import { chmod, readdir, realpath, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIRECTORY = dirname(fileURLToPath(import.meta.url));
const APP_ROOT = resolve(SCRIPT_DIRECTORY, "..");
const MAX_DEPTH = 6;

/** Lists the node-pty copies of one node_modules tree without following package cycles. */
async function collectNodePty(modulesDirectory, depth, found) {
    if (depth > MAX_DEPTH) return;
    let entries;
    try {
        entries = await readdir(modulesDirectory, { withFileTypes: true });
    } catch {
        return;
    }
    for (const entry of entries) {
        if ((!entry.isDirectory() && !entry.isSymbolicLink()) || entry.name.startsWith(".")) continue;
        const path = join(modulesDirectory, entry.name);
        if (entry.name === "node-pty") {
            found.add(await realpath(path).catch(() => path));
        } else if (entry.name.startsWith("@")) {
            const scoped = await readdir(path, { withFileTypes: true }).catch(() => []);
            for (const packageEntry of scoped) {
                if (!packageEntry.isDirectory() && !packageEntry.isSymbolicLink()) continue;
                await collectNodePty(join(path, packageEntry.name, "node_modules"), depth + 1, found);
            }
        } else {
            await collectNodePty(join(path, "node_modules"), depth + 1, found);
        }
    }
}

/** Returns the node_modules trees of one checkout: the hoisted tree and each workspace tree. */
async function moduleDirectories(root) {
    const directories = [join(root, "node_modules")];
    const packages = await readdir(join(root, "packages"), { withFileTypes: true }).catch(() => []);
    for (const entry of packages) {
        if (entry.isDirectory()) directories.push(join(root, "packages", entry.name, "node_modules"));
    }
    return directories;
}

/** Lists the spawn helpers that node-pty starts terminals through on this platform. */
function helperPaths(packageDirectory) {
    if (process.platform === "win32") return [];
    return [
        join(packageDirectory, "prebuilds", `${process.platform}-${process.arch}`, "spawn-helper"),
        join(packageDirectory, "build", "Release", "spawn-helper"),
        join(packageDirectory, "build", "Debug", "spawn-helper")
    ];
}

async function main() {
    const argumentsList = process.argv.slice(2);
    const check = argumentsList.includes("--check");
    const roots = argumentsList.filter((argument) => argument !== "--check");
    if (process.platform === "win32") {
        process.stdout.write("node-pty spawn helpers need no execute bit on Windows\n");
        return 0;
    }
    const packages = new Set();
    for (const root of roots.length ? roots : [APP_ROOT]) {
        for (const modulesDirectory of await moduleDirectories(resolve(root))) await collectNodePty(modulesDirectory, 0, packages);
    }
    const missing = [];
    for (const packageDirectory of [...packages].sort()) {
        for (const helper of helperPaths(packageDirectory)) {
            const info = await stat(helper).catch(() => undefined);
            if (!info?.isFile() || (info.mode & 0o111) === 0o111) continue;
            missing.push(helper);
        }
    }
    if (check) {
        for (const helper of missing) process.stderr.write(`Missing execute bit: ${helper}\n`);
        process.stdout.write(`node-pty spawn helper check: ${missing.length} of ${packages.size} node-pty copies need repair\n`);
        return missing.length ? 1 : 0;
    }
    for (const helper of missing) {
        await chmod(helper, 0o755);
        process.stdout.write(`Restored the execute bit on ${helper}\n`);
    }
    process.stdout.write(`node-pty spawn helpers checked: ${packages.size} copies, ${missing.length} repaired\n`);
    return 0;
}

process.exitCode = await main();
