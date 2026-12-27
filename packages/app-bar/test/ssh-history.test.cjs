const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { mkdir, mkdtemp, readFile, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
require('@theia/core/shared/reflect-metadata');
const { SshHistory } = require('../lib/node/ssh-history');
const { SshTunnels } = require('../lib/node/ssh-tunnels');

const target = { host: 'alias:2222', user: 'tester' };
const session = { directories: ['/a', '/b'], active: '/b' };

async function fixture() {
    const [date, time] = new Date().toISOString().split('T');
    const base = join(__dirname, '../../../../.onetime', date);
    await mkdir(base, { recursive: true });
    return mkdtemp(join(base, `${time.slice(0, 8).replaceAll(':', '')}-ssh-history-`));
}

test('MRU serializes login and workspace changes, preserves sessions across restart and limits history', async () => {
    const directory = await fixture();
    const history = new SshHistory(directory);
    const hosts = Array.from({ length: 21 }, (_, i) => ({ ...target, host: `alias${i}` }));
    await Promise.all(hosts.map(host => history.recordLogin(host)));
    assert.deepEqual(await history.recentHosts(), hosts.slice(1).reverse());
    await history.saveSession(hosts[1], session);
    assert.deepEqual((await history.recentHosts())[0], hosts[20]);
    await history.recordLogin(hosts[1]);
    const restarted = new SshHistory(directory);
    assert.deepEqual(await restarted.recentHosts(), [hosts[1], ...hosts.slice(2).reverse()]);
    assert.deepEqual(await restarted.readSession(hosts[1]), session);
});

test('original host, port and user isolate sessions; empty sessions persist independently of missing sessions', async () => {
    const directory = await fixture();
    const history = new SshHistory(directory);
    assert.deepEqual(await history.recentHosts(), []);
    await history.saveSession(target, session);
    assert.deepEqual(await history.recentHosts(), []);
    await history.recordLogin({ ...target, password: 'secret', customConfigFile: 'private' });
    await history.saveSession(target, { ...session, token: 'secret' });
    const stored = JSON.parse(await readFile(join(directory, 'ssh-history.json'), 'utf8'));
    assert.deepEqual(stored, [{ ...target, session }]);
    for (const other of [{ ...target, host: 'alias' }, { ...target, host: 'other:2222' }, { ...target, user: 'other' }]) {
        await history.recordLogin(other);
        assert.equal(await history.readSession(other), undefined);
    }
    assert.deepEqual(await history.readSession(target), session);
    await history.saveSession(target, { directories: [], active: '/b' });
    assert.deepEqual(await new SshHistory(directory).readSession(target), { directories: [] });
});

test('closed folders persist per SSH target with a bounded, deduplicated history', async () => {
    const directory = await fixture();
    const history = new SshHistory(directory);
    const other = { ...target, user: 'other' };
    await history.recordLogin(target);
    await history.recordLogin(other);
    const recent = Array.from({ length: 21 }, (_, i) => `file:///project/${i}`);
    await history.saveSession(target, { directories: [], recent: [null, '', recent[0], ...recent] });
    const restarted = new SshHistory(directory);
    assert.deepEqual(await restarted.readSession(target), { directories: [], recent: recent.slice(0, 20) });
    assert.equal(await restarted.readSession(other), undefined);
});

test('only live ports can access sessions and resolved hostnames stay out of history', async t => {
    const directory = await fixture();
    const previous = process.env.THEIA_CONFIG_DIR;
    process.env.THEIA_CONFIG_DIR = directory;
    t.after(() => {
        if (previous === undefined) {
            delete process.env.THEIA_CONFIG_DIR;
        } else {
            process.env.THEIA_CONFIG_DIR = previous;
        }
    });
    const tunnels = new SshTunnels({ register: () => ({ dispose() {} }) });
    t.after(() => tunnels.onStop());
    const remote = { name: 'resolved.invalid', client: new EventEmitter(), onDidDisconnect: () => ({ dispose() {} }), dispose() {} };
    const port = Number(await tunnels.open(target, remote));
    assert.deepEqual(await tunnels.recentHosts(), []);
    tunnels.recordLogin(port);
    assert.deepEqual(await tunnels.recentHosts(), [target]);
    await tunnels.saveSession(port, session);
    assert.deepEqual(await tunnels.readSession(port), session);
    remote.client.emit('close');
    assert.equal(await tunnels.readSession(port), undefined);
    tunnels.close(port);
    await tunnels.saveSession(port, { directories: [] });
    assert.deepEqual(await new SshHistory(directory).readSession(target), session);
});

test('an inaccessible configuration directory does not reject login', async () => {
    const file = join(await fixture(), 'file');
    await writeFile(file, '');
    const history = new SshHistory(file);
    await history.recordLogin(target);
    assert.deepEqual(await history.recentHosts(), []);
});
