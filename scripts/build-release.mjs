/**
 * Builds a release archive for the merged agent release.
 *
 * The script packages the existing build outputs and the installed runtime dependencies. It never
 * runs `npm install`; the service dependency graph is collected with `npm query .prod` and copied
 * from the current installation. After the archive is written, the release smoke check runs by
 * default.
 *
 * The service archive is a product installer archive. It holds the service payload (dist/,
 * node_modules/, package.json, scripts/setup.mjs and skills/), the bootstrap CLI (bin/arkcode.mjs,
 * bin/platform.mjs and bin/arkcode-ide.mjs) and the installers (install.mjs, install.sh, install.ps1
 * and install.cmd). The user installs the extracted archive with the installer and runs the
 * installed `arkcode` command afterwards.
 *
 * CLI (run from the app repository):
 *   node scripts/build-release.mjs --component service|web [--output <dir>] [--no-smoke] [--no-archive]
 *
 * The native service build needs ARKCODE_TARGET_PLATFORM and ARKCODE_TARGET_ARCH to match the host
 * when they are set. The web archive always uses the tar.gz format. With --no-archive the script
 * writes only the staging directory and prints that directory as its final stdout line.
 */
import { execFile } from "node:child_process";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { cp, mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { arch, platform } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readBuildSource, verifyBuildSource } from "./release-source.mjs";
import { packagePaths, publishFiles, withPackageWork } from "./feed-retention.mjs";

const exec = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const serviceDir = join(root, "packages/agent-service");
const webDir = join(root, "packages/agents-web");
const serviceApi = 1;
const repository = "yjr930/ark-code";
const supportedTargets = new Set(["linux/x64", "linux/arm64", "darwin/x64", "darwin/arm64", "win32/x64"]);
const bootstrapFiles = ["arkcode.mjs", "platform.mjs", "arkcode-ide.mjs"];
const installerFiles = ["install.mjs", "install.sh", "install.ps1", "install.cmd"];

const help = `Ark Code agent release build

Usage:
  node scripts/build-release.mjs --component service|web [--output <dir>] [--no-smoke] [--no-archive]

Options:
  --component <name>    Build the service or the web archive
  --output <dir>        Default: ../release/<prerelease|stable>/service/stage/<version>
                        CI default: dist/release
  --no-smoke            Skip the release smoke check
  --no-archive          Skip the archive and print the staging directory
  --help                Show this help

Run npm run build:agent-service and npm run build:agents-web before building an archive.
`;

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function parseArgs(argv) {
  const options = { smoke: true, archive: true };
  // The defaults above must not count as explicit arguments, so a flag is rejected only when the
  // same name appears twice on the command line.
  const given = new Set();
  for (let index = 0; index < argv.length; index += 1) {
    const name = argv[index];
    if (name === "--help" || name === "-h") return { help: true };
    if (name === "--no-smoke") {
      if (given.has("smoke")) throw new Error("Duplicate argument: --no-smoke");
      given.add("smoke");
      options.smoke = false;
      continue;
    }
    if (name === "--no-archive") {
      if (given.has("archive")) throw new Error("Duplicate argument: --no-archive");
      given.add("archive");
      options.archive = false;
      continue;
    }
    if (!["--component", "--output"].includes(name)) throw new Error(`Unknown argument: ${name}`);
    const key = name.slice(2);
    if (given.has(key)) throw new Error(`Duplicate argument: ${name}`);
    given.add(key);
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`${name} requires a value`);
    options[key] = value;
    index += 1;
  }
  if (!["service", "web"].includes(options.component)) throw new Error("--component must be service or web");
  if (!options.archive && options.smoke) throw new Error("--no-archive requires --no-smoke");
  return options;
}

export function buildOutput(appRoot, paths, output, env = process.env) {
  if (output) return resolve(appRoot, output);
  if (env.CI === "true" || env.GITHUB_ACTIONS === "true") return join(appRoot, "dist/release");
  return paths.stage;
}

