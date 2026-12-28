const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
    LEGACY_REMOTE_GRACE_MINUTES,
    REMOTE_IDE_RETENTION,
    REMOTE_NODE_RETENTION,
    REMOTE_STAGING_MAX_AGE_MS,
    buildListDirectoryNamesScript,
    buildListLegacyRemoteDirectoriesScript,
    buildListProcessesScript,
    buildMovePathScript,
    buildRemoveDirectoryScript,
    compareRemoteVersions,
    createRemoteStagingDirectoryName,
    getLegacyRemoteAppDirectoryNamePattern,
    getRemoteStagingTimestamp,
    isLegacyRemoteAppDirectoryName,
    isRemoteIdeVersionName,
    isRemoteNodeDirectoryName,
    planRemoteIdeCleanup,
    planRemoteNodeCleanup,
    planRemoteStagingCleanup,
    quotePosixShell,
    quoteWindowsPowerShell,
    sanitizeRemoteDirectoryName,
} = require('../lib/node/remote-layout');

test('constants expose the expected retention and timing defaults', () => {
    assert.equal(REMOTE_IDE_RETENTION, 2);
    assert.equal(REMOTE_NODE_RETENTION, 2);
    assert.equal(REMOTE_STAGING_MAX_AGE_MS, 60 * 60 * 1000);
    assert.equal(LEGACY_REMOTE_GRACE_MINUTES, 10);
});

test('sanitizeRemoteDirectoryName removes forbidden characters and converts separators', () => {
    assert.equal(sanitizeRemoteDirectoryName('Ark@Code: "Pro"/Test?*<>|\\'), 'ArkCode Pro-Test');
    assert.equal(sanitizeRemoteDirectoryName('@arkcode/app'), 'arkcode-app');
    assert.equal(sanitizeRemoteDirectoryName('../a/b/c'), '..-a-b-c');
    assert.equal(sanitizeRemoteDirectoryName(''), '');
});

test('legacy remote app directory pattern matches only complete sanitized names', () => {
    const pattern = getLegacyRemoteAppDirectoryNamePattern('ark-code');
    assert.ok(pattern.test('.ark-code-0.8.28-remote'));
    assert.ok(pattern.test('.ark-code-0.8.28-rc.1-remote'));
    assert.ok(isLegacyRemoteAppDirectoryName('.ark-code-1.2.3-remote', 'ark-code'));
    assert.equal(isLegacyRemoteAppDirectoryName('.ark-code-0.8-remote', 'ark-code'), false);
    assert.equal(isLegacyRemoteAppDirectoryName('.ark-code-0.8.28', 'ark-code'), false);
    assert.equal(isLegacyRemoteAppDirectoryName('ark-code-0.8.28-remote', 'ark-code'), false);
    assert.equal(isLegacyRemoteAppDirectoryName('.ark-code-0.8.28-remote-old', 'ark-code'), false);
    assert.equal(isLegacyRemoteAppDirectoryName('.other-0.8.28-remote', 'ark-code'), false);
    assert.equal(isLegacyRemoteAppDirectoryName('.ark-code-0.8.28-remote', 'ark/code'), true);
    assert.equal(isLegacyRemoteAppDirectoryName('.ark/code-0.8.28-remote', 'ark/code'), false);
    assert.equal(isLegacyRemoteAppDirectoryName('.ark/code-0.8.28-remote', 'ark-code'), false);

    const special = getLegacyRemoteAppDirectoryNamePattern('Ark.Code (Pro)+[x]');
    assert.ok(special.test('.Ark.Code (Pro)+[x]-0.8.28-remote'));
    assert.equal(special.test('.ArkXCode (Pro)+[x]-0.8.28-remote'), false);
    assert.equal(special.test('.Ark.Code (Pro)+x-0.8.28-remote'), false);
    assert.ok(isLegacyRemoteAppDirectoryName('.Ark.Code (Pro)+[x]-2.0.0-beta.2-remote', 'Ark.Code (Pro)+[x]'));
});

test('isRemoteIdeVersionName accepts semver directory names only', () => {
    for (const name of ['0.8.28', '1.2.3-beta.1', '1.2.3+build.5', '1.2.3-rc.1+build-9']) {
        assert.equal(isRemoteIdeVersionName(name), true, name);
    }
    for (const name of ['', 'latest', 'v1.2.3', '1.2', '1.2.3.4', '1.2.3-', '1.2.3/evil', '1.2.3\\evil', '1.2.3 ', '../1.2.3']) {
        assert.equal(isRemoteIdeVersionName(name), false, name);
    }
});

