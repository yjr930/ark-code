/** Optional host-native release artifacts. Importing this module requires only Node. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { machine } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';

const hostName = 'arkcode-pty-host';
const examples = ['source_status', 'session_search'];
const adapter = 'rust-pty.cjs';
const executable = name => process.platform === 'win32' ? `${name}.exe` : name;

function nativeDirectory(stage, component) {
    if (component === 'ide') return resolve(stage, 'packages', 'agents', 'native');
    if (component === 'agent-service') return resolve(stage, 'native');
    throw new Error(`Unknown native component: ${component}`);
}

function rustHost(cwd, env) {
    const platform = env.ARKCODE_TARGET_PLATFORM || process.platform;
    const arch = env.ARKCODE_TARGET_ARCH || process.arch;
    const cpu = { x64: 'x86_64', arm64: 'aarch64' }[arch];
    const os = { win32: 'pc-windows-', darwin: 'apple-darwin', linux: 'unknown-linux-' }[platform];
    const native = { x86_64: 'x64', amd64: 'x64', aarch64: 'arm64', arm64: 'arm64' }[machine().toLowerCase()];
    if (!cpu || !os || arch !== native || arch !== process.arch || platform !== process.platform) {
        throw new Error(`Rust target ${platform}/${arch} must match the native build host ${process.platform}/${native} and Node ${process.arch}`);
    }
    const version = execFileSync('rustc', ['-vV'], { cwd, env, encoding: 'utf8', windowsHide: true });
    const host = /^host: (\S+)/m.exec(version)?.[1];
    if (!host?.startsWith(`${cpu}-${os}`) || (env.CARGO_BUILD_TARGET && env.CARGO_BUILD_TARGET !== host)) {
        throw new Error(`Rust host ${host} and CARGO_BUILD_TARGET=${env.CARGO_BUILD_TARGET || ''} must match ${platform}/${arch}`);
    }
    return host;
}

function build(app, env, host, crate, kind, names) {
    const directory = join(app, 'rust', crate);
    const target = resolve(app, env.CARGO_TARGET_DIR || join(directory, 'target'));
    const output = execFileSync('cargo', [
        'build', '--locked', '--release', '--message-format=json-render-diagnostics',
        '--manifest-path', join(directory, 'Cargo.toml'), '--target-dir', target,
        ...names.flatMap(name => [`--${kind}`, name])
    ], { cwd: app, env, encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'] });
    // Only accept files reported by this build. Cargo config can override the default target.
    const artifacts = output.trim().split('\n').map(line => JSON.parse(line)).filter(item =>
        item.reason === 'compiler-artifact' && item.executable && item.target.kind.includes(kind));
    return names.map(name => {
        const file = artifacts.find(item => item.target.name === name)?.executable;
        const suffix = join('release', kind === 'example' ? 'examples' : '', executable(name));
        if (!file || ![suffix, join(host, suffix)].includes(relative(target, file))) {
            throw new Error(`Expected a native release artifact for ${name}, Cargo reported ${file}`);
        }
        return { name, file };
    });
}

function compileAdapter(app) {
    const ts = createRequire(import.meta.url)('typescript');
    const fileName = join(app, 'packages/agents/src/backend/terminal/rust-pty.ts');
    const result = ts.transpileModule(readFileSync(fileName, 'utf8'), {
        fileName, reportDiagnostics: true,
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }
    });
    const errors = result.diagnostics.filter(d => d.category === ts.DiagnosticCategory.Error);
    if (errors.length) throw new Error(`${fileName}: ${errors.map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n')).join('\n')}`);
    return result.outputText;
}

function probe(name, file) {
    const filters = { includeUser: true, includeAssistant: true, includeToolCalls: true, includeSubagent: true };
    const [args, request, expected] = {
        [hostName]: [['--shell'], { op: 'shutdown' }, [{ type: 'ready' }]],
        source_status: [['--worker'], { clear: true }, [{ status: 'cleared' }]],
        session_search: [[], { seq: 1, query: 'probe', files: [], filters }, [[1, []]]]
    }[name];
    const output = execFileSync(file, args, {
        input: `${JSON.stringify(request)}\n`, encoding: 'utf8', timeout: 10000, windowsHide: true
    });
    assert.deepEqual(output.trim().split('\n').map(line => JSON.parse(line)), expected, `Unexpected reply from ${file}`);
}

/** Check externally prepared payloads without executing their contents. Only probe trusted builds and smoke fixtures. */
export function checkNativeComponents(stage, component, { required = false, smoke = false } = {}) {
    const directory = nativeDirectory(stage, component);
    const info = lstatSync(directory, { throwIfNoEntry: false });
    if (!info && !required) return false;
    assert.ok(info?.isDirectory(), `Missing native directory: ${directory}`);
    const names = component === 'ide' ? [hostName] : [hostName, ...examples];
    const files = names.map(executable);
    if (component === 'agent-service') files.push(adapter);
    assert.deepEqual(readdirSync(directory).sort(), files.sort(), `Unexpected native contents in ${directory}`);
    for (const name of files) {
        const file = join(directory, name);
        const stat = lstatSync(file);
        assert.ok(stat.isFile() && stat.size > 0, `Expected a regular file: ${file}`);
        if (name !== adapter && process.platform !== 'win32') assert.ok(stat.mode & 0o100, `Missing execute bit: ${file}`);
    }
    if (smoke) {
        for (const name of names) probe(name, join(directory, executable(name)));
        if (component === 'agent-service') {
            const load = "require('node:assert/strict').equal(typeof require(process.argv[1]).spawnRustPty, 'function')";
            execFileSync(process.execPath, ['-e', load, join(directory, adapter)], { timeout: 10000, windowsHide: true });
        }
    }
    return true;
}

/** Fresh staging only. A development IDE build also prepares the source service's Cargo examples. */
export function stageNativeComponents(app, stage, component, { development = false, env = process.env } = {}) {
    const directory = nativeDirectory(stage, component);
    if (lstatSync(directory, { throwIfNoEntry: false })) throw new Error(`Refusing to reuse native staging: ${directory}`);
    if (env.ARKCODE_BUILD_RUST !== '1') return;
    app = resolve(app);
    const host = rustHost(app, env);
    const service = component === 'agent-service';
    const js = service && compileAdapter(app);
    const artifacts = build(app, env, host, 'pty-host', 'bin', [hostName]);
    if (service || development) {
        const workers = build(app, env, host, 'session-pages', 'example', examples);
        if (service) artifacts.push(...workers);
        else for (const { name, file } of workers) probe(name, file);
    }
    mkdirSync(dirname(directory), { recursive: true });
    mkdirSync(directory);
    for (const { name, file } of artifacts) {
        const destination = join(directory, executable(name));
        copyFileSync(file, destination);
        if (process.platform !== 'win32') chmodSync(destination, 0o755);
    }
    if (service) writeFileSync(join(directory, adapter), js, { flag: 'wx' });
    checkNativeComponents(stage, component, { required: true, smoke: true });
}
