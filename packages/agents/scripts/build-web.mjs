import esbuild from 'esbuild';
import { copyFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const appRoot = resolve(packageRoot, '..', '..');
const outdir = resolve(appRoot, 'lib', 'agents-web');

await mkdir(outdir, { recursive: true });
await esbuild.build({
    entryPoints: { app: resolve(packageRoot, 'src', 'web', 'main.tsx') },
    outdir,
    bundle: true,
    platform: 'browser',
    format: 'esm',
    target: ['chrome120', 'safari17', 'firefox120'],
    jsx: 'automatic',
    sourcemap: true,
    logLevel: 'info',
    define: { 'process.env.NODE_ENV': '"production"' }
});
for (const page of ['index.html', 'login.html']) {
    await copyFile(resolve(packageRoot, 'src', 'web', page), resolve(outdir, page));
}
console.log(`Built Web assets in ${outdir}`);