function targetTriple() {
  const targetPlatform = process.env.ARKCODE_TARGET_PLATFORM || platform();
  const targetArchitecture = process.env.ARKCODE_TARGET_ARCH || arch();
  if (!supportedTargets.has(`${targetPlatform}/${targetArchitecture}`)) throw new Error(`Unsupported release target: ${targetPlatform}/${targetArchitecture}`);
  if (targetPlatform !== platform() || targetArchitecture !== arch()) {
    throw new Error(`Release target ${targetPlatform}/${targetArchitecture} must match the native build host ${platform()}/${arch()}`);
  }
  return { platform: targetPlatform, architecture: targetArchitecture };
}

function assertWebBuild() {
  for (const path of [join(root, "lib/agents-web/index.html"), join(root, "lib/agents-web/arkcode.svg"), join(root, "lib/agents-web/assets")]) {
    if (!existsSync(path)) throw new Error(`The web build output is missing: ${path}. Run npm run build:agents-web first.`);
  }
}

function assertServiceBuild() {
  const files = [
    join(serviceDir, "dist/index.js"),
    join(serviceDir, "scripts/setup.mjs"),
    join(serviceDir, "package.json"),
    join(root, "skills"),
    join(root, "lib/agents-web/index.html"),
    join(root, "lib/agents-web/arkcode.svg"),
    join(root, "lib/agents-web/assets"),
  ];
  for (const path of files) {
    if (!existsSync(path)) throw new Error(`The service build output is missing: ${path}. Run npm run build:agent-service and npm run build:agents-web first.`);
  }
}

/** Requires the bootstrap CLI and the installers that turn the archive into a product installer. */
function assertInstallerInputs() {
  for (const path of [...bootstrapFiles.map((file) => join(root, "bin", file)), ...installerFiles.map((file) => join(root, file))]) {
    if (!existsSync(path)) throw new Error(`The service installer input is missing: ${path}`);
  }
}

function tarExecutable() {
  if (process.platform === "win32") {
    const candidate = join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
    if (existsSync(candidate)) return candidate;
  }
  return "tar";
}

async function createArchive({ staging, archive, members, zip }) {
  mkdirSync(dirname(archive), { recursive: true });
  const tar = tarExecutable();
  const args = zip ? ["-a", "-h", "-cf", archive, "-C", staging, ...members] : ["-czf", archive, "-C", staging, ...members];
  try {
    await exec(tar, args, { timeout: 30 * 60 * 1000, maxBuffer: 16 * 1024 * 1024 });
  } catch (error) {
    const detail = `${error.stderr || ""}${error.stdout || ""}`.trim();
    throw new Error(`Cannot create ${archive} with ${tar}: ${error.message}${detail ? `: ${detail}` : ""}`);
  }
  if (!existsSync(archive) || statSync(archive).size <= 0) throw new Error(`The archive command finished without a usable archive: ${archive}`);
  return archive;
}

function npmCliPath() {
  const explicit = process.env.npm_execpath;
  if (explicit && /(?:^|[\\/])npm-cli\.js$/.test(explicit) && existsSync(explicit)) return explicit;
  const candidate = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
  if (existsSync(candidate)) return candidate;
  return undefined;
}

async function runNpm(args) {
  const cli = npmCliPath();
  const environment = { ...process.env, npm_config_build_from_source: "true" };
  try {
    if (cli) return await exec(process.execPath, [cli, ...args], { cwd: root, encoding: "utf8", timeout: 10 * 60 * 1000, maxBuffer: 64 * 1024 * 1024, env: environment });
    const command = process.platform === "win32" ? "npm.cmd" : "npm";
    return await exec(command, args, { cwd: root, encoding: "utf8", timeout: 10 * 60 * 1000, maxBuffer: 64 * 1024 * 1024, env: environment, shell: process.platform === "win32" });
  } catch (error) {
    const detail = `${error.stderr || ""}${error.stdout || ""}`.trim();
    throw new Error(`npm ${args.join(" ")} failed: ${error.message}${detail ? `: ${detail.slice(-4000)}` : ""}`);
  }
}

