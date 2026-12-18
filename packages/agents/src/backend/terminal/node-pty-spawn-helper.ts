import { chmodSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * node-pty starts every POSIX terminal through `<node-pty>/prebuilds/<platform>-<arch>/spawn-helper`.
 * The 1.1.0 tarball publishes that helper without the execute bit, so `pty.spawn` throws
 * "posix_spawnp failed." and the Terminal app cannot start a shell on macOS. Installers that unpack
 * without file modes drop the bit for the same reason. The helper is repaired on the way to the
 * first spawn instead of failing the terminal.
 */
export interface SpawnHelperOptions {
    packageDirectory?: string;
    platform?: NodeJS.Platform;
    arch?: string;
    repair?: (path: string) => void;
    onError?: (path: string, error: unknown) => void;
}

/** Returns the node-pty package directory that the process resolves, or undefined when it is absent. */
export function nodePtyPackageDirectory(resolve: (id: string) => string = require.resolve): string | undefined {
    try {
        return dirname(resolve('node-pty/package.json'));
    } catch {
        return undefined;
    }
}

/** Lists the helper locations of one installed node-pty package for the given platform. */
export function spawnHelperPaths(packageDirectory: string, platform: NodeJS.Platform, arch: string): string[] {
    if (platform === 'win32') return [];
    return [
        join(packageDirectory, 'prebuilds', `${platform}-${arch}`, 'spawn-helper'),
        join(packageDirectory, 'build', 'Release', 'spawn-helper'),
        join(packageDirectory, 'build', 'Debug', 'spawn-helper')
    ];
}

/** Adds the execute bit to a node-pty helper that was installed without it. Returns the repaired paths. */
export function ensureNodePtySpawnHelpers(options: SpawnHelperOptions = {}): string[] {
    const platform = options.platform ?? process.platform;
    if (platform === 'win32') return [];
    const directory = options.packageDirectory ?? nodePtyPackageDirectory();
    if (!directory) return [];
    const repair = options.repair ?? ((path: string) => chmodSync(path, 0o755));
    const repaired: string[] = [];
    for (const helper of spawnHelperPaths(directory, platform, options.arch ?? process.arch)) {
        try {
            const info = statSync(helper);
            if (!info.isFile() || (info.mode & 0o111) === 0o111) continue;
            repair(helper);
            repaired.push(helper);
        } catch (error) {
            // Only an existing helper that cannot be made executable is worth reporting.
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
            options.onError?.(helper, error);
        }
    }
    return repaired;
}