test('isRemoteNodeDirectoryName accepts platform node directory names only', () => {
    for (const name of ['node-v18.19.0-win-x64', 'node-v20.11.1-darwin-arm64', 'node-v21.7.3-linux-x64']) {
        assert.equal(isRemoteNodeDirectoryName(name), true, name);
    }
    for (const name of ['', 'node-v20.11-linux-x64', 'node-v20.11.1-solaris-x64', 'node-v20.11.1-linux', 'node-v20.11.1-linux-x64-extra', 'node-v20.11.1-linux-x64 ', 'v20.11.1-linux-x64', 'node-v20.11.1-linux-x64/evil']) {
        assert.equal(isRemoteNodeDirectoryName(name), false, name);
    }
});

test('compareRemoteVersions compares SemVer precedence', () => {
    assert.ok(compareRemoteVersions('0.8.10', '0.8.9') > 0);
    assert.ok(compareRemoteVersions('0.8.9', '0.8.10') < 0);
    assert.ok(compareRemoteVersions('1.10.0', '1.9.0') > 0);
    assert.ok(compareRemoteVersions('2.0.0', '1.99.99') > 0);
    assert.ok(compareRemoteVersions('1.0.0', '1.0.0-rc.1') > 0);
    assert.ok(compareRemoteVersions('1.0.0-rc.1', '1.0.0') < 0);
    assert.equal(compareRemoteVersions('1.2.3', '1.2.3+build.7'), 0);
    assert.equal(compareRemoteVersions('1.2.3-rc.1+build.1', '1.2.3-rc.1+build.9'), 0);
    assert.ok(compareRemoteVersions('1.0.0-alpha', '1.0.0-alpha.1') < 0);
    assert.ok(compareRemoteVersions('1.0.0-alpha.1', '1.0.0-alpha.beta') < 0);
    assert.ok(compareRemoteVersions('1.0.0-beta.2', '1.0.0-beta.11') < 0);
    assert.ok(compareRemoteVersions('1.0.0-1', '1.0.0-alpha') < 0);
});

test('compareRemoteVersions orders the SemVer prerelease sequence', () => {
    const ordered = [
        '1.0.0-alpha',
        '1.0.0-alpha.1',
        '1.0.0-alpha.beta',
        '1.0.0-beta',
        '1.0.0-beta.2',
        '1.0.0-beta.11',
        '1.0.0-rc.1',
        '1.0.0',
    ];
    for (let index = 0; index < ordered.length - 1; index++) {
        assert.ok(compareRemoteVersions(ordered[index], ordered[index + 1]) < 0, `${ordered[index]} < ${ordered[index + 1]}`);
        assert.ok(compareRemoteVersions(ordered[index + 1], ordered[index]) > 0, `${ordered[index + 1]} > ${ordered[index]}`);
    }
});

test('staging directory names sanitize tokens and handle non-finite timestamps', () => {
    assert.equal(createRemoteStagingDirectoryName(1700000000123.9, 'tok!@#$%^&*()-_'), '1700000000123-tok-_');
    assert.equal(createRemoteStagingDirectoryName(1700000000123.9, 'abc def'), '1700000000123-abcdef');
    assert.equal(createRemoteStagingDirectoryName(42, '***'), '42-staging');
    assert.equal(createRemoteStagingDirectoryName(42, ''), '42-staging');
    assert.equal(createRemoteStagingDirectoryName(-5, 'token'), '0-token');
    assert.equal(createRemoteStagingDirectoryName(Number.NaN, 'token'), '0-token');
    assert.equal(createRemoteStagingDirectoryName(Number.POSITIVE_INFINITY, 'token'), '0-token');

    assert.equal(getRemoteStagingTimestamp('1700000000123-abc_1'), 1700000000123);
    assert.equal(getRemoteStagingTimestamp('123-abc-extra'), 123);
    assert.equal(getRemoteStagingTimestamp('bad-123'), undefined);
    assert.equal(getRemoteStagingTimestamp('123-'), undefined);
    assert.equal(getRemoteStagingTimestamp('123-abc def'), undefined);
    assert.equal(getRemoteStagingTimestamp('12.3-abc'), undefined);
    assert.equal(getRemoteStagingTimestamp(`${'9'.repeat(400)}-token`), undefined);
});

test('planRemoteIdeCleanup protects current and active versions before retention', () => {
    const result = planRemoteIdeCleanup({
        currentVersion: '0.8.20',
        activeVersions: ['0.8.10'],
        directoryNames: ['0.8.9', '0.8.10', '0.8.20', '0.8.21', '0.8.20', 'not-a-version'],
    });
    assert.deepEqual(result, {
        keep: ['0.8.20', '0.8.10'],
        remove: ['0.8.21', '0.8.9'],
    });
});

