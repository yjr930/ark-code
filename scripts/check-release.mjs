/**
 * Verifies a release archive of the merged agent release.
 *
 * Both archives are rejected when they carry a symbolic link, because release archives must carry
 * real files: the install path dereferences the link on a machine where the build host path does not
 * exist.
 *
 * The web archive is checked for its page, its assets and its release manifest.
 *
 * The service archive is checked as a product installer archive. The smoke extracts it, asserts the
 * service payload, the bootstrap CLI (bin/arkcode.mjs, bin/platform.mjs and bin/arkcode-ide.mjs) and
 * the installers (install.mjs, install.sh, install.ps1 and install.cmd), and then installs the
 * extracted archive into a temporary prefix with the archive installer: install.ps1 on Windows and
 * install.sh on Unix. The installed `arkcode` wrapper runs `setup`, `start` and `status`, the smoke
 * checks the health response and `arkcode-ide version`, and the cleanup runs `arkcode stop`. The
 * cleanup then moves the temporary prefix, home and workspace to the workspace recycle directory.
 *
 * CLI (run from the app repository):
 *   node scripts/check-release.mjs --archive <file> [--component service|web]
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, readlink, stat } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { createServer } from "node:net";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { checkDirectory, recycleWork } from "./feed-retention.mjs";

const workspaceDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

const exec = promisify(execFile);
const stableVersionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const serviceArchivePattern = /^arkcode-service-(.+)-(linux|darwin|win32)-(x64|arm64)\.(tar\.gz|zip)$/;
const webArchivePattern = /^arkcode-web-(.+)\.(tar\.gz|zip)$/;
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
  options.component ||= basename(options.archive).startsWith("arkcode-web-") ? "web" : "service";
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
    return await exec(command, args, { timeout: 10 * 60 * 1000, maxBuffer: 16 * 1024 * 1024, windowsHide: true, ...options });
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

const symbolicLinkRule = "Release archives must carry real files, because the install path dereferences symbolic links on a machine where the build host path does not exist.";

async function assertNoSymbolicLinks(root, component) {
  const pending = [""];
  const links = [];
  while (pending.length > 0) {
    const prefix = pending.pop();
    const directory = prefix ? join(root, prefix) : root;
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
      const absolutePath = join(root, relativePath);
      const info = await lstat(absolutePath);
      if (info.isSymbolicLink()) {
        const target = await readlink(absolutePath).catch(() => "<unreadable>");
        links.push(`${relativePath} -> ${target}`);
        continue;
      }
      if (info.isDirectory()) pending.push(relativePath);
    }
  }
  if (links.length > 0) {
    throw new Error(`The ${component} release archive contains symbolic links. ${symbolicLinkRule}\n${links.map((link) => `  ${link}`).join("\n")}`);
  }
  console.log(`Symbolic link check passed: the ${component} payload carries real files`);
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

async function assertInstalledFile(path, label) {
  let info;
  try {
    info = await stat(path);
  } catch {
    throw new Error(`The installer did not create ${label}: ${path}`);
  }
  if (!info.isFile()) throw new Error(`The installed entry ${label} is not a file: ${path}`);
}

/**
 * node-pty starts every POSIX terminal through prebuilds/<platform>-<arch>/spawn-helper.
 * An archive that ships the helper without the execute bit fails with "posix_spawnp failed.",
 * so the smoke rejects the payload instead of letting the Terminal app break on the user machine.
 */
async function assertExecutable(path, label) {
  let info;
  try {
    info = await stat(path);
  } catch {
    throw new Error(`The release archive is missing ${label}: ${path}`);
  }
  if (!info.isFile()) throw new Error(`The release archive entry ${label} is not a file: ${path}`);
  if ((info.mode & 0o111) === 0o111) return;
  throw new Error(`The release archive entry ${label} has no execute bit: ${path}. Run node scripts/fix-node-pty-permissions.mjs before building the archive.`);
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
  assert.ok(match, `The web archive name does not follow arkcode-web-<version>.tar.gz: ${basename(archive)}`);
  const extracted = await probeDirectory("web");
  try {
    await extractArchive(archive, extracted);
    await assertNoSymbolicLinks(extracted, "agent-web");
    await assertFile(join(extracted, "index.html"), "index.html");
    await assertFile(join(extracted, "arkcode.svg"), "arkcode.svg");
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
    recycleProbe(extracted);
  }
}