/** Reads the installed production dependency graph of the service workspace. */
async function readProductionGraph() {
  const result = await runNpm(["query", ".prod", "--workspace", "@arkcode/agent-service", "--json"]);
  let nodes;
  try {
    nodes = JSON.parse(result.stdout);
  } catch (error) {
    throw new Error(`Cannot parse the npm query output: ${error.message}`, { cause: error });
  }
  if (!Array.isArray(nodes)) throw new Error("The npm query output is not an array of packages");
  return nodes;
}

function packageNameFromLocation(location) {
  const marker = "node_modules/";
  const index = location.lastIndexOf(marker);
  if (index < 0) return undefined;
  const parts = location.slice(index + marker.length).split("/");
  return parts[0].startsWith("@") ? `${parts[0]}/${parts[1]}` : parts[0];
}

function reachableNodes(nodes) {
  const byLocation = new Map();
  for (const node of nodes) {
    if (typeof node?.location === "string") byLocation.set(node.location, node);
  }
  const rootNode = byLocation.get("packages/agent-service");
  if (!rootNode) throw new Error("The npm query output has no packages/agent-service node");
  const visited = new Set([rootNode.location]);
  const queue = [rootNode];
  const reachable = [];
  while (queue.length) {
    const node = queue.shift();
    reachable.push(node);
    const declared = new Set([...Object.keys(node.dependencies || {}), ...Object.keys(node.optionalDependencies || {})]);
    for (const location of Array.isArray(node.to) ? node.to : []) {
      const child = byLocation.get(location);
      const name = child?.name || packageNameFromLocation(location);
      // npm keeps dev edges on a workspace node even when the query selects production packages.
      if (!name || !declared.has(name)) continue;
      if (visited.has(location)) continue;
      if (!child) {
        if (Object.hasOwn(node.optionalDependencies || {}, name)) continue;
        throw new Error(`The installed production dependency ${name} is missing from the npm query output (${location})`);
      }
      visited.add(location);
      queue.push(child);
    }
  }
  return reachable;
}

/**
 * Collects every symbolic link under a directory as paths relative to that directory.
 * Windows directory junctions report as symbolic links and are collected as well.
 */
function symbolicLinksUnder(directory, base = directory) {
  const found = [];
  for (const entry of readdirSync(directory)) {
    const path = join(directory, entry);
    const info = lstatSync(path);
    if (info.isSymbolicLink()) found.push(relative(base, path));
    else if (info.isDirectory()) found.push(...symbolicLinksUnder(path, base));
  }
  return found;
}

/**
 * Fails when the staged tree still holds a symbolic link, so that a link which carries a build host
 * path never reaches the archive. The released 0.7.0 service archive held such a link, because the
 * `dereference` option of `cpSync` did not cover a nested link inside a directory that the copy
 * already followed.
 */
export function assertNoSymbolicLinks(directory) {
  const links = symbolicLinksUnder(directory);
  if (links.length > 0) {
    throw new Error(`The staged payload ${directory} still holds symbolic links after the copy: ${links.join(", ")}`);
  }
  return directory;
}

/**
 * Copies one directory tree and replaces every symbolic link, nested ones included, with a copy of
 * its target content. The bulk of the tree is copied with one recursive `cpSync` call while every
 * link is collected, checked and materialized separately. The old per-entry copy took minutes for
 * the dependency trees, and `cpSync` with `dereference: true` alone kept the nested `.bin/marked`
 * link of `@earendil-works/pi-tui` in the released 0.7.0 archive while the link target was an
 * absolute path of the build host.
 * A link whose target does not exist or falls outside the allowed roots fails the build.
 */
export function copyTreeResolvingLinks(source, destination, options = {}) {
  copyTreeDereferenced(
    resolve(source),
    resolve(destination),
    {
      allowedRoots: options.allowedRoots ?? [resolve(source)],
      prefix: options.prefix ?? "",
      keep: options.keep ?? (() => true),
    },
    new Set(),
  );
}

