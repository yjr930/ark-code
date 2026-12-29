// Run from app/: node --test scripts/service-api-version.test.mjs
// The agent service compiles to dist/ and the agents workspace to lib/.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { SERVICE_API } from '../packages/agent-service/dist/components.js';

const require = createRequire(import.meta.url);
const { SUPPORTED_SERVICE_API } = require('../packages/agents/lib/backend/agent-service/connection.js');
const root = new URL('../', import.meta.url);
const read = (path) => readFileSync(new URL(path, root), 'utf8');

test('the service reports serviceApi 2, the IDE supports 1 and 2, and Web supports 2', () => {
    assert.equal(SERVICE_API, 2);
    assert.deepEqual([...SUPPORTED_SERVICE_API], [1, 2]);

    for (const path of ['packages/agents-web/vite.config.ts', 'packages/agents-web/scripts/write-manifest.mjs']) {
        const source = read(path);
        assert.match(source, /const supportedServiceApi = \[2\];/, path);
        assert.doesNotMatch(source, /const supportedServiceApi = \[[^\]]*\b1\b/, path);
    }
    const webManifest = JSON.parse(read('lib/agents-web/RELEASE.json'));
    assert.deepEqual(webManifest.requires.serviceApi, [2]);
});

test('service manifests provide serviceApi 2 and IDE manifests require 1 and 2', () => {
    const componentRelease = read('scripts/component-release.mjs');
    assert.match(componentRelease, /function buildServiceManifest\(appRoot, version, triple, serviceApi = 2\)/);
    assert.match(componentRelease, /function buildIdeManifest\([\s\S]*?serviceApi: \[1, 2\],\s+agentService: agentServiceRange\(version\)/);
    assert.match(componentRelease, /if \(value === undefined\) \{\s+return \[1, 2\];/);
    assert.match(componentRelease, /manifest\.provides = \{ serviceApi: Number\(values\['service-api'\] \?\? 2\) \};/);

    const devLauncher = read('scripts/arkcode-dev/arkcode.mjs');
    assert.match(devLauncher, /serviceApi: \[1, 2\],\s+agentService: agentServiceRange\(label\)/);

    const buildRelease = read('scripts/build-release.mjs');
    assert.match(buildRelease, /const serviceApi = 2;/);

    const checkRelease = read('scripts/check-release.mjs');
    assert.match(checkRelease, /assert\.equal\(manifest\.provides\?\.serviceApi, 2,/);

    const lightRemote = read('packages/app-bar/src/electron-main/light-remote-tunnel.ts');
    assert.match(lightRemote, /\[1, 2\]\.includes\(health\.serviceApi\)/);
});
