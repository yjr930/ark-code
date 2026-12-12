/**
 * Verifies a release archive of the merged agent release.
 *
 * The web archive is checked for its page, its assets and its release manifest. The service archive
 * is extracted, unpacked into a temporary home, started with the real `dist/index.js` and checked
 * through `https://127.0.0.1:<port>/api/health`. The service process is stopped and the temporary
 * directory is removed afterwards.
 *
 * CLI (run from the app repository):
 *   node scripts/check-release.mjs --archive <file> [--component service|web]
 */
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";

const exec = promisify(execFile);
const stableVersionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const serviceArchivePattern = /^arckode-service-(.+)-(linux|darwin|win32)-(x64|arm64)\.(tar\.gz|zip)$/;
const webArchivePattern = /^arckode-web-(.+)\.(tar\.gz|zip)$/;
const smokeUsername = "release-smoke";
const smokePassword = "temporary-release-smoke-password";

const help = `Ark Code release archive check

Usage:
  node scripts/check-release.mjs --archive <file> [--component service|web]

Options:
  --archive <file>       Release archive to verify
  --component <name>     service or web; inferred from the file name when omitted
  --help                 Show this help
`;

function parseArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const name = argv[index];
    if (name === "--help" || name === "-h") return { help: true };
    if (!["--archive", "--component"].includes(name)) throw new Error(`Unknown argument: ${name}`);
    if (options[name.slice(2)]) throw new Error(`Duplicate argument: ${name}`);
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`${name} requires a value`);
    options[name.slice(2)] = value;
    index += 1;
  }
  if (!options.archive) throw new Error("Usage: node scripts/check-release.mjs --archive <file> [--component service|web]");
  options.archive = resolve(options.archive);
  if (!existsSync(options.archive)) throw new Error(`The archive does not exist: ${options.archive}`);
  options.component ||= basename(options.archive).startsWith("arckode-web-") ? "web" : "service";
  if (!["service", "web"].includes(options.component)) throw new Error("--component must be service or web");
  return options;
}

function tarExecutable() {
  if (process.platform === "win32") {
    const candidate = join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
    if (existsSync(candidate)) return candidate;
  }
  return "tar";
}

async function run(command, args, options = {}) {
  try {
    return await exec(command, args, { timeout: 10 * 60 * 1000, maxBuffer: 16 * 1024 * 1024, ...options });
  } catch (error) {
    const detail = `${error.stderr || ""}${error.stdout || ""}`.trim();
    throw new Error(`${command} ${args.join(" ")} failed: ${error.message}${detail ? `: ${detail.slice(-4000)}` : ""}`, { cause: error });
  }
}

async function extractArchive(archive, destination) {
  await mkdir(destination, { recursive: true });
  if (/\.zip$/i.test(archive)) {
    if (process.platform === "win32") {
      await run(tarExecutable(), ["-xf", archive, "-C", destination]);
      return;
    }
    try {
      await run("unzip", ["-q", archive, "-d", destination]);
    } catch (error) {
      await run(tarExecutable(), ["-xf", archive, "-C", destination]).catch(() => {
        throw error;
      });
    }
    return;
  }
  await run(tarExecutable(), ["-xzf", archive, "-C", destination]);
}

