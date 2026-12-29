const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
require('@theia/core/shared/reflect-metadata');
const { Container } = require('@theia/core/shared/inversify');
const { ContributionProvider, ILogger, MessageService, OS } = require('@theia/core');
const { RemoteCliContribution } = require('@theia/core/lib/node/remote/remote-cli-contribution');
const { BackendRemoteService } = require('@theia/core/lib/node/remote/backend-remote-service');
const { PreferenceConfigurations } = require('@theia/core/lib/common/preferences/preference-configurations');
const { ApplicationPackage } = require('@theia/core/shared/@theia/application-package');
const { RequestService } = require('@theia/core/shared/@theia/request');
const { WorkspaceFileService } = require('@theia/workspace/lib/common');
const { DefaultWorkspaceServer, FileWorkspaceHandlerContribution, WorkspaceCliContribution } =
    require('@theia/workspace/lib/node/default-workspace-server');
const remoteModule = require('@theia/remote/lib/electron-node/remote-backend-module').default;
const { RemoteConnectionService } = require('@theia/remote/lib/electron-node/remote-connection-service');
const { RemoteStatusServiceImpl } = require('@theia/remote/lib/electron-node/remote-status-service');
const { RemoteSetupService } = require('@theia/remote/lib/electron-node/setup/remote-setup-service');
const appModule = require('../lib/node/directory-workspace-backend-module').default;
const { ArkRemoteSetupService } = require('../lib/node/ark-remote-setup-service');
const { bindSshRecovery } = require('../lib/node/ssh-recovery-service');
const layout = require('../lib/node/remote-layout');

const HOME = '/home/tester';
const APP_NAME = 'ark-code';
const VERSION = '0.8.28';
const NODE_DIR_NAME = 'node-v22.20.0-linux-x64';
const NODE_FILE_NAME = 'node-v22.20.0-linux-x64.tar.xz';
const ROOT = `${HOME}/.arkcode-remote`;
const IDE_ROOT = `${ROOT}/ide`;
const NODE_ROOT = `${ROOT}/node`;
const STAGING_ROOT = `${ROOT}/staging`;
const PLATFORM = { os: OS.Type.Linux, arch: 'x64' };

function joinPath(...segments) {
    return segments.join('/');
}

function createScriptService() {
    return {
        joinPath(platform, ...segments) {
            return segments.join(platform.os === OS.Type.Windows ? '\\' : '/');
        },
        mkdir(_platform, remotePath) {
            return `mkdir ${remotePath}`;
        },
        unzip(_platform, file, directory) {
            return `tar -xf "${file}" -C "${directory}"`;
        },
        exec(platform) {
            return platform.os === OS.Type.Windows ? 'PowerShell -Command' : 'sh -c';
        },
        home(platform) {
            return platform.os === OS.Type.Windows ? 'PowerShell -Command $HOME' : 'eval echo ~';
        }
    };
}

function createConnection() {
    const copies = [];
    const connection = {
        remotePort: 0,
        name: 'remote.invalid',
        type: 'SSH',
        async exec(command) {
            if (command === 'uname -s') {
                return { stdout: 'Linux\n', stderr: '' };
            }
            if (command === 'uname -m') {
                return { stdout: 'x86_64\n', stderr: '' };
            }
            if (command === 'eval echo ~') {
                return { stdout: `${HOME}\n`, stderr: '' };
            }
            throw new Error(`Unexpected remote command: ${command}`);
        },
        async copy(localPath, remotePath, onProgress, signal) {
            copies.push({ localPath, remotePath, signal });
            if (onProgress) {
                onProgress({ done: 512, total: 1024 });
            }
        },
        dispose() {}
    };
    return { connection, copies };
}

