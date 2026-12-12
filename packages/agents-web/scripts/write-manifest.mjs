import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

// Keep in sync with the supported serviceApi array in vite.config.ts.
const supportedServiceApi = [1];

const packageJsonUrl = new URL("../package.json", import.meta.url);
const manifestPath = fileURLToPath(new URL("../../../lib/agents-web/RELEASE.json", import.meta.url));
const { version } = JSON.parse(readFileSync(packageJsonUrl, "utf8"));

const manifest = {
  schemaVersion: 1,
  component: "agent-web",
  version,
  builtAt: new Date().toISOString(),
  platform: "any",
  architecture: "any",
  provides: {},
  requires: {
    serviceApi: supportedServiceApi,
    agentService: `>=${version}`,
  },
};

mkdirSync(dirname(manifestPath), { recursive: true });
writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`Wrote ${manifestPath} (agent-web ${version})`);