async function readJson(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

async function assertFile(path, label) {
  let info;
  try {
    info = await stat(path);
  } catch {
    throw new Error(`The release archive is missing ${label}: ${path}`);
  }
  if (!info.isFile()) throw new Error(`The release archive entry ${label} is not a file: ${path}`);
}

async function assertDirectory(path, label) {
  let info;
  try {
    info = await stat(path);
  } catch {
    throw new Error(`The release archive is missing ${label}: ${path}`);
  }
  if (!info.isDirectory()) throw new Error(`The release archive entry ${label} is not a directory: ${path}`);
}

function assertCommonManifest(manifest, component) {
  assert.equal(manifest.schemaVersion, 1, "RELEASE.json schemaVersion must be 1");
  assert.equal(manifest.component, component, `RELEASE.json component must be ${component}`);
  assert.match(manifest.version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/, "RELEASE.json version must be a SemVer version");
  assert.equal(typeof manifest.builtAt, "string", "RELEASE.json builtAt must be a string");
  assert.ok(!Number.isNaN(Date.parse(manifest.builtAt)), "RELEASE.json builtAt must be an ISO 8601 timestamp");
}

async function checkWeb(archive) {
  const match = webArchivePattern.exec(basename(archive));
  assert.ok(match, `The web archive name does not follow arckode-web-<version>.tar.gz: ${basename(archive)}`);
  const extracted = await mkdtemp(join(probeRoot(), "arkcode-web-check-"));
  try {
    await extractArchive(archive, extracted);
    await assertFile(join(extracted, "index.html"), "index.html");
    await assertDirectory(join(extracted, "assets"), "assets");
    const assets = await readdir(join(extracted, "assets"));
    assert.ok(assets.length > 0, "The web archive assets directory is empty");
    const manifest = await readJson(join(extracted, "RELEASE.json"));
    assertCommonManifest(manifest, "agent-web");
    assert.equal(manifest.version, match[1], "The web archive name and RELEASE.json version must match");
    assert.equal(manifest.platform, "any", "agent-web RELEASE.json platform must be any");
    assert.equal(manifest.architecture, "any", "agent-web RELEASE.json architecture must be any");
    assert.ok(Array.isArray(manifest.requires?.serviceApi) && manifest.requires.serviceApi.includes(1), "agent-web RELEASE.json requires.serviceApi must include 1");
    const html = await readFile(join(extracted, "index.html"), "utf8");
    assert.ok(html.includes("assets/"), "index.html must reference the assets directory");
    console.log(`Release archive check passed: agent-web ${manifest.version}`);
  } finally {
    await removeDirectory(extracted);
  }
}

function probeRoot() {
  return process.env.RUNNER_TEMP || tmpdir();
}

function freePort() {
  return new Promise((resolvePromise, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close((error) => (error ? reject(error) : resolvePromise(port)));
    });
  });
}

function httpsHealth(port) {
  return new Promise((resolvePromise, reject) => {
    const request = httpsRequest({ host: "127.0.0.1", port, path: "/api/health", method: "GET", rejectUnauthorized: false, timeout: 10000 }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => {
        body += chunk;
      });
      response.on("end", () => resolvePromise({ status: response.statusCode, body }));
      response.on("error", reject);
    });
    request.on("timeout", () => request.destroy(new Error("The health request timed out")));
    request.on("error", reject);
    request.end();
  });
}

function delay(milliseconds) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds));
}

function captureOutput(child) {
  const chunks = [];
  let size = 0;
  const collect = (chunk) => {
    const text = chunk.toString();
    if (size >= 200000) return;
    chunks.push(text.slice(0, 200000 - size));
    size += text.length;
  };
  child.stdout?.on("data", collect);
  child.stderr?.on("data", collect);
  return () => chunks.join("").slice(-12000);
}

function waitForExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolvePromise) => {
    const finish = (exited) => {
      clearTimeout(timer);
      child.off("exit", onExit);
      resolvePromise(exited);
    };
    const onExit = () => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    child.once("exit", onExit);
  });
}

async function stopService(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32") {
    await exec("taskkill", ["/PID", String(child.pid), "/T", "/F"], { timeout: 60000, windowsHide: true }).catch(() => undefined);
  } else {
    child.kill("SIGTERM");
  }
  if (await waitForExit(child, 20000)) return;
  if (process.platform === "win32") {
    await exec("taskkill", ["/PID", String(child.pid), "/T", "/F"], { timeout: 60000, windowsHide: true }).catch(() => undefined);
  } else {
    child.kill("SIGKILL");
  }
  if (!(await waitForExit(child, 10000))) throw new Error(`The smoke service process ${child.pid} did not stop`);
}

async function removeDirectory(directory) {
  try {
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  } catch (error) {
    console.warn(`Cannot remove the temporary directory ${directory}: ${error.message}`);
  }
}