function isEscaping(relativePath) {
  return !relativePath || relativePath === ".." || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath);
}

function isInside(directory, candidate) {
  return !isEscaping(relative(directory, candidate));
}

function validateAllowedLink(linkPath, allowedRoots) {
  const target = readlinkSync(linkPath);
  const absolute = isAbsolute(target) ? target : resolve(dirname(linkPath), target);
  let real;
  try {
    real = realpathSync(absolute);
  } catch (error) {
    throw new Error(`The symbolic link ${linkPath} points to the missing target ${target}: ${error.message}`, { cause: error });
  }
  if (!allowedRoots.some((allowed) => isInside(allowed, real))) {
    throw new Error(`The symbolic link ${linkPath} points to ${real}, which is outside the allowed roots ${allowedRoots.join(", ")}`);
  }
  return { target, real };
}

function collectSymbolicLinks(directory, found = []) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isSymbolicLink()) found.push(path);
    else if (entry.isDirectory()) collectSymbolicLinks(path, found);
  }
  return found;
}

function copyTreeDereferenced(source, destination, options, followedTargets) {
  const sourceRoot = resolve(source);
  if (options.prefix && !options.keep(options.prefix)) return;
  const info = statSync(sourceRoot);
  if (info.isFile()) {
    mkdirSync(dirname(destination), { recursive: true });
    cpSync(sourceRoot, destination, { force: true });
    return;
  }
  if (!info.isDirectory()) {
    throw new Error(`The copied dependency holds ${sourceRoot} with the type ${info.type || "unknown"}, so the copy cannot replace it`);
  }
  const links = collectSymbolicLinks(sourceRoot);
  const linkTargets = new Map();
  for (const linkPath of links) linkTargets.set(linkPath, validateAllowedLink(linkPath, options.allowedRoots));
  const linkSet = new Set(links.map((linkPath) => resolve(linkPath)));
  cpSync(sourceRoot, destination, {
    recursive: true,
    dereference: true,
    force: true,
    filter: (sourcePath) => {
      const absolute = resolve(sourcePath);
      if (linkSet.has(absolute)) return false;
      const relSource = relative(sourceRoot, absolute);
      const relDestination = relSource ? join(options.prefix, relSource) : options.prefix;
      return !relDestination || options.keep(relDestination);
    },
  });
  for (const linkPath of links) {
    const { target, real } = linkTargets.get(linkPath);
    if (followedTargets.has(real)) {
      throw new Error(`The symbolic link ${linkPath} points to ${target}, and the copy already follows that target`);
    }
    const relLink = relative(sourceRoot, linkPath);
    const childPrefix = join(options.prefix, relLink);
    if (!options.keep(childPrefix)) continue;
    const linkDestination = join(destination, relLink);
    mkdirSync(dirname(linkDestination), { recursive: true });
    copyTreeDereferenced(real, linkDestination, { ...options, prefix: childPrefix }, new Set([...followedTargets, real]));
  }
}

function targetFor(real, serviceDirectory, appRoot) {
  const fromService = relative(serviceDirectory, real);
  if (!isEscaping(fromService)) return fromService;
  const fromRoot = relative(appRoot, real);
  if (!isEscaping(fromRoot)) return fromRoot;
  throw new Error(`The installed dependency ${real} is outside the app checkout and the service package`);
}

