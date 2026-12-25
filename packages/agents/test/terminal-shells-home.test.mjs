// After the build, run from app/: node --test packages/agents/test/terminal-shells-home.test.mjs
import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { resolveTerminalShell } from '../lib/backend/terminal/terminal-shells.js';

test('custom executable expands a leading tilde to the home directory', () => {
    const shellName = process.platform === 'win32' ? 'my-shell.exe' : 'my-shell';
    let seen = '';
    const result = resolveTerminalShell(
        { shell: 'custom', executable: `~/${shellName}`, args: [], env: {} },
        { executable: (candidate) => { seen = candidate; return true; } }
    );
    const expected = join(homedir(), shellName);
    assert.equal(result.executable, expected);
    assert.equal(seen, expected);
});

test('custom executable keeps ~user paths unchanged and rejects them as not absolute', () => {
    assert.throws(
        () => resolveTerminalShell(
            { shell: 'custom', executable: '~user/my-shell', args: [], env: {} },
            { executable: () => true }
        ),
        /absolute path/
    );
});