class FakeArkRemoteSetupService extends ArkRemoteSetupService {
    constructor() {
        super();
        this.events = [];
        this.mkdirCalls = [];
        this.dirExistsQueries = [];
        this.unzipCalls = [];
        this.scriptCalls = [];
        this.startCalls = [];
        this.downloadCalls = [];
        this.appCopies = [];
        this.existingPaths = new Set();
        this.executeHandler = async () => ({ stdout: '', stderr: '' });
        this.copyToRemoteHandler = undefined;
        this.unzipHandler = undefined;
        this.downloadHandler = undefined;

        this.copyService = {
            copyToRemote: async (connection, platform, destination, onProgress, signal) => {
                const call = { connection, platform, destination, onProgress, signal };
                this.appCopies.push(call);
                this.events.push({ type: 'copyToRemote', destination, signal });
                if (this.copyToRemoteHandler) {
                    await this.copyToRemoteHandler(call);
                }
            }
        };
        this.nodeSetupService = {
            getNodeDirectoryName: () => NODE_DIR_NAME,
            getNodeFileName: () => NODE_FILE_NAME,
            downloadNode: async (platform, template, onProgress, signal) => {
                this.downloadCalls.push({ platform, template, signal });
                this.events.push({ type: 'downloadNode', signal });
                if (this.downloadHandler) {
                    await this.downloadHandler({ platform, template, onProgress, signal });
                }
                if (onProgress) {
                    onProgress({ done: 10, total: 20 });
                }
                return `/tmp/${NODE_FILE_NAME}`;
            }
        };
        this.scriptService = createScriptService();
        this.applicationPackage = { pck: { name: APP_NAME, version: VERSION } };
        this.cliContributions = { getContributions: () => [] };
        this.nativeDependencyService = {};
    }

    async mkdirRemote(connection, platform, remotePath, signal) {
        this.mkdirCalls.push({ connection, platform, path: remotePath, signal });
        this.events.push({ type: 'mkdir', path: remotePath });
    }

    async dirExistsRemote(connection, remotePath, signal) {
        this.dirExistsQueries.push({ connection, path: remotePath, signal });
        return this.existingPaths.has(remotePath);
    }

    async unzipRemote(connection, platform, remoteFile, remoteDirectory, signal) {
        this.unzipCalls.push({ connection, platform, file: remoteFile, directory: remoteDirectory, signal });
        this.events.push({ type: 'unzip', file: remoteFile, directory: remoteDirectory });
        if (this.unzipHandler) {
            await this.unzipHandler({ connection, platform, remoteFile, remoteDirectory, signal });
        }
    }

    async executeScriptRemote(connection, platform, script, signal) {
        this.scriptCalls.push({ connection, platform, script, signal });
        this.events.push({ type: 'script', script, signal });
        return this.executeHandler(connection, platform, script, signal);
    }

    async startApplication(connection, platform, remotePath, nodeDir, signal) {
        this.startCalls.push({ connection, platform, remotePath, nodeDir, signal });
        this.events.push({ type: 'start', remotePath, nodeDir });
        return 4321;
    }
}

function addProcessListSkipper(service) {
    service.executeHandler = async (_connection, _platform, script) => {
        if (script === layout.buildListProcessesScript('posix')) {
            return { stdout: '', stderr: 'process-list unavailable' };
        }
        return { stdout: '', stderr: '' };
    };
}

function getStagingDirs(service) {
    const extraMkdirs = service.mkdirCalls.slice(4).map(call => call.path);
    assert.ok(extraMkdirs.every(remotePath => remotePath.startsWith(`${STAGING_ROOT}/`)));
    const stagingDirs = extraMkdirs.filter(remotePath => !remotePath.endsWith('/extract'));
    assert.equal(stagingDirs.length, 2);
    for (const stagingDir of stagingDirs) {
        const name = stagingDir.slice(`${STAGING_ROOT}/`.length);
        assert.notEqual(layout.getRemoteStagingTimestamp(name), undefined, name);
    }
    return stagingDirs;
}

