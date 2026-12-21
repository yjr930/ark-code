import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { archiveDirectory } from './component-release.mjs';
import { extractArchive } from '../bin/platform.mjs';

const workspace = fileURLToPath(new URL('../../', import.meta.url));
const directoryLink = process.platform === 'win32' ? 'junction' : 'dir';

async function fixture() {
    const now = new Date().toISOString();
    const time = now.slice(11, 19).replaceAll(':', '');
    const day = join(workspace, '.onetime', now.slice(0, 10));
    await mkdir(day, { recursive: true });
    const prefix = await mkdtemp(join(day, `${time}-archive-mac-metadata-`));
    return {
        prefix,
        source: join(prefix, 'source'),
        archive: join(prefix, 'payload.tar.gz'),
        destination: join(prefix, 'extracted')
    };
}

test('archives and extracts nested files and symbolic links without AppleDouble members', async () => {
    const { source, archive, destination } = await fixture();
    const inner = join(source, 'nested', 'deeper');
    await mkdir(inner, { recursive: true });
    const smallContent = 'small fixture file\n';
    const largeContent = `large fixture file\n${'payload line\n'.repeat(200)}`;
    const smallFile = join(source, 'small.txt');
    const largeFile = join(inner, 'large.txt');
    await writeFile(smallFile, smallContent);
    await writeFile(largeFile, largeContent);
    const linkPath = join(source, 'nested', 'large-link.txt');
    if (process.platform === 'win32') {
        await symlink(inner, join(source, 'nested', 'deeper-link'), directoryLink);
    } else {
        await symlink(join('deeper', 'large.txt'), linkPath);
    }

    await archiveDirectory(source, archive, { dereference: false });

    const archiveInfo = await lstat(archive);
    assert.equal(archiveInfo.isFile(), true);
    assert.ok(archiveInfo.size > 0, 'archive must be non-empty');

    await extractArchive(archive, destination);

    assert.equal(await readFile(join(destination, 'small.txt'), 'utf8'), smallContent);
    assert.equal(await readFile(join(destination, 'nested', 'deeper', 'large.txt'), 'utf8'), largeContent);

    if (process.platform === 'win32') {
        const junction = await lstat(join(destination, 'nested', 'deeper-link'));
        assert.equal(junction.isSymbolicLink(), true);
    } else {
        const extractedLink = await lstat(join(destination, 'nested', 'large-link.txt'));
        assert.equal(extractedLink.isSymbolicLink(), true);
    }

    const listed = spawnSync('tar', ['-tzf', archive], { encoding: 'utf8' });
    assert.equal(listed.status, 0, listed.stderr);
    const members = listed.stdout.split('\n').filter(line => line.length > 0);
    assert.ok(members.length > 0);
    for (const member of members) {
        assert.equal(basename(member).startsWith('._'), false, `unexpected AppleDouble member: ${member}`);
    }

    if (process.platform === 'darwin') {
        const setResult = spawnSync('xattr', ['-w', 'com.example.arkcode-test', 'value', smallFile]);
        if (setResult.status === 0) {
            await archiveDirectory(source, archive, { dereference: false });
            const afterXattr = spawnSync('tar', ['-tzf', archive], { encoding: 'utf8' });
            assert.equal(afterXattr.status, 0, afterXattr.stderr);
            const xattrMembers = afterXattr.stdout.split('\n').filter(line => line.length > 0);
            for (const member of xattrMembers) {
                assert.equal(basename(member).startsWith('._'), false, `unexpected AppleDouble member: ${member}`);
            }
        }
    }
});