async function checkService(archive) {
  const match = serviceArchivePattern.exec(basename(archive));
  assert.ok(match, `The service archive name does not follow arckode-service-<version>-<platform>-<arch>: ${basename(archive)}`);
  const version = match[1];
  const archivePlatform = match[2];
  const archiveArchitecture = match[3];
  const expectedExtension = archivePlatform === "win32" ? "zip" : "tar.gz";
  assert.equal(match[4], expectedExtension, `The ${archivePlatform} service archive must use the ${expectedExtension} format`);
  assert.equal(archivePlatform, process.platform, "The service archive platform must match the smoke host");
  assert.equal(archiveArchitecture, process.arch, "The service archive architecture must match the smoke host");

  const temporary = await mkdtemp(join(probeRoot(), "arkcode-service-check-"));
  const extracted = join(temporary, "payload");
  const home = join(temporary, "home");
  const workspace = join(temporary, "workspace");
  const port = await freePort();
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(?:ARKCODE_|PI_|ELECTRON_)/.test(key)) delete env[key];
  }
  Object.assign(env, {
    ARKCODE_HOME: home,
    ARKCODE_AGENT_DIR: join(home, "pi-agent"),
    HOME: home,
    USERPROFILE: home,
    NODE_ENV: "production",
  });
  let child;
  let output = () => "";
  try {
    await extractArchive(archive, extracted);
    const manifest = await readJson(join(extracted, "RELEASE.json"));
    assertCommonManifest(manifest, "agent-service");
    assert.equal(manifest.version, version, "The service archive name and RELEASE.json version must match");
    assert.equal(manifest.platform, archivePlatform, "RELEASE.json platform must match the archive name");
    assert.equal(manifest.architecture, archiveArchitecture, "RELEASE.json architecture must match the archive name");
    assert.equal(manifest.provides?.serviceApi, 1, "agent-service RELEASE.json provides.serviceApi must be 1");
    assert.ok(typeof manifest.piCoreVersion === "string" && manifest.piCoreVersion.length > 0, "agent-service RELEASE.json needs piCoreVersion");
    assert.match(manifest.sourceCommit || "", /^[a-f0-9]{40,64}$/, "agent-service RELEASE.json needs a full sourceCommit");
    assert.equal(typeof manifest.sourceDirty, "boolean", "agent-service RELEASE.json needs sourceDirty");
    if (stableVersionPattern.test(version)) assert.equal(manifest.sourceDirty, false, "A stable release must be built from committed source");

    for (const [path, label] of [
      ["dist/index.js", "dist/index.js"],
      ["dist/agents-web/index.html", "dist/agents-web/index.html"],
      ["package.json", "package.json"],
      ["scripts/setup.mjs", "scripts/setup.mjs"],
    ]) await assertFile(join(extracted, path), label);
    for (const [path, label] of [
      ["node_modules/node-pty", "node_modules/node-pty"],
      ["node_modules/@earendil-works/pi-coding-agent/package.json", "node_modules/@earendil-works/pi-coding-agent/package.json"],
      ["node_modules/fastify/package.json", "node_modules/fastify/package.json"],
    ]) {
      if (label.endsWith(".json")) await assertFile(join(extracted, path), label);
      else await assertDirectory(join(extracted, path), label);
    }

    await mkdir(home, { recursive: true });
    await mkdir(workspace, { recursive: true });
    await exec(process.execPath, [join(extracted, "scripts/setup.mjs"), "--username", smokeUsername, "--password", smokePassword, "--workspace", workspace, "--port", String(port)], {
      cwd: extracted,
      env,
      timeout: 5 * 60 * 1000,
      maxBuffer: 16 * 1024 * 1024,
    });

    child = spawn(process.execPath, [join(extracted, "dist/index.js")], {
      cwd: extracted,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    output = captureOutput(child);
    let exited = false;
    child.once("exit", () => {
      exited = true;
    });

    const deadline = Date.now() + 90000;
    let last;
    let health;
    while (Date.now() < deadline) {
      if (exited) throw new Error(`The smoke service exited before the health check passed:\n${output()}`);
      try {
        const response = await httpsHealth(port);
        last = response;
        if (response.status === 200) {
          const body = JSON.parse(response.body);
          if (body.status === "ok") {
            health = body;
            break;
          }
        }
      } catch (error) {
        last = error;
      }
      await delay(500);
    }
    if (!health) throw new Error(`The smoke service did not report a healthy /api/health response: ${last?.message || JSON.stringify(last)}\n${output()}`);
    assert.equal(health.version, manifest.version, "The running service must report the archive version");
    console.log(`Service health: status=${health.status} version=${health.version} serviceApi=${health.serviceApi}`);
    console.log(`Release archive check passed: agent-service ${manifest.version} on ${archivePlatform}/${archiveArchitecture}`);
  } catch (error) {
    if (output()) console.error(`--- service output ---\n${output()}`);
    throw error;
  } finally {
    if (child) {
      try {
        await stopService(child);
      } catch (error) {
        console.warn(error.message);
      }
    }
    await removeDirectory(temporary);
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(help);
    return;
  }
  if (options.component === "web") await checkWeb(options.archive);
  else await checkService(options.archive);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(`Release check: ${error.message}`);
    process.exitCode = 1;
  });
}
