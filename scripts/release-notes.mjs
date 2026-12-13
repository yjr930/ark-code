/**
 * Generates the Chinese release notes of an agent release.
 *
 * The notes list the commits since the previous `service-<version>` tag and link to the full
 * comparison. Release preparation commits are filtered out.
 *
 * CLI (run from the app repository):
 *   node scripts/release-notes.mjs --version <version> [--repository <owner/repo>]
 */
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const DEFAULT_REPOSITORY = "yjr930/ark-code";
const TAG_PREFIX = "service-";
const TAG_PATTERN = /^service-(\d+)\.(\d+)\.(\d+)$/;
const STABLE_VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const PREPARATION_SUBJECT = /^(?:Prepare|Refresh) release\b/i;

function parseTag(tag) {
  const match = TAG_PATTERN.exec(tag);
  return match ? match.slice(1).map(Number) : undefined;
}

function compareTags(left, right) {
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] - right[index];
  }
  return 0;
}

/** Returns the highest agent release tag below the requested version, or undefined. */
export function previousReleaseTag(tags, version) {
  if (!STABLE_VERSION_PATTERN.test(version || "")) throw new Error(`Expected a stable SemVer release version, received ${JSON.stringify(version)}`);
  const current = parseTag(`${TAG_PREFIX}${version}`);
  return tags
    .map((tag) => ({ tag, parts: parseTag(tag) }))
    .filter((entry) => entry.parts && compareTags(entry.parts, current) < 0)
    .sort((left, right) => compareTags(left.parts, right.parts))
    .at(-1)?.tag;
}

/** Builds the Markdown release notes. */
export function buildReleaseNotes({ version, previousTag, commits, date, repository = DEFAULT_REPOSITORY }) {
  if (!STABLE_VERSION_PATTERN.test(version || "")) throw new Error(`Expected a stable SemVer release version, received ${JSON.stringify(version)}`);
  const lines = [`# Ark Code Agent ${version}`, "", `发布日期：${date}`, "", "## 主要变更", ""];
  if (commits.length) {
    for (const commit of commits) lines.push(`- ${commit.subject}（${commit.short}）`);
  } else {
    lines.push("- 本版本没有代码变更");
  }
  lines.push("", "## 完整对比", "");
  const target = `${TAG_PREFIX}${version}`;
  lines.push(previousTag ? `https://github.com/${repository}/compare/${previousTag}...${target}` : `https://github.com/${repository}/releases/tag/${target}`);
  lines.push("", "## 安装", "");
  lines.push(`安装指南见 https://github.com/${repository}/blob/main/docs/guides/install.md。`);
  lines.push("", "下载与平台对应的服务归档并解压后，运行归档中的安装脚本。安装脚本把 `arkcode` 写入安装前缀的 `bin` 目录。");
  lines.push("", "该目录没有加入 `PATH` 时，使用安装结束打印的命令完整路径，或者先把该目录加入 `PATH`。");
  lines.push("", "安装完成后使用以下命令初始化并启动服务：");
  lines.push("", "```sh", "arkcode setup --username <用户名> --password <密码> --workspace <工作区绝对路径>", "arkcode start", "```");
  return `${lines.join("\n")}\n`;
}

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }).trimEnd();
}

function parseArgs(argv) {
  const values = {};
  for (let index = 0; index < argv.length; index += 1) {
    const name = argv[index];
    if (name === "--help" || name === "-h") return { help: true };
    if (!["--version", "--repository"].includes(name)) throw new Error(`Unknown argument: ${name}`);
    if (values[name]) throw new Error(`Duplicate argument: ${name}`);
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`${name} requires a value`);
    values[name] = value;
    index += 1;
  }
  if (!values["--version"]) throw new Error("Usage: node scripts/release-notes.mjs --version <version> [--repository <owner/repo>]");
  return { version: values["--version"], repository: values["--repository"] || DEFAULT_REPOSITORY };
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log("Usage: node scripts/release-notes.mjs --version <version> [--repository <owner/repo>]");
    return;
  }
  if (!STABLE_VERSION_PATTERN.test(options.version)) throw new Error(`Expected a stable SemVer release version, received ${JSON.stringify(options.version)}`);
  const tags = git("tag", "--list", `${TAG_PREFIX}*`).split("\n").filter(Boolean);
  const previousTag = previousReleaseTag(tags, options.version);
  const range = previousTag ? `${previousTag}..HEAD` : "HEAD";
  const commits = git("log", "--format=%h%x09%s", range)
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [short, ...subject] = line.split("\t");
      return { short, subject: subject.join("\t") };
    })
    .filter((commit) => !PREPARATION_SUBJECT.test(commit.subject));
  const date = new Date().toISOString().slice(0, 10);
  process.stdout.write(buildReleaseNotes({ version: options.version, previousTag, commits, date, repository: options.repository }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    main();
  } catch (error) {
    console.error(`Release notes: ${error.message}`);
    process.exitCode = 1;
  }
}