test('fresh remote setup installs into staging paths and starts from versioned directories', async () => {
    const service = new FakeArkRemoteSetupService();
    addProcessListSkipper(service);
    const { connection, copies } = createConnection();
    const controller = new AbortController();
    const reports = [];

    const result = await service.setup({
        connection,
        report: update => reports.push(update),
        nodeDownloadTemplate: 'https://node.invalid/{version}',
        signal: controller.signal
    });

    assert.deepEqual(service.mkdirCalls.slice(0, 4).map(call => call.path), [
        ROOT,
        IDE_ROOT,
        NODE_ROOT,
        STAGING_ROOT
    ]);
    const [nodeStagingDir, appStagingDir] = getStagingDirs(service);

    assert.equal(service.downloadCalls.length, 1);
    assert.equal(service.downloadCalls[0].template, 'https://node.invalid/{version}');
    assert.equal(service.downloadCalls[0].signal, controller.signal);
    assert.equal(copies.length, 1);
    assert.equal(copies[0].remotePath, `${nodeStagingDir}/${NODE_FILE_NAME}`);
    assert.equal(copies[0].signal, controller.signal);
    assert.equal(service.appCopies.length, 1);
    assert.equal(service.appCopies[0].destination.startsWith(`${appStagingDir}/`), true);
    assert.equal(service.appCopies[0].destination.endsWith('.tar'), true);
    assert.equal(service.appCopies[0].signal, controller.signal);

    assert.equal(service.unzipCalls.length, 2);
    assert.equal(service.unzipCalls[0].file, `${nodeStagingDir}/${NODE_FILE_NAME}`);
    assert.equal(service.unzipCalls[0].directory, `${nodeStagingDir}/extract`);
    assert.equal(service.unzipCalls[1].file, service.appCopies[0].destination);
    assert.equal(service.unzipCalls[1].directory, `${appStagingDir}/extract`);

    const scriptTexts = service.scriptCalls.map(call => call.script);
    const expectedNodeMove = layout.buildMovePathScript(
        'posix',
        `${nodeStagingDir}/extract/${NODE_DIR_NAME}`,
        `${NODE_ROOT}/${NODE_DIR_NAME}`
    );
    const expectedAppMove = layout.buildMovePathScript(
        'posix',
        `${appStagingDir}/extract`,
        `${IDE_ROOT}/${VERSION}`
    );
    assert.ok(scriptTexts.includes(expectedNodeMove));
    assert.ok(scriptTexts.includes(expectedAppMove));
    assert.ok(scriptTexts.includes(layout.buildRemoveDirectoryScript('posix', nodeStagingDir)));
    assert.ok(scriptTexts.includes(layout.buildRemoveDirectoryScript('posix', appStagingDir)));

    assert.equal(service.startCalls.length, 1);
    assert.equal(service.startCalls[0].remotePath, `${IDE_ROOT}/${VERSION}`);
    assert.equal(service.startCalls[0].nodeDir, `${NODE_ROOT}/${NODE_DIR_NAME}`);
    assert.equal(service.startCalls[0].signal, controller.signal);
    assert.equal(connection.remotePort, 4321);
    assert.deepEqual(result, {
        applicationDirectory: `${IDE_ROOT}/${VERSION}/lib`,
        nodeDirectory: `${NODE_ROOT}/${NODE_DIR_NAME}`
    });

    const startIndex = service.events.findIndex(event => event.type === 'start');
    const cleanupIndex = service.events.findIndex(event => (
        event.type === 'script' && event.script === layout.buildListProcessesScript('posix')
    ));
    assert.ok(startIndex >= 0);
    assert.ok(cleanupIndex > startIndex);
    assert.ok(reports.includes('Identifying remote system...'));
    assert.ok(reports.includes('Downloading Node.js...'));
    assert.ok(reports.includes('Uploading Node.js...'));
    assert.ok(reports.includes('Installing application on remote...'));
    assert.ok(reports.includes('Starting application on remote...'));
    assert.ok(reports.some(update => typeof update === 'object'
        && update.message === 'Downloading Node.js (10 B / 20 B)...'
        && update.work?.done === 10
        && update.work?.total === 20));
    assert.ok(reports.some(update => typeof update === 'object'
        && update.message === 'Uploading Node.js (512 B / 1.0 KB)...'
        && update.work?.done === 512
        && update.work?.total === 1024));
});

test('existing node and application directories skip downloads and staging installs', async () => {
    const service = new FakeArkRemoteSetupService();
    addProcessListSkipper(service);
    service.existingPaths.add(`${NODE_ROOT}/${NODE_DIR_NAME}`);
    service.existingPaths.add(`${IDE_ROOT}/${VERSION}/lib`);
    const { connection, copies } = createConnection();

    const result = await service.setup({
        connection,
        report: () => {}
    });

    assert.deepEqual(service.mkdirCalls.map(call => call.path), [
        ROOT,
        IDE_ROOT,
        NODE_ROOT,
        STAGING_ROOT
    ]);
    assert.equal(service.downloadCalls.length, 0);
    assert.equal(copies.length, 0);
    assert.equal(service.appCopies.length, 0);
    assert.equal(service.unzipCalls.length, 0);
    const scriptTexts = service.scriptCalls.map(call => call.script);
    assert.equal(scriptTexts.some(script => script.startsWith('mv ')), false);
    assert.equal(service.startCalls.length, 1);
    assert.equal(service.startCalls[0].remotePath, `${IDE_ROOT}/${VERSION}`);
    assert.equal(service.startCalls[0].nodeDir, `${NODE_ROOT}/${NODE_DIR_NAME}`);
    assert.equal(connection.remotePort, 4321);
    assert.deepEqual(result, {
        applicationDirectory: `${IDE_ROOT}/${VERSION}/lib`,
        nodeDirectory: `${NODE_ROOT}/${NODE_DIR_NAME}`
    });
});