/** Builds the destination-path filter that prunes payload files the service never reads. */
function dependencyKeeper(triple) {
  const nodePtyRoot = join("node_modules", "node-pty");
  const targetPrebuild = `${triple.platform}-${triple.architecture}`;
  return (relativePath) => {
    const inNodeModules = relativePath === "node_modules" || relativePath.startsWith(`node_modules${sep}`);
    if (!inNodeModules) return true;
    if (/\.(?:pdb|map)$/i.test(basename(relativePath))) return false;
    const inNodePty = relativePath === nodePtyRoot || relativePath.startsWith(`${nodePtyRoot}${sep}`);
    if (!inNodePty) return true;
    const fromNodePty = relative(nodePtyRoot, relativePath);
    if (!fromNodePty) return true;
    const parts = fromNodePty.split(sep);
    if (parts[0] === "prebuilds") {
      if (parts.length > 1 && parts[1] !== targetPrebuild) return false;
      return true;
    }
    if (parts[0] === "lib") {
      const rest = parts.slice(1);
      if (rest.some((segment) => ["test", "tests", "__tests__"].includes(segment.toLowerCase()))) return false;
      if (/\.(?:test|spec)\.[^./\\]+$/i.test(basename(relativePath))) return false;
    }
    return true;
  };
}

/** Copies the reachable production dependencies into <staging>/node_modules. */
async function copyServiceModules(staging, triple) {
  const reachable = reachableNodes(await readProductionGraph());
  const allowedRoots = [realpathSync(root), realpathSync(serviceDir)];
  const serviceRequire = createRequire(join(serviceDir, "package.json"));
  const ptyManifest = realpathSync(serviceRequire.resolve("node-pty/package.json"));
  const ptyDirectory = dirname(ptyManifest);
  const entries = [];
  for (const node of reachable) {
    if (node.location === "packages/agent-service") continue;
    if (typeof node.realpath !== "string" || !node.realpath) throw new Error(`The npm query node ${node.location} has no realpath`);
    let real;
    try {
      real = realpathSync(node.realpath);
    } catch (error) {
      throw new Error(`The installed dependency ${node.realpath} is missing: ${error.message}`, { cause: error });
    }
    const target = targetFor(real, serviceDir, root);
    // Nested and hoisted copies share a destination. Select the one the service resolves.
    if (target === join("node_modules", "node-pty") && relative(ptyDirectory, real) !== "") continue;
    entries.push({ real, target });
  }
  entries.sort((left, right) => left.target.split(sep).length - right.target.split(sep).length);
  const copied = [];
  for (const entry of entries) {
    if (copied.some((prefix) => entry.target === prefix || entry.target.startsWith(`${prefix}${sep}`))) continue;
    const destination = join(staging, entry.target);
    mkdirSync(dirname(destination), { recursive: true });
    copyTreeResolvingLinks(entry.real, destination, {
      allowedRoots,
      prefix: entry.target,
      keep: dependencyKeeper(triple),
    });
    copied.push(entry.target);
  }
  for (const required of [
    "node_modules/node-pty",
    "node_modules/@earendil-works/pi-coding-agent/package.json",
    "node_modules/fastify/package.json",
  ]) {
    if (!existsSync(join(staging, required))) throw new Error(`The staged service payload is missing ${required}`);
  }
  const stagedPtyManifest = join(staging, "node_modules/node-pty/package.json");
  if (!readFileSync(stagedPtyManifest).equals(readFileSync(ptyManifest))) {
    throw new Error(`The staged node-pty manifest ${stagedPtyManifest} differs from the service copy ${ptyManifest}`);
  }
  return copied.length;
}

/** Resolve import-only exports from staging and reject fallback to any ancestor node_modules. */
async function assertServiceDependencies(staging) {
  const { dependencies } = readJson(join(serviceDir, "package.json"));
  // exa-proxy imports pi-mcp directly even though pi-coding-agent supplies it transitively.
  const names = [...new Set([...Object.keys(dependencies), "@earendil-works/pi-mcp"])];
  const modules = realpathSync(join(staging, "node_modules"));
  const { stdout } = await exec(process.execPath, [
    "--input-type=module", "--eval",
    "console.log(JSON.stringify(process.argv.slice(1).map(name => import.meta.resolve(name))))",
    ...names,
  ], { cwd: staging, windowsHide: true });
  const entries = JSON.parse(stdout);
  for (const [index, name] of names.entries()) {
    // import.meta.resolve can return a URL for an export whose target file is missing.
    const entry = realpathSync(fileURLToPath(entries[index]));
    if (!isInside(join(modules, name), entry) || !statSync(entry).isFile()) {
      throw new Error(`The staged service dependency ${name} resolved to an invalid entry: ${entry}`);
    }
  }
}