async function probeDirectory(component) {
  if (process.env.RUNNER_TEMP) return mkdtemp(join(process.env.RUNNER_TEMP, `arkcode-${component}-check-`));
  const now = new Date().toISOString();
  const day = join(workspaceDirectory, ".onetime", now.slice(0, 10));
  checkDirectory(workspaceDirectory, day);
  await mkdir(day, { recursive: true });
  return mkdtemp(join(day, `${now.slice(11, 19).replaceAll(":", "")}-${component}-check-`));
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

async function isHealthy(port) {
  try {
    const response = await httpsHealth(port);
    if (response.status !== 200) return false;
    return JSON.parse(response.body)?.status === "ok";
  } catch {
    return false;
  }
}

async function waitForHealth(port, timeoutMilliseconds) {
  const deadline = Date.now() + timeoutMilliseconds;
  let last;
  while (Date.now() < deadline) {
    try {
      const response = await httpsHealth(port);
      last = response;
      if (response.status === 200) {
        const body = JSON.parse(response.body);
        if (body.status === "ok") return body;
      }
    } catch (error) {
      last = error;
    }
    await delay(500);
  }
  throw new Error(`The installed service did not report a healthy /api/health response: ${last?.message || JSON.stringify(last)}`);
}

async function waitUntilStopped(port, timeoutMilliseconds) {
  const deadline = Date.now() + timeoutMilliseconds;
  while (Date.now() < deadline) {
    if (!(await isHealthy(port))) return true;
    await delay(500);
  }
  return !(await isHealthy(port));
}

function delay(milliseconds) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds));
}

function recycleProbe(directory) {
  try {
    recycleWork(workspaceDirectory, directory);
  } catch (error) {
    console.warn(`Cannot recycle the temporary directory ${directory}: ${error.message}`);
  }
}

async function readTextIfPresent(path, limit = 12000) {
  try {
    return (await readFile(path, "utf8")).slice(-limit);
  } catch {
    return "";
  }
}

async function readJsonIfPresent(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return null;
  }
}

/** Installed command path: <name>.cmd on Windows and <name> on other platforms. */
function commandPath(directory, name) {
  return join(directory, process.platform === "win32" ? `${name}.cmd` : name);
}

/**
 * Quotes one argument for the cmd.exe command line.
 * The smoke passes paths and plain words only, so a quote, percent sign or line break is an error
 * instead of a silently rewritten argument.
 */