test('application installation failure removes staging directories and does not start', async () => {
    const cases = [
        {
            name: 'copy failure',
            configure(service) {
                service.copyToRemoteHandler = async () => {
                    throw new Error('copy failed');
                };
            },
            expectedError: /copy failed/
        },
        {
            name: 'unzip failure',
            configure(service) {
                service.unzipHandler = async ({ remoteFile }) => {
                    if (remoteFile.endsWith('.tar')) {
                        throw new Error('unzip failed');
                    }
                };
            },
            expectedError: /unzip failed/
        }
    ];

    for (const testCase of cases) {
        const service = new FakeArkRemoteSetupService();
        addProcessListSkipper(service);
        testCase.configure(service);
        const { connection } = createConnection();
        const controller = new AbortController();

        await assert.rejects(service.setup({
            connection,
            report: () => {},
            signal: controller.signal
        }), testCase.expectedError, testCase.name);

        const [, appStagingDir] = getStagingDirs(service);
        const appArchive = service.appCopies[0].destination;
        assert.equal(path.posix.dirname(appArchive), appStagingDir);
        const removeAppStaging = service.scriptCalls.find(call => (
            call.script === layout.buildRemoveDirectoryScript('posix', appStagingDir)
        ));
        assert.ok(removeAppStaging, testCase.name);
        assert.equal(removeAppStaging.signal, undefined, testCase.name);
        assert.equal(service.startCalls.length, 0, testCase.name);
    }
});

test('cleanupRemote removes stale entries while protecting current, active, fresh and unknown names', async () => {
    const service = new FakeArkRemoteSetupService();
    const now = Date.now();
    const ideNames = [
        VERSION,
        '0.8.27',
        '0.8.26',
        '0.8.25',
        '0.8.24',
        'not-a-version'
    ];
    const activeIdeVersion = '0.8.27';
    const nodeNames = [
        NODE_DIR_NAME,
        'node-v20.11.1-linux-x64',
        'node-v18.19.0-linux-x64',
        'node-v16.20.0-linux-x64',
        'node-not-valid'
    ];
    const activeNodeName = 'node-v20.11.1-linux-x64';
    const legacyNames = [
        '.ark-code-0.8.27-remote',
        '.ark-code-0.8.26-remote',
        '.ark-code-1.2-remote',
        '.other-0.8.26-remote'
    ];
    const activeLegacyName = '.ark-code-0.8.27-remote';
    const staleStagingName = layout.createRemoteStagingDirectoryName(
        now - layout.REMOTE_STAGING_MAX_AGE_MS - 1000,
        'old'
    );
    const freshStagingName = layout.createRemoteStagingDirectoryName(now, 'fresh');
    const stagingNames = [staleStagingName, freshStagingName, 'not-staging'];

    const processLines = [
        `node ${IDE_ROOT}/${activeIdeVersion}/lib/backend/main.js --remote`,
        `node ${NODE_ROOT}/${activeNodeName}/bin/node ${IDE_ROOT}/${VERSION}/lib/backend/main.js`,
        `node ${HOME}/${activeLegacyName}/lib/backend/main.js --remote`
    ];
    const listResponses = new Map([
        [layout.buildListProcessesScript('posix'), { stdout: processLines.join('\n'), stderr: '' }],
        [layout.buildListDirectoryNamesScript('posix', IDE_ROOT), { stdout: ideNames.join('\n'), stderr: '' }],
        [layout.buildListDirectoryNamesScript('posix', NODE_ROOT), { stdout: nodeNames.join('\n'), stderr: '' }],
        [
            layout.buildListLegacyRemoteDirectoriesScript('posix', HOME, APP_NAME),
            { stdout: legacyNames.join('\n'), stderr: '' }
        ],
        [layout.buildListDirectoryNamesScript('posix', STAGING_ROOT), { stdout: stagingNames.join('\n'), stderr: '' }]
    ]);
    const removalPaths = [
        ...ideNames.map(name => `${IDE_ROOT}/${name}`),
        ...nodeNames.map(name => `${NODE_ROOT}/${name}`),
        ...legacyNames.map(name => `${HOME}/${name}`),
        ...stagingNames.map(name => `${STAGING_ROOT}/${name}`)
    ];
    const removalPathsByScript = new Map(
        removalPaths.map(remotePath => [layout.buildRemoveDirectoryScript('posix', remotePath), remotePath])
    );
    const removedPaths = [];
    const unexpectedScripts = [];
    service.executeHandler = async (_connection, _platform, script) => {
        if (listResponses.has(script)) {
            return listResponses.get(script);
        }
        if (removalPathsByScript.has(script)) {
            removedPaths.push(removalPathsByScript.get(script));
            return { stdout: '', stderr: '' };
        }
        unexpectedScripts.push(script);
        return { stdout: '', stderr: '' };
    };

    await service.cleanupRemote(
        { exec: async () => ({ stdout: '', stderr: '' }) },
        PLATFORM,
        {
            homeDirectory: HOME,
            ideRoot: IDE_ROOT,
            nodeRoot: NODE_ROOT,
            stagingRoot: STAGING_ROOT,
            currentVersion: VERSION,
            currentNodeDirectory: NODE_DIR_NAME,
            appName: APP_NAME
        }
    );

    assert.deepEqual(unexpectedScripts, []);
    assert.deepEqual(removedPaths.sort(), [
        `${IDE_ROOT}/0.8.24`,
        `${IDE_ROOT}/0.8.25`,
        `${IDE_ROOT}/0.8.26`,
        `${NODE_ROOT}/node-v16.20.0-linux-x64`,
        `${NODE_ROOT}/node-v18.19.0-linux-x64`,
        `${HOME}/.ark-code-0.8.26-remote`,
        `${STAGING_ROOT}/${staleStagingName}`
    ].sort());
    for (const protectedPath of [
        `${IDE_ROOT}/${VERSION}`,
        `${IDE_ROOT}/${activeIdeVersion}`,
        `${IDE_ROOT}/not-a-version`,
        `${NODE_ROOT}/${NODE_DIR_NAME}`,
        `${NODE_ROOT}/${activeNodeName}`,
        `${NODE_ROOT}/node-not-valid`,
        `${HOME}/${activeLegacyName}`,
        `${HOME}/.ark-code-1.2-remote`,
        `${HOME}/.other-0.8.26-remote`,
        `${STAGING_ROOT}/${freshStagingName}`,
        `${STAGING_ROOT}/not-staging`
    ]) {
        assert.equal(removedPaths.includes(protectedPath), false, protectedPath);
    }
});