/** Stages a fresh production dependency tree for a source install or service archive. */
export async function stageServiceDependencies(staging, triple = targetTriple()) {
  staging = resolve(staging);
  const modules = join(staging, "node_modules");
  await mkdir(staging, { recursive: true });
  // Exclusive creation also rejects existing junctions and dangling symbolic links.
  await mkdir(modules);
  const moduleCount = await copyServiceModules(staging, triple);
  assertNoSymbolicLinks(modules);
  await assertServiceDependencies(staging);
  // node-pty publishes the macOS spawn helper without an execute bit and the copy keeps that mode.
  if (triple.platform !== "win32") {
    const repair = await exec(process.execPath, [join(root, "scripts/fix-node-pty-permissions.mjs"), staging], { cwd: root });
    const report = `${repair.stdout}${repair.stderr}`.trim();
    if (report) console.log(report);
  }
  return moduleCount;
}

async function writeManifest(directory, manifest) {
  const path = join(directory, "RELEASE.json");
  await writeFile(path, `${JSON.stringify(manifest, null, 2)}\n`);
  return path;
}

async function runSmoke(archive, component) {
  const script = join(root, "scripts/check-release.mjs");
  try {
    const result = await exec(process.execPath, [script, "--archive", archive, "--component", component], {
      cwd: root,
      timeout: 30 * 60 * 1000,
      maxBuffer: 16 * 1024 * 1024,
      encoding: "utf8",
      windowsHide: true,
    });
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
  } catch (error) {
    if (error.stdout) process.stdout.write(error.stdout);
    if (error.stderr) process.stderr.write(error.stderr);
    throw new Error(`The release smoke check failed: ${error.message}`, { cause: error });
  }
}

async function buildService(options) {
  const triple = targetTriple();
  assertServiceBuild();
  assertInstallerInputs();
  const servicePackage = readJson(join(serviceDir, "package.json"));
  const webPackage = readJson(join(webDir, "package.json"));
  const version = options.version;
  if (servicePackage.version !== version) throw new Error("The service package version changed during packaging");
  if (version !== webPackage.version) throw new Error(`The agent-service version ${version} and the agent-web version ${webPackage.version} must be aligned`);
  const piCoreVersion = servicePackage.dependencies?.["@earendil-works/pi-coding-agent"];
  if (typeof piCoreVersion !== "string" || !piCoreVersion) throw new Error("packages/agent-service/package.json has no @earendil-works/pi-coding-agent dependency");
  const initialSource = await readBuildSource(root);
  verifyBuildSource(initialSource, initialSource, version);

  const name = `arkcode-service-${version}-${triple.platform}-${triple.architecture}`;
  const staging = join(options.output, name);
  await mkdir(staging, { recursive: true });
  await cp(join(serviceDir, "dist"), join(staging, "dist"), { recursive: true });
  await cp(join(root, "lib/agents-web"), join(staging, "dist/agents-web"), { recursive: true });
  await cp(join(serviceDir, "package.json"), join(staging, "package.json"));
  await mkdir(join(staging, "scripts"), { recursive: true });
  await cp(join(serviceDir, "scripts/setup.mjs"), join(staging, "scripts/setup.mjs"));
  // The service reads its builtin skills from the release root, so the payload carries the whole
  // app skill directory as `skills/` beside `dist/`.
  await cp(join(root, "skills"), join(staging, "skills"), { recursive: true });
  await mkdir(join(staging, "bin"), { recursive: true });
  for (const file of bootstrapFiles) await cp(join(root, "bin", file), join(staging, "bin", file));
  for (const file of installerFiles) await cp(join(root, file), join(staging, file));
  try {
    chmodSync(join(staging, "install.sh"), 0o755);
  } catch (error) {
    if (process.platform !== "win32") throw new Error(`Cannot make install.sh executable in the staging directory: ${error.message}`, { cause: error });
    console.warn(`Cannot set the install.sh mode on Windows: ${error.message}`);
  }
  const moduleCount = await stageServiceDependencies(staging, triple);
  if (!existsSync(join(staging, "dist/agents-web/index.html"))) throw new Error("The staged service payload has no dist/agents-web/index.html");

  const source = verifyBuildSource(initialSource, await readBuildSource(root), version);
  await writeManifest(staging, {
    schemaVersion: 1,
    component: "agent-service",
    version,
    builtAt: new Date().toISOString(),
    platform: triple.platform,
    architecture: triple.architecture,
    provides: { serviceApi },
    requires: {},
    piCoreVersion,
    sourceCommit: source.sourceCommit,
    sourceDirty: source.sourceDirty,
    repository,
  });

  if (!options.archive) {
    console.log(`Staged ${moduleCount} dependency trees`);
    return staging;
  }
  const archiveName = `${name}.${triple.platform === "win32" ? "zip" : "tar.gz"}`;
  const archive = join(options.output, archiveName);
  await createArchive({
    staging,
    archive,
    members: ["bin", "dist", "install.cmd", "install.mjs", "install.ps1", "install.sh", "node_modules", "package.json", "scripts", "skills", "RELEASE.json"],
    zip: triple.platform === "win32",
  });
  console.log(`Staged ${moduleCount} dependency trees and wrote ${archiveName}`);
  if (options.smoke) await runSmoke(archive, "service");
  return archive;
}

