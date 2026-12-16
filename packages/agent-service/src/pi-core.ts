import { existsSync } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { arkHome, piArkAgentDir } from "./config.js";
import type { ComponentService } from "./components.js";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const releasePath = join(projectRoot, "RELEASE.json");
const localCliPath = join(projectRoot, "bin", "arkcode.mjs");

function packageRoot(packageName: string): string {
  let current = dirname(fileURLToPath(import.meta.resolve(packageName)));
  while (true) {
    if (existsSync(join(current, "package.json"))) return current;
    const parent = dirname(current);
    if (parent === current) throw new Error(`Cannot locate ${packageName} package root`);
    current = parent;
  }
}

async function jsonFile<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, "utf8")) as T;
}

async function currentSourceVersion(): Promise<string> {
  try {
    return (await jsonFile<{ version: string }>(join(projectRoot, "package.json"))).version;
  } catch {
    return "0.0.0";
  }
}

function commandPrefix(cliPath: string, nodePath = process.execPath, sourceHome?: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") {
    const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
    const command = `& ${quote(nodePath)} ${quote(cliPath)}`;
    return sourceHome ? `$env:ARKCODE_SOURCE_HOME = ${quote(sourceHome)}; ${command} source` : command;
  }
  const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
  const command = `${quote(nodePath)} ${quote(cliPath)}`;
  return sourceHome ? `ARKCODE_SOURCE_HOME=${quote(sourceHome)} ${command} source` : command;
}

export type ReleaseUpdateStage = "idle" | "checking" | "downloading" | "verifying" | "installing" | "ready" | "restarting";

export interface ReleaseUpdateProgress {
  stage: ReleaseUpdateStage;
  message: string;
  targetVersion?: string;
  receivedBytes: number;
  totalBytes: number;
  log: string[];
  error?: string;
  updatedAt: number;
}

export function idleUpdateProgress(): ReleaseUpdateProgress {
  return { stage: "idle", message: "", receivedBytes: 0, totalBytes: 0, log: [], updatedAt: 0 };
}

export class PiCoreService {
  private readonly progress: ReleaseUpdateProgress = idleUpdateProgress();

  constructor(private readonly components: ComponentService) {}

  async info(_checkLatest = false) {
    const corePath = packageRoot("@earendil-works/pi-coding-agent");
    const packageCoreVersion = (await jsonFile<{ version: string }>(join(corePath, "package.json"))).version;

    if (this.components.installed && this.components.prefix) {
      const prefix = this.components.prefix;
      const manifest = await this.components.serviceManifest();
      const version = manifest?.version ?? this.components.registry?.components["agent-service"].version ?? await currentSourceVersion();
      const previousVersion = await this.components.previousServiceVersion();
      const cli = commandPrefix(join(prefix, "bin", "arkcode.mjs"));
      return {
        version,
        coreVersion: manifest?.piCoreVersion ?? packageCoreVersion,
        corePath,
        agentDir: piArkAgentDir,
        dataDir: arkHome,
        installPath: prefix,
        installedRelease: true,
        channel: version.includes("-") ? "development" : "stable",
        latestVersion: undefined,
        latestUrl: undefined,
        updateAvailable: false,
        updating: false,
        updateProgress: this.progress,
        previousVersion,
        rollbackAvailable: Boolean(previousVersion),
        commands: {
          start: `${cli} start`,
          stop: `${cli} stop`,
          restart: `${cli} restart`,
          status: `${cli} status`,
          logs: `${cli} logs`,
        },
      };
    }

    const manifest = existsSync(releasePath) ? await jsonFile<{ version: string; piCoreVersion?: string }>(releasePath) : undefined;
    const version = manifest?.version || await currentSourceVersion();
    const installPath = await realpath(projectRoot).catch(() => projectRoot);
    const commands = existsSync(localCliPath)
      ? (() => {
        const sourceHome = process.env.ARKCODE_SOURCE_MODE === "1" ? arkHome : undefined;
        const cli = commandPrefix(localCliPath, process.env.ARKCODE_NODE_PATH || process.execPath, sourceHome);
        return {
          start: `${cli} start`,
          stop: `${cli} stop`,
          restart: `${cli} restart`,
          status: `${cli} status`,
          logs: `${cli} logs`,
        };
      })()
      : {};
    return {
      version,
      coreVersion: manifest?.piCoreVersion ?? packageCoreVersion,
      corePath,
      agentDir: piArkAgentDir,
      dataDir: arkHome,
      installPath,
      installedRelease: false,
      channel: version.includes("-") ? "development" : "stable",
      latestVersion: undefined,
      latestUrl: undefined,
      updateAvailable: false,
      updating: false,
      updateProgress: this.progress,
      previousVersion: undefined,
      rollbackAvailable: false,
      commands,
    };
  }
}