test('cleanupRemote skips all removals when process listing fails or is empty', async () => {
    const results = [
        { name: 'stderr', result: { stdout: 'node /some/process', stderr: 'ps failed' } },
        { name: 'empty stdout', result: { stdout: ' \n\t\n', stderr: '' } }
    ];
    for (const testCase of results) {
        const service = new FakeArkRemoteSetupService();
        const scripts = [];
        service.executeHandler = async (_connection, _platform, script) => {
            scripts.push(script);
            return testCase.result;
        };
        await service.cleanupRemote(
            { exec: async () => ({ stdout: '', stderr: '' }) },
            PLATFORM,
            {
                homeDirectory: HOME,
                ideRoot: IDE_ROOT,
                nodeRoot: NODE_ROOT,
                stagingRoot: STAGING_ROOT,
                currentVersion: VERSION,
                currentNodeDirectory: NODE_DIR_NAME,
                appName: APP_NAME
            }
        );
        assert.deepEqual(scripts, [layout.buildListProcessesScript('posix')], testCase.name);
    }
});

test('remote setup module binding resolves ArkRemoteSetupService', () => {
    const container = new Container();
    for (const token of [BackendRemoteService, PreferenceConfigurations, WorkspaceFileService,
        DefaultWorkspaceServer, FileWorkspaceHandlerContribution, WorkspaceCliContribution]) {
        container.bind(token).toConstantValue({});
    }
    container.load(remoteModule, appModule);
    container.rebind(RemoteConnectionService).toConstantValue({});
    container.bind(ILogger).toConstantValue({}).whenTargetNamed('remote:RemoteSSHConnectionProviderImpl');
    container.bind(MessageService).toConstantValue({});
    if (!container.isBound(ApplicationPackage)) {
        container.bind(ApplicationPackage).toConstantValue({ pck: { name: APP_NAME, version: VERSION } });
    }
    if (!container.isBound(RequestService)) {
        container.bind(RequestService).toConstantValue({});
    }
    if (!container.isBoundNamed(ContributionProvider, RemoteCliContribution)) {
        container.bind(ContributionProvider)
            .toConstantValue({ getContributions: () => [] })
            .whenTargetNamed(RemoteCliContribution);
    }
    const setup = container.get(RemoteSetupService);
    assert.ok(setup instanceof ArkRemoteSetupService);
});