async function buildWeb(options) {
  assertWebBuild();
  const webPackage = readJson(join(webDir, "package.json"));
  const servicePackage = readJson(join(serviceDir, "package.json"));
  const version = options.version;
  if (webPackage.version !== version) throw new Error("The web package version changed during packaging");
  if (version !== servicePackage.version) throw new Error(`The agent-web version ${version} and the agent-service version ${servicePackage.version} must be aligned`);
  const initialSource = await readBuildSource(root);
  verifyBuildSource(initialSource, initialSource, version);

  const name = `arkcode-web-${version}`;
  const staging = join(options.output, name);
  await mkdir(staging, { recursive: true });
  await cp(join(root, "lib/agents-web/index.html"), join(staging, "index.html"));
  await cp(join(root, "lib/agents-web/arkcode.svg"), join(staging, "arkcode.svg"));
  await cp(join(root, "lib/agents-web/assets"), join(staging, "assets"), { recursive: true });
  const source = verifyBuildSource(initialSource, await readBuildSource(root), version);
  await writeManifest(staging, {
    schemaVersion: 1,
    component: "agent-web",
    version,
    builtAt: new Date().toISOString(),
    platform: "any",
    architecture: "any",
    provides: {},
    requires: { serviceApi: [serviceApi], agentService: `>=${version}` },
    sourceCommit: source.sourceCommit,
    sourceDirty: source.sourceDirty,
    repository,
  });
  if (!options.archive) {
    console.log("Staged the web payload");
    return staging;
  }
  const archive = join(options.output, `${name}.tar.gz`);
  await createArchive({ staging, archive, members: ["index.html", "arkcode.svg", "assets", "RELEASE.json"], zip: false });
  console.log(`Wrote ${basename(archive)}`);
  if (options.smoke) await runSmoke(archive, "web");
  return archive;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(help);
    return;
  }
  const version = readJson(join(serviceDir, "package.json")).version;
  const paths = packagePaths(dirname(root), options.component, version);
  const destination = buildOutput(root, paths, options.output);
  const output = await withPackageWork(paths, "stage", destination, async (work) => {
    const build = options.component === "service" ? buildService : buildWeb;
    const result = await build({ ...options, version, output: work });
    const files = readdirSync(work).map(name => [join(work, name), join(destination, name)]);
    publishFiles(work, files);
    return join(destination, basename(result));
  });
  console.log(output);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(`Release build: ${error.message}`);
    process.exitCode = 1;
  });
}