test('planRemoteIdeCleanup tops up keep with the newest unprotected versions', () => {
    const result = planRemoteIdeCleanup({
        currentVersion: '0.8.10',
        activeVersions: [],
        directoryNames: ['0.8.9', '0.8.10', '0.8.11', '0.8.12', 'invalid'],
    });
    assert.deepEqual(result, {
        keep: ['0.8.12', '0.8.10'],
        remove: ['0.8.11', '0.8.9'],
    });
});

test('planRemoteIdeCleanup does not fabricate missing protected versions and honors custom retention', () => {
    const result = planRemoteIdeCleanup({
        currentVersion: '9.9.9',
        activeVersions: ['8.8.8'],
        directoryNames: ['1.0.0', '2.0.0', '2.0.0', '3.0.0'],
        retention: 3,
    });
    assert.deepEqual(result, {
        keep: ['3.0.0', '2.0.0', '1.0.0'],
        remove: [],
    });

    const protectedOnly = planRemoteIdeCleanup({
        currentVersion: '1.0.0',
        activeVersions: ['2.0.0'],
        directoryNames: ['1.0.0', '2.0.0', '3.0.0', '4.0.0'],
        retention: 0,
    });
    assert.deepEqual(protectedOnly, {
        keep: ['2.0.0', '1.0.0'],
        remove: ['4.0.0', '3.0.0'],
    });
});

test('planRemoteNodeCleanup protects current and active directories and sorts by runtime version', () => {
    const result = planRemoteNodeCleanup({
        currentDirectoryName: 'node-v20.11.1-linux-x64',
        activeDirectoryNames: ['node-v18.19.0-darwin-arm64'],
        directoryNames: [
            'node-v18.19.0-darwin-arm64',
            'node-v20.11.1-linux-x64',
            'node-v20.11.0-linux-x64',
            'node-v21.0.0-linux-x64',
            'node-v20.9.0-linux-x64',
            'invalid',
        ],
    });
    assert.deepEqual(result, {
        keep: ['node-v20.11.1-linux-x64', 'node-v18.19.0-darwin-arm64'],
        remove: ['node-v21.0.0-linux-x64', 'node-v20.11.0-linux-x64', 'node-v20.9.0-linux-x64'],
    });
});

test('planRemoteNodeCleanup compares runtime versions numerically and tie-breaks by name', () => {
    const result = planRemoteNodeCleanup({
        currentDirectoryName: 'node-v99.0.0-linux-x64',
        activeDirectoryNames: [],
        directoryNames: [
            'node-v20.9.0-linux-x64',
            'node-v20.11.0-linux-arm64',
            'node-v20.11.0-linux-x64',
            'node-v20.10.0-linux-x64',
        ],
        retention: 3,
    });
    assert.deepEqual(result, {
        keep: ['node-v20.11.0-linux-arm64', 'node-v20.11.0-linux-x64', 'node-v20.10.0-linux-x64'],
        remove: ['node-v20.9.0-linux-x64'],
    });
});

test('planRemoteStagingCleanup removes entries exactly at the age boundary and ignores future or invalid names', () => {
    const now = 1_700_000_000_000;
    const removed = planRemoteStagingCleanup({
        now,
        maxAgeMs: 1_000,
        directoryNames: [
            '1699999999000-exact',
            '1699999999001-too-young',
            '1699999998999-older',
            '1700000000001-future',
            '1700000000000-now',
            'not-a-staging-name',
            '123-valid-old',
            '1699999999000-b',
            '1699999999000-a',
        ],
    });
    assert.deepEqual(removed, [
        '123-valid-old',
        '1699999998999-older',
        '1699999999000-a',
        '1699999999000-b',
        '1699999999000-exact',
    ]);
});

test('planRemoteStagingCleanup uses the default maximum age', () => {
    const now = 1_700_000_000_000;
    const removed = planRemoteStagingCleanup({
        now,
        directoryNames: [
            `${now - REMOTE_STAGING_MAX_AGE_MS}-expired`,
            `${now - REMOTE_STAGING_MAX_AGE_MS + 1}-fresh`,
        ],
    });
    assert.deepEqual(removed, [`${now - REMOTE_STAGING_MAX_AGE_MS}-expired`]);
});

test('shell quoting preserves spaces, dollars and single quotes', () => {
    assert.equal(quotePosixShell('hello world'), "'hello world'");
    assert.equal(quotePosixShell("it's"), "'it'\\''s'");
    assert.equal(quotePosixShell("a'b'c"), "'a'\\''b'\\''c'");
    assert.equal(quotePosixShell('$HOME'), "'$HOME'");
    assert.equal(quotePosixShell(''), "''");

    assert.equal(quoteWindowsPowerShell('C:\\Program Files\\Ark Code'), "'C:\\Program Files\\Ark Code'");
    assert.equal(quoteWindowsPowerShell("it's"), "'it''s'");
    assert.equal(quoteWindowsPowerShell("a'b'c"), "'a''b''c'");
    assert.equal(quoteWindowsPowerShell(''), "''");
});