function createDetachedSetupService(options = {}) {
    const service = new ArkRemoteSetupService();
    service.scriptService = createScriptService();
    service.applicationPackage = { pck: { name: APP_NAME, version: VERSION } };
    service.cliContributions = { getContributions: () => options.contributions ?? [] };
    service.nativeDependencyService = {};
    service.copyService = {};
    if (options.startupTimeoutMs !== undefined) {
        service.backendStartTimeoutMs = options.startupTimeoutMs;
    }
    if (options.pollIntervalMs !== undefined) {
        service.backendPollIntervalMs = options.pollIntervalMs;
    }
    return service;
}

function createStartConnection(handler) {
    const calls = [];
    const connection = {
        remotePort: 0,
        name: 'remote.invalid',
        type: 'SSH',
        async exec(command, args, options) {
            const call = { command, args, options };
            calls.push(call);
            return handler(call);
        },
        dispose() {}
    };
    return { connection, calls };
}

const VERSION_DIR = `${IDE_ROOT}/${VERSION}`;
const REMOTE_NODE_DIR = `${NODE_ROOT}/${NODE_DIR_NAME}`;

test('startApplication launches the remote backend detached and waits for its listening port', async () => {
    const contributions = [{
        enhanceArgs: async context => {
            assert.equal(context.directory, VERSION_DIR);
            assert.equal(context.platform, PLATFORM);
            return ['--remote-auto-shutdown'];
        }
    }];
    const service = createDetachedSetupService({ contributions, startupTimeoutMs: 2000, pollIntervalMs: 2 });
    const pid = 2468;
    let logReads = 0;
    const { connection, calls } = createStartConnection(call => {
        if (call.command.startsWith('mkdir ')) {
            return { stdout: '', stderr: '' };
        }
        if (call.args === undefined && call.command.startsWith("sh -c '")) {
            return { stdout: `${pid}\n`, stderr: '' };
        }
        if (call.command === 'sh -c' && Array.isArray(call.args)) {
            const script = call.args[0];
            if (script.startsWith('cat ')) {
                logReads++;
                if (logReads < 3) {
                    return { stdout: 'Loading workspace...\n', stderr: '' };
                }
                return { stdout: 'Loading workspace...\nlistening on http://0.0.0.0:4567\n', stderr: '' };
            }
            if (script.startsWith('kill -0 ')) {
                assert.equal(script, `kill -0 ${pid}`);
                return { stdout: '', stderr: '' };
            }
            if (script.startsWith("printf '%s' ")) {
                return { stdout: '', stderr: '' };
            }
        }
        throw new Error(`Unexpected start command: ${call.command} ${JSON.stringify(call.args)}`);
    });

    const port = await service.startApplication(connection, PLATFORM, VERSION_DIR, REMOTE_NODE_DIR);

    assert.equal(port, 4567);
    assert.ok(logReads >= 3);
    const launch = calls.find(call => call.args === undefined && call.command.startsWith("sh -c '"));
    assert.ok(launch);
    assert.equal(launch.args, undefined);
    const command = launch.command;
    assert.ok(command.startsWith("sh -c '"));
    assert.ok(command.endsWith("'"));
    // Decode the outer shell quoting to inspect the script evaluated by the inner sh.
    const inner = command.slice("sh -c '".length, -1).replace(/'\\''/g, "'");
    assert.ok(inner.startsWith(`: > '${VERSION_DIR}/run/backend.log'; cd '${VERSION_DIR}'`));
    assert.ok(inner.includes(`'${REMOTE_NODE_DIR}/bin/node'`));
    assert.ok(inner.includes(`'${VERSION_DIR}/lib/backend/main.js'`));
    assert.ok(inner.includes("'--hostname=0.0.0.0'"));
    assert.ok(inner.includes("'--port=0'"));
    assert.ok(inner.includes("'--remote'"));
    assert.ok(inner.includes("'--remote-auto-shutdown'"));
    assert.ok(inner.includes('export FRONTEND_CONNECTION_TIMEOUT=600000;'));
    assert.ok(inner.includes('nohup'));
    assert.ok(inner.includes(`>> '${VERSION_DIR}/run/backend.log'`));
    assert.ok(inner.includes('2>&1 < /dev/null'));
    assert.ok(inner.includes('& echo $!'));
    assert.ok(calls.some(call => call.command === `mkdir ${VERSION_DIR}/run`));
    const stateWrite = calls.find(call => Array.isArray(call.args)
        && call.args[0].startsWith("printf '%s' ")
        && call.args[0].includes('backend.json'));
    assert.ok(stateWrite);
    assert.ok(stateWrite.args[0].includes(`"pid":${pid}`));
    assert.ok(stateWrite.args[0].includes('"port":4567'));
});

test('startApplication tolerates a failed backend state write', async () => {
    const service = createDetachedSetupService({ startupTimeoutMs: 2000, pollIntervalMs: 2 });
    const { connection } = createStartConnection(call => {
        if (call.command.startsWith('mkdir ')) {
            return { stdout: '', stderr: '' };
        }
        if (call.args === undefined) {
            return { stdout: '3141\n', stderr: '' };
        }
        const script = call.args[0];
        if (script.startsWith('cat ')) {
            return { stdout: 'listening on http://0.0.0.0:4567\n', stderr: '' };
        }
        if (script.startsWith('kill -0 ')) {
            return { stdout: '', stderr: '' };
        }
        if (script.startsWith("printf '%s' ")) {
            throw new Error('state write failed');
        }
        throw new Error(`Unexpected command: ${script}`);
    });

    const port = await service.startApplication(connection, PLATFORM, VERSION_DIR, REMOTE_NODE_DIR);
    assert.equal(port, 4567);
});

test('startApplication times out with the log tail and kills the backend process', async () => {
    const service = createDetachedSetupService({ startupTimeoutMs: 30, pollIntervalMs: 2 });
    const pid = 1357;
    const { connection, calls } = createStartConnection(call => {
        if (call.command.startsWith('mkdir ')) {
            return { stdout: '', stderr: '' };
        }
        if (call.args === undefined) {
            return { stdout: `${pid}\n`, stderr: '' };
        }
        const script = call.args[0];
        if (script.startsWith('cat ')) {
            return { stdout: 'fatal error: port already in use\n', stderr: '' };
        }
        if (script.startsWith('kill -0 ')) {
            return { stdout: '', stderr: '' };
        }
        return { stdout: '', stderr: '' };
    });

    await assert.rejects(
        service.startApplication(connection, PLATFORM, VERSION_DIR, REMOTE_NODE_DIR),
        error => {
            assert.match(error.message, /Timed out waiting/);
            assert.match(error.message, /fatal error: port already in use/);
            return true;
        }
    );
    assert.ok(calls.some(call => Array.isArray(call.args) && call.args[0].startsWith(`kill ${pid}`)));
});

test('startApplication reports an exited backend with its final log tail', async () => {
    const service = createDetachedSetupService({ startupTimeoutMs: 2000, pollIntervalMs: 2 });
    const pid = 8642;
    let catCalls = 0;
    const { connection, calls } = createStartConnection(call => {
        if (call.command.startsWith('mkdir ')) {
            return { stdout: '', stderr: '' };
        }
        if (call.args === undefined) {
            return { stdout: `${pid}\n`, stderr: '' };
        }
        const script = call.args[0];
        if (script.startsWith('cat ')) {
            catCalls++;
            return { stdout: catCalls === 1 ? 'starting\n' : 'starting\nbind failed\n', stderr: '' };
        }
        if (script.startsWith('kill -0 ')) {
            return { stdout: '', stderr: 'kill: No such process' };
        }
        return { stdout: '', stderr: '' };
    });

    await assert.rejects(
        service.startApplication(connection, PLATFORM, VERSION_DIR, REMOTE_NODE_DIR),
        error => {
            assert.match(error.message, /exited before it reported a listening port/);
            assert.match(error.message, /bind failed/);
            return true;
        }
    );
    assert.ok(calls.some(call => Array.isArray(call.args) && call.args[0].startsWith(`kill ${pid}`)));
});

test('startApplication reports an abort with the log tail and kills the started pid', async () => {
    const service = createDetachedSetupService({ startupTimeoutMs: 5000, pollIntervalMs: 10 });
    const pid = 9753;
    const controller = new AbortController();
    let catCalls = 0;
    const { connection, calls } = createStartConnection(call => {
        if (call.command.startsWith('mkdir ')) {
            return { stdout: '', stderr: '' };
        }
        if (call.args === undefined) {
            return { stdout: `${pid}\n`, stderr: '' };
        }
        const script = call.args[0];
        if (script.startsWith('cat ')) {
            catCalls++;
            if (catCalls === 1) {
                controller.abort(new Error('start cancelled'));
                return { stdout: 'booting backend\n', stderr: '' };
            }
            return { stdout: 'booting backend\ncrash detail\n', stderr: '' };
        }
        if (script.startsWith('kill -0 ')) {
            return { stdout: '', stderr: '' };
        }
        return { stdout: '', stderr: '' };
    });

    await assert.rejects(
        service.startApplication(connection, PLATFORM, VERSION_DIR, REMOTE_NODE_DIR, controller.signal),
        error => {
            assert.match(error.message, /start cancelled/);
            assert.match(error.message, /crash detail/);
            return true;
        }
    );
    assert.ok(calls.some(call => Array.isArray(call.args) && call.args[0].startsWith(`kill ${pid}`)));
});

test('startApplication builds a detached PowerShell launch on Windows', async () => {
    const windowsPlatform = { os: OS.Type.Windows, arch: 'x64' };
    const root = 'C:\\Users\\tester\\.arkcode-remote\\ide\\0.8.28';
    const nodeDir = 'C:\\Users\\tester\\.arkcode-remote\\node\\node-v22.20.0-win-x64';
    const contexts = [];
    const service = createDetachedSetupService({
        startupTimeoutMs: 2000,
        pollIntervalMs: 2,
        contributions: [{
            enhanceArgs: async context => {
                contexts.push(context);
                return ['--remote-auto-shutdown'];
            }
        }]
    });
    let launchScript;
    let stateScript;
    const { connection } = createStartConnection(call => {
        if (call.command.startsWith('mkdir ')) {
            return { stdout: '', stderr: '' };
        }
        if (call.command === 'PowerShell -Command' && Array.isArray(call.args)) {
            const script = call.args[0];
            if (script.includes('Start-Process')) {
                launchScript = script;
                return { stdout: '4321\n', stderr: '' };
            }
            if (script.includes('Get-Content')) {
                return { stdout: 'listening on http://0.0.0.0:6789\n', stderr: '' };
            }
            if (script.includes('Get-Process')) {
                return { stdout: 'alive\n', stderr: '' };
            }
            if (script.includes('Set-Content')) {
                stateScript = script;
                return { stdout: '', stderr: '' };
            }
        }
        throw new Error(`Unexpected Windows command: ${call.command} ${JSON.stringify(call.args)}`);
    });

    const port = await service.startApplication(connection, windowsPlatform, root, nodeDir);

    assert.equal(port, 6789);
    assert.ok(launchScript);
    assert.ok(launchScript.includes("$env:FRONTEND_CONNECTION_TIMEOUT = '600000'"));
    assert.ok(launchScript.includes('Start-Process'));
    assert.ok(launchScript.includes('-PassThru'));
    assert.ok(launchScript.includes('-RedirectStandardOutput'));
    assert.ok(launchScript.includes('-RedirectStandardError'));
    assert.ok(launchScript.includes('-WindowStyle Hidden'));
    assert.ok(launchScript.includes(`-WorkingDirectory '${root}'`));
    assert.ok(launchScript.includes(`'${nodeDir}\\node.exe'`));
    assert.ok(launchScript.includes('--hostname=0.0.0.0'));
    assert.ok(launchScript.includes('--port=0'));
    assert.ok(launchScript.includes('--remote-auto-shutdown'));
    assert.ok(launchScript.includes(`${root}\\run\\backend.log`));
    assert.ok(stateScript);
    assert.ok(stateScript.includes('backend.json'));
    assert.equal(contexts[0].directory, root);
    assert.equal(contexts[0].platform, windowsPlatform);
});

test('bindSshRecovery rebinds RemoteSetupService to ArkRemoteSetupService when present', () => {
    const rebound = [];
    const makeBuilder = (token, isRebind) => {
        const entry = { token, isRebind, target: undefined, scope: undefined };
        const chain = {
            to(target) {
                entry.target = target;
                return chain;
            },
            toSelf() {
                entry.target = token;
                return chain;
            },
            toService(target) {
                entry.target = target;
                return chain;
            },
            toConstantValue() {
                return chain;
            },
            inSingletonScope() {
                entry.scope = 'singleton';
                return chain;
            }
        };
        if (isRebind) {
            rebound.push(entry);
        }
        return chain;
    };
    const bind = token => makeBuilder(token, false);
    const rebind = token => makeBuilder(token, true);
    const boundTokens = new Set([RemoteStatusServiceImpl, RemoteSetupService]);
    bindSshRecovery(bind, token => boundTokens.has(token), rebind);

    const setupRebind = rebound.find(entry => entry.token === RemoteSetupService);
    assert.ok(setupRebind, 'RemoteSetupService should be rebound');
    assert.equal(setupRebind.isRebind, true);
    assert.equal(setupRebind.target, ArkRemoteSetupService);
    assert.equal(setupRebind.scope, 'singleton');
});
