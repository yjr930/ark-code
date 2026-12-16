import assert from 'node:assert/strict';
import { link, lstat, mkdir, mkdtemp, readFile, readdir, symlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createCommandShim, writeCommandWrapper } from '../bin/platform.mjs';

const now = new Date().toISOString();
const time = now.slice(11, 19).replaceAll(':', '');
const scratch = fileURLToPath(new URL(`../../.onetime/${now.slice(0, 10)}/${time}-service-wrappers/`, import.meta.url));
const shell = [
    '#!/bin/sh',
    'basedir=$(dirname "$0") || exit 1',
    'if command -v cygpath >/dev/null 2>&1; then',
    '  basedir=$(cygpath -m "$basedir") || exit 1',
    'fi',
    'exec node "$basedir/arkcode.mjs" "$@"',
    ''
].join('\n');

async function fixture() {
    await mkdir(scratch, { recursive: true });
    const directory = join(await mkdtemp(join(scratch, 'Ark Code ')), 'bin');
    await mkdir(directory);
    const target = join(directory, 'arkcode.mjs');
    await writeFile(target, 'console.log(JSON.stringify(process.argv.slice(2)));\n');
    return { directory, target, name: 'arkcode', platform: 'win32' };
}

test('Windows service wrappers use the adjacent CLI and reuse matching files on reinstall', async () => {
    const options = await fixture();
    const { directory, target } = options;
    const main = join(directory, 'arkcode.cmd');
    const expected = {
        'arkcode.cmd': `@echo off\r\nnode "${target.replaceAll('%', '%%')}" %*\r\n`,
        arkcode: shell,
        'arkcode-agent': shell,
        'arkcode-agent.cmd': '@echo off\r\nnode "%~dp0arkcode.mjs" %*\r\n'
    };
    assert.equal(await writeCommandWrapper(options), main);
    assert.deepEqual((await readdir(directory)).sort(), [...Object.keys(expected), 'arkcode.mjs'].sort());
    const stamp = new Date('2020-01-01T00:00:00Z');
    for (const name of Object.keys(expected)) {
        await utimes(join(directory, name), stamp, stamp);
    }
    assert.equal(await writeCommandWrapper(options), main);
    for (const [name, text] of Object.entries(expected)) {
        const file = join(directory, name);
        assert.equal(await readFile(file, 'utf8'), text);
        assert.equal((await lstat(file)).mtimeMs, stamp.getTime());
    }
});

test('Windows service installation checks for conflicts before creating any wrappers', async () => {
    for (const name of ['arkcode', 'arkcode-agent', 'arkcode-agent.cmd', 'arkcode.cmd']) {
        const options = await fixture();
        const file = join(options.directory, name);
        await writeFile(file, 'another command');
        await assert.rejects(writeCommandWrapper(options), error => error.message.includes(file) && /move .*retry/i.test(error.message));
        assert.equal(await readFile(file, 'utf8'), 'another command');
        assert.deepEqual((await readdir(options.directory)).sort(), [name, 'arkcode.mjs'].sort());
    }
});

test('Windows service installation preserves links, including a hard link with matching text', async () => {
    const options = await fixture();
    const alias = join(options.directory, 'arkcode-agent');
    const other = join(options.directory, '..', 'other');
    await writeFile(other, shell);
    await link(other, alias);
    await assert.rejects(writeCommandWrapper(options), error => error.message.includes(alias));
    assert.equal((await lstat(alias)).nlink, 2);
    assert.equal(await readFile(other, 'utf8'), shell);

    const linked = await fixture();
    const path = join(linked.directory, 'arkcode');
    await symlink(options.directory, path, 'junction');
    await assert.rejects(writeCommandWrapper(linked), error => error.message.includes(path));
    assert.ok((await lstat(path)).isSymbolicLink());
});

test('Windows IDE wrappers, other targets and external shims keep their .cmd-only behavior', async () => {
    const options = await fixture();
    const { directory, target } = options;
    await writeCommandWrapper({ ...options, name: 'arkcode-ide', target: join(directory, 'arkcode-ide.mjs') });
    await writeCommandWrapper({ ...options, target: join(directory, 'other.mjs') });
    assert.deepEqual((await readdir(directory)).sort(), ['arkcode-ide.cmd', 'arkcode.cmd', 'arkcode.mjs']);
    const external = join(directory, '..', 'external');
    await writeCommandWrapper({ ...options, directory: external });
    assert.deepEqual(await readdir(external), ['arkcode.cmd']);
    const shim = join(directory, '..', 'shim');
    await createCommandShim({ ...options, directory: shim, wrapperPath: join(external, 'arkcode.cmd') });
    assert.deepEqual(await readdir(shim), ['arkcode.cmd']);
    assert.equal(await readFile(join(shim, 'arkcode.cmd'), 'utf8'), `@echo off\r\nnode "${target.replaceAll('%', '%%')}" %*\r\n`);
});

test('POSIX service installation keeps a single executable wrapper with the absolute target', async () => {
    const options = await fixture();
    const { directory, target } = options;
    const path = await writeCommandWrapper({ ...options, platform: 'linux' });
    assert.equal(path, join(directory, 'arkcode'));
    assert.deepEqual((await readdir(directory)).sort(), ['arkcode', 'arkcode.mjs']);
    const escaped = target.replace(/[\\"$`]/g, '\\$&');
    assert.equal(await readFile(path, 'utf8'), `#!/bin/sh\nexec node "${escaped}" "$@"\n`);
    if (process.platform !== 'win32') {
        assert.equal((await lstat(path)).mode & 0o777, 0o755);
    }
});