test('list directory and process scripts match posix and windows commands', () => {
    assert.equal(
        buildListDirectoryNamesScript('posix', "/tmp/ark code's"),
        "ls -1A '/tmp/ark code'\\''s' 2>/dev/null || true",
    );
    assert.equal(
        buildListDirectoryNamesScript('windows', 'C:\\Users\\Test User'),
        String.raw`Get-ChildItem -LiteralPath 'C:\Users\Test User' -Directory -Force -Name -ErrorAction SilentlyContinue`,
    );
    assert.equal(buildListProcessesScript('posix'), 'ps -ax -o command= 2>/dev/null || true');
    assert.equal(
        buildListProcessesScript('windows'),
        'Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Select-Object -ExpandProperty CommandLine',
    );
});

test('legacy remote directory scripts apply grace minutes and sanitize the app name', () => {
    const posixScript = buildListLegacyRemoteDirectoriesScript('posix', '/home/ark user', 'ark/code', 3.2);
    assert.equal(
        posixScript,
        String.raw`find '/home/ark user' -maxdepth 1 -type d -name '.ark-code-*-remote' -mmin +4 -exec basename {} \; 2>/dev/null || true`,
    );
    assert.equal(posixScript.includes('$'), false);
    assert.equal(posixScript.includes('\\;'), true);
    assert.equal(
        buildListLegacyRemoteDirectoriesScript('posix', '/home/ark', 'ark-code', 0),
        String.raw`find '/home/ark' -maxdepth 1 -type d -name '.ark-code-*-remote' -mmin +1 -exec basename {} \; 2>/dev/null || true`,
    );
    assert.equal(
        buildListLegacyRemoteDirectoriesScript('posix', '/home/ark', 'ark-code'),
        String.raw`find '/home/ark' -maxdepth 1 -type d -name '.ark-code-*-remote' -mmin +10 -exec basename {} \; 2>/dev/null || true`,
    );

    const legacyRegexSource = '^\\.ark-code-\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?-remote$';
    const windowsScript = buildListLegacyRemoteDirectoriesScript('windows', 'C:\\Users\\Test User', 'ark/code', 5.1);
    const expectedWindows = String.raw`Get-ChildItem -LiteralPath 'C:\Users\Test User' -Directory -Force | Where-Object { $_.Name -match '${legacyRegexSource}' -and $_.LastWriteTime -lt (Get-Date).AddMinutes(-6) } | Select-Object -ExpandProperty Name`;
    assert.equal(windowsScript, expectedWindows);
    assert.equal(
        buildListLegacyRemoteDirectoriesScript('windows', 'C:\\Users\\Test', 'ark-code'),
        String.raw`Get-ChildItem -LiteralPath 'C:\Users\Test' -Directory -Force | Where-Object { $_.Name -match '${legacyRegexSource}' -and $_.LastWriteTime -lt (Get-Date).AddMinutes(-10) } | Select-Object -ExpandProperty Name`,
    );
});

test('remove and move scripts quote paths for posix and windows', () => {
    assert.equal(buildRemoveDirectoryScript('posix', "/tmp/a b'c"), "rm -rf '/tmp/a b'\\''c'");
    assert.equal(
        buildRemoveDirectoryScript('windows', "C:\\Temp\\ark's"),
        String.raw`Remove-Item -LiteralPath 'C:\Temp\ark''s' -Recurse -Force -ErrorAction SilentlyContinue`,
    );
    assert.equal(
        buildMovePathScript('posix', "/src/a b'c", '/dst/x y'),
        "mv '/src/a b'\\''c' '/dst/x y'",
    );
    assert.equal(
        buildMovePathScript('windows', "C:\\Temp\\ark's", 'D:\\Target Folder'),
        String.raw`Move-Item -LiteralPath 'C:\Temp\ark''s' -Destination 'D:\Target Folder'`,
    );
});

test('posix scripts never emit shell variable syntax', () => {
    const scripts = [
        buildListDirectoryNamesScript('posix', '/home/ark'),
        buildListProcessesScript('posix'),
        buildListLegacyRemoteDirectoriesScript('posix', '/home/ark', 'ark-code'),
        buildRemoveDirectoryScript('posix', '/home/ark/.ark-code'),
        buildMovePathScript('posix', '/home/ark/a', '/home/ark/b'),
    ];
    for (const script of scripts) {
        assert.equal(script.includes('$'), false, script);
    }
});