function quoteForCmd(value) {
  const argument = String(value);
  if (/["%\r\n]/.test(argument)) throw new Error(`The smoke cannot pass ${JSON.stringify(argument)} to cmd.exe`);
  return `"${argument}"`;
}

/**
 * Runs an installed command the way a user does.
 * Windows runs the .cmd wrapper through cmd.exe with the /d /s /c quoting rule, and Unix executes
 * the wrapper file directly.
 */
function runWrapper(wrapper, args, options = {}) {
  if (process.platform !== "win32") return run(wrapper, args, options);
  const comspec = process.env.ComSpec || join(process.env.SystemRoot || "C:\\Windows", "System32", "cmd.exe");
  const line = [wrapper, ...args].map(quoteForCmd).join(" ");
  return run(comspec, ["/d", "/s", "/c", `"${line}"`], { windowsVerbatimArguments: true, ...options });
}

/**
 * Makes an installed POSIX launcher executable before the smoke calls it.
 * A checkout can carry bin/*.mjs without the execute bit, and the --bin-dir entry on Unix is a link
 * to that file. The smoke reports every mode it has to set.
 */
async function ensureLauncherMode(path) {
  if (process.platform === "win32") return;
  try {
    const info = await stat(path);
    if ((info.mode & 0o111) === 0o111) return;
  } catch {
    return;
  }
  await chmod(path, 0o755);
  console.warn(`Set the execute bit on ${path} before invoking it.`);
}

/** Runs the archive installer: install.ps1 on Windows and install.sh on Unix. */
function installArchive(extracted, { prefix, binDirectory, env }) {
  const timeout = 10 * 60 * 1000;
  if (process.platform === "win32") {
    return run("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(extracted, "install.ps1"), "--prefix", prefix, "--bin-dir", binDirectory], { cwd: extracted, env, timeout });
  }
  return run("sh", [join(extracted, "install.sh"), "--prefix", prefix, "--bin-dir", binDirectory], { cwd: extracted, env, timeout });
}

/** Runs `arkcode status` and parses the JSON document it prints. */
async function readServiceStatus(wrapper, options) {
  const result = await runWrapper(wrapper, ["status"], options);
  try {
    return JSON.parse(result.stdout);
  } catch (error) {
    throw new Error(`arkcode status did not print JSON: ${error.message}\n${result.stdout}${result.stderr}`, { cause: error });
  }
}

/**
 * Stops the installed service after the smoke.
 * `arkcode stop` owns the recorded process tree, so the smoke calls it first and only removes the
 * recorded pid tree when the health endpoint still answers. A service that outlives both steps is
 * an error.
 */
async function stopSmokeService({ wrapper, env, home, statePath, port }) {
  const state = await readJsonIfPresent(statePath);
  const healthy = await isHealthy(port);
  if (!state && !healthy) return;
  if (!existsSync(wrapper)) {
    if (healthy) throw new Error(`The smoke service is still running at https://127.0.0.1:${port} and the launcher ${wrapper} is missing.`);
    return;
  }
  const recordedPid = Number(state?.pid);
  if (state) {
    try {
      await runWrapper(wrapper, ["stop"], { cwd: home, env, timeout: 2 * 60 * 1000 });
    } catch (error) {
      console.warn(`arkcode stop did not finish cleanly: ${error.message}`);
    }
  }
  if (await waitUntilStopped(port, 30000)) return;
  if (Number.isInteger(recordedPid) && recordedPid > 1) {
    if (process.platform === "win32") {
      await exec("taskkill", ["/PID", String(recordedPid), "/T", "/F"], { timeout: 60000, windowsHide: true }).catch(() => undefined);
    } else {
      for (const target of [-recordedPid, recordedPid]) {
        try {
          process.kill(target, "SIGKILL");
        } catch {
          // The process or its group is already gone.
        }
      }
    }
    if (await waitUntilStopped(port, 15000)) return;
  }
  throw new Error(`The smoke service is still answering at https://127.0.0.1:${port} after arkcode stop.`);
}

async function checkService(archive) {
  const match = serviceArchivePattern.exec(basename(archive));
  assert.ok(match, `The service archive name does not follow arkcode-service-<version>-<platform>-<arch>: ${basename(archive)}`);
  const version = match[1];
  const archivePlatform = match[2];
  const archiveArchitecture = match[3];
  const expectedExtension = archivePlatform === "win32" ? "zip" : "tar.gz";
  assert.equal(match[4], expectedExtension, `The ${archivePlatform} service archive must use the ${expectedExtension} format`);
  assert.equal(archivePlatform, process.platform, "The service archive platform must match the smoke host");
  assert.equal(archiveArchitecture, process.arch, "The service archive architecture must match the smoke host");

  const temporary = await probeDirectory("service");
  const extracted = join(temporary, "payload");
  const prefix = join(temporary, "prefix");
  const binDirectory = join(temporary, "bin");
  const home = join(temporary, "home");
  const workspace = join(temporary, "workspace");
  const statePath = join(home, "run", "arkcode.json");
  const servicePort = await freePort();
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
  const arkcode = commandPath(binDirectory, "arkcode");
  let primaryError = null;
  let cleanupError = null;
  try {
    await extractArchive(archive, extracted);
    await assertNoSymbolicLinks(extracted, "agent-service");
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
      ["dist/agents-web/RELEASE.json", "dist/agents-web/RELEASE.json"],
      ["package.json", "package.json"],
      ["scripts/setup.mjs", "scripts/setup.mjs"],
      ["bin/arkcode.mjs", "bin/arkcode.mjs"],
      ["bin/platform.mjs", "bin/platform.mjs"],
      ["bin/arkcode-ide.mjs", "bin/arkcode-ide.mjs"],
      ["install.mjs", "install.mjs"],
      ["install.sh", "install.sh"],
      ["install.ps1", "install.ps1"],
      ["install.cmd", "install.cmd"],
    ]) await assertFile(join(extracted, path), label);
    for (const [path, label] of [
      ["node_modules/node-pty", "node_modules/node-pty"],
      ["node_modules/@earendil-works/pi-coding-agent/package.json", "node_modules/@earendil-works/pi-coding-agent/package.json"],
      ["node_modules/fastify/package.json", "node_modules/fastify/package.json"],
    ]) {
      if (label.endsWith(".json")) await assertFile(join(extracted, path), label);
      else await assertDirectory(join(extracted, path), label);
    }
    // node-pty uses spawn-helper only on macOS; Linux uses forkpty instead.
    if (archivePlatform === "darwin") {
      await assertExecutable(join(extracted, "node_modules", "node-pty", "prebuilds", `${archivePlatform}-${archiveArchitecture}`, "spawn-helper"), "node-pty spawn-helper");
    }

    await mkdir(home, { recursive: true });
    await mkdir(workspace, { recursive: true });
    const install = await installArchive(extracted, { prefix, binDirectory, env });
    if (install.stdout.trim()) console.log(install.stdout.trim());

    for (const [path, label] of [
      [join(prefix, "bin", "arkcode.mjs"), "prefix/bin/arkcode.mjs"],
      [join(prefix, "bin", "platform.mjs"), "prefix/bin/platform.mjs"],
      [join(prefix, "bin", "arkcode-ide.mjs"), "prefix/bin/arkcode-ide.mjs"],
      [commandPath(join(prefix, "bin"), "arkcode"), "prefix/bin/arkcode"],
      [commandPath(join(prefix, "bin"), "arkcode-ide"), "prefix/bin/arkcode-ide"],
      [join(prefix, "components.json"), "prefix/components.json"],
      [join(home, "install.json"), "home/install.json"],
      [arkcode, "bin/arkcode"],
      [commandPath(binDirectory, "arkcode-ide"), "bin/arkcode-ide"],
    ]) await assertInstalledFile(path, label);

    await ensureLauncherMode(arkcode);
    await ensureLauncherMode(commandPath(binDirectory, "arkcode-ide"));
    const wrapperOptions = { cwd: temporary, env, timeout: 4 * 60 * 1000 };
    await runWrapper(arkcode, ["setup", "--username", smokeUsername, "--password", smokePassword, "--workspace", workspace, "--port", String(servicePort)], wrapperOptions);
    await runWrapper(arkcode, ["start"], wrapperOptions);

    const status = await readServiceStatus(arkcode, wrapperOptions);
    assert.equal(status.healthy, true, "arkcode status must report a healthy service");
    assert.equal(status.running, true, "arkcode status must report a running service");
    assert.ok(Number.isInteger(status.pid) && status.pid > 0, `arkcode status must report the service pid: ${JSON.stringify(status.pid)}`);
    assert.equal(status.configured?.port, servicePort, `arkcode status must report the configured port ${servicePort}: ${JSON.stringify(status.configured)}`);
    assert.equal(status.configured?.exists, true, "arkcode status must report the existing configuration");
    assert.ok(String(status.url ?? "").includes(`:${servicePort}`), `arkcode status must report the service URL with port ${servicePort}: ${status.url}`);

    const health = await waitForHealth(servicePort, 15000);
    assert.equal(health.version, manifest.version, "The running service must report the archive version");
    console.log(`Service status: healthy pid=${status.pid} url=${status.url}`);
    console.log(`Service health: status=${health.status} version=${health.version} serviceApi=${health.serviceApi}`);

    const ide = await runWrapper(commandPath(binDirectory, "arkcode-ide"), ["version"], wrapperOptions);
    assert.match(ide.stdout, /reserved/i, `arkcode-ide version must report the reserved IDE channel: ${ide.stdout}${ide.stderr}`);
    console.log(`IDE channel: ${ide.stdout.trim()}`);
    console.log(`Release archive check passed: agent-service ${manifest.version} on ${archivePlatform}/${archiveArchitecture}`);
  } catch (error) {
    primaryError = error;
    const log = await readTextIfPresent(join(home, "logs", "arkcode.log"));
    if (log) console.error(`--- service log ---\n${log}`);
  } finally {
    cleanupError = await stopSmokeService({ wrapper: arkcode, env, home, statePath, port: servicePort }).then(
      () => null,
      (error) => error,
    );
    recycleProbe(temporary);
  }
  if (primaryError) throw primaryError;
  if (cleanupError) throw cleanupError;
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
