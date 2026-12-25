import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = new URL('../bin/arkcode.mjs', import.meta.url);

// Run the actual CLI in an isolated Node process with the built-in spawn replaced before import.
const mock = `
    import childProcess from 'node:child_process';
    import { EventEmitter } from 'node:events';
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const scenario = process.env.SCENARIO;
    const exists = fs.existsSync;
    fs.existsSync = path => String(path).endsWith('components.json') ? scenario === 'installed' : exists(path);
    const counts = () => ['SIGINT', 'SIGTERM'].map(name => process.listenerCount(name));
    const before = counts();
    process.on('exit', () => {
        if (String(counts()) !== String(before)) console.error('Leaked signal listeners');
    });
    childProcess.spawn = (file, args, options) => {
        console.log(JSON.stringify({ file, args, options }));
        const child = new EventEmitter();
        child.kill = signal => {
            console.log('relayed ' + signal);
            setImmediate(() => child.emit('exit', null, signal));
        };
        setImmediate(() => {
            if (scenario === 'missing') return child.emit('error', new Error('spawn ssh ENOENT'));
            child.emit('spawn');
            if (scenario.startsWith('SIG')) return process.emit(scenario);
            child.emit('exit', scenario === 'bind-error' ? 255 : 0, null);
        });
        return child;
    };
    syncBuiltinESMExports();
    await import(process.argv[1]);
`;

function run(args, scenario = 'normal') {
    const home = fileURLToPath(new URL('./.remote-agents-test-home', import.meta.url));
    const result = spawnSync(process.execPath, ['--input-type=module', '--eval', mock, '--', cli.href, ...args], {
        encoding: 'utf8', timeout: 10000, windowsHide: true,
        env: { SystemRoot: process.env.SystemRoot, ARKCODE_HOME: home, ARKCODE_INSTALL_PREFIX: home, SCENARIO: scenario }
    });
    assert.ifError(result.error);
    assert.doesNotMatch(result.stderr, /Leaked signal listeners/);
    return result;
}

test('remote-agents uses a foreground, noninteractive SSH forward for the Web UI', () => {
    const { status, stdout, stderr } = run(['remote-agents', 'Dev_1.site-A']);
    assert.equal(status, 0, stderr);
    assert.deepEqual(JSON.parse(stdout.split('\n')[0]), {
        file: 'ssh',
        args: [
            '-N', '-T', '-a', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
            '-o', 'UpdateHostKeys=no', '-o', 'ExitOnForwardFailure=yes', '-o', 'ControlMaster=no',
            '-o', 'ControlPath=none', '-o', 'ForkAfterAuthentication=no', '-o', 'PermitLocalCommand=no',
            '-L', '127.0.0.1:18444:127.0.0.1:8444', 'Dev_1.site-A'
        ],
        options: { shell: false, stdio: ['ignore', 'inherit', 'inherit'] }
    });
    assert.ok(stdout.includes('https://127.0.0.1:18444/'));
});

test('custom loopback ports and a failed SSH bind do not imply a successful connection', () => {
    const { status, stdout, stderr } = run(['remote-agents', 'dev', '--remote-port', '1', '--local-port', '65535'], 'bind-error');
    assert.equal(status, 255, stderr);
    assert.ok(stdout.includes('127.0.0.1:65535:127.0.0.1:1'));
    assert.ok(stdout.includes('After SSH connects, open https://127.0.0.1:65535/'));
});

test('invalid aliases, arguments and ports fail before spawning SSH', () => {
    for (const args of [
        [], ['-v'], ['.dev'], ['dev user'], ['me@dev'], ['dev:22'], ['dev;ls'], ['例'], ['a'.repeat(65)],
        ['dev', 'other'], ['dev', '--bind', 'host'], ['dev', '--local-port', '1', '--local-port', '2'],
        ['dev', '--remote-port'], ...['0', '65536', '+1', '1.2', '1e3', '0x20', ' 80', '80x', '001'].map(value => ['dev', '--local-port', value])
    ]) {
        const { status, stdout, stderr } = run(['remote-agents', ...args]);
        assert.equal(status, 1, args.join(' '));
        assert.match(stderr, /remote-agents failed:/);
        assert.equal(stdout, '');
    }
});

test('spawn failures report the SSH error without a URL', () => {
    const { status, stdout, stderr } = run(['remote-agents', 'dev'], 'missing');
    assert.equal(status, 1);
    assert.match(stderr, /spawn ssh ENOENT/);
    assert.doesNotMatch(stdout, /https:/);
});

for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    test(`remote-agents relays ${signal} and waits for SSH to exit`, () => {
        const { status, stdout, stderr } = run(['remote-agents', 'dev'], signal);
        assert.equal(status, code, stderr);
        assert.ok(stdout.includes(`relayed ${signal}`));
    });
}

test('checkout, installed and command help describe remote-agents', () => {
    for (const scenario of ['checkout', 'installed', 'command']) {
        const { status, stdout, stderr } = run(scenario === 'command' ? ['remote-agents', '--help'] : ['help'], scenario);
        assert.equal(status, 0, stderr);
        assert.ok(stdout.includes('remote-agents <ssh-config-alias> [--local-port <port>] [--remote-port <port>]'));
        assert.equal(stdout.includes('service restart'), scenario === 'checkout');
    }
});
