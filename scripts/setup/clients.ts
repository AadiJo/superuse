// Client registration, through each client's own CLI. Setup only touches superuse's own entries: the
// Claude marketplace "superuse" with plugin superuse, Codex's MCP server "superuse", and the
// skill link ~/.agents/skills/computer-use. If replacing one fails, the previous one is restored.
//
// Both clients run superuse in place, so the checkout a client points at is the copy that runs,
// and that copy is only as new as its checkout:
//   Claude Code  reads a plugin from a marketplace added from a local folder straight out of that
//                folder (`claude plugin list --json` reports it as readFromFolder, and
//                ${CLAUDE_PLUGIN_ROOT} points there). Edits apply at the next session start or
//                /reload-plugins. When the folder is gone the plugin doesn't load at all.
//   Codex        stores the launcher's path in config.toml and runs it at session start.
// Claude also keeps an install record (version, commit) and a cache copy from the last
// `claude plugin install` or `update`. It loads neither, but `claude plugin list` prints the
// record's version beside the folder, so setup keeps the record in step. Setup never edits or
// links the cache.
//
// Every check says which copy the client runs: its folder, version, commit and driver.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EXE, describeDriver } from "./driver.ts";
import { LAUNCHER, PLUGIN, REPO, VERSION, describeHead, headOf, readJson, run, sha256File, type Check } from "./lib.ts";

export const CLIENTS = ["claude", "codex"] as const;
export type Client = (typeof CLIENTS)[number];

const MARKETPLACE = "superuse";
const PLUGIN_ID = `superuse@${MARKETPLACE}`;
const SKILL_SOURCE = path.join(PLUGIN, "skills", "computer-use");
const SKILL_LINK = path.join(os.homedir(), ".agents", "skills", "computer-use");

export function installed(client: Client): boolean {
  return run(client, ["--version"]).code === 0;
}

/** What the plugin folder `dir` holds: version, commit and driver. */
function describeCopy(dir: string): string {
  let version = "an unreadable version";
  try { version = readJson<{ version: string }>(path.join(dir, ".claude-plugin", "plugin.json")).version; } catch { /* the default says so */ }
  return `superuse ${version}, ${describeHead(headOf(path.dirname(dir)))}, ${describeDriver(dir)}`;
}

/** Report lines for a client that runs the plugin folder `dir`. When that isn't this checkout's
 *  folder, this checkout goes beside it, with how far the other one is behind when git can tell. */
function running(dir: string): string[] {
  if (dir === PLUGIN) return [`runs ${dir}: ${describeCopy(dir)}`];
  if (!fs.existsSync(dir)) return [dir ? `runs ${dir}, which is gone: nothing loads` : "the client doesn't say which folder it runs"];
  const lines = [`runs ${dir}: ${describeCopy(dir)}`, `this checkout: ${describeCopy(PLUGIN)}`];
  const theirs = headOf(path.dirname(dir));
  const mine = headOf(REPO);
  if (theirs && mine && theirs.sha !== mine.sha) {
    const lacking = run("git", ["-C", REPO, "rev-list", "--count", `${theirs.sha}..${mine.sha}`]);
    const n = lacking.code === 0 ? Number(lacking.stdout.trim()) : 0;
    if (n > 0) lines.push(`that copy lacks ${n} of this checkout's commits`);
  }
  return lines;
}

/** Parse a CLI's --json output; null when the command failed or printed something else. */
function json<T>(client: Client, args: string[]): T | null {
  const r = run(client, args);
  if (r.code !== 0) return null;
  try { return JSON.parse(r.stdout) as T; } catch { return null; }
}

// --- Claude Code ---------------------------------------------------------------------------

type ClaudeMarketplace = { name: string; source?: string; path?: string };
/** `version` is the install record's; `readFromFolder` is the folder Claude loads, and `errors`
 *  says why it can't. */
type ClaudePlugin = { id: string; version?: string; scope?: string; enabled?: boolean; installPath?: string; readFromFolder?: string; errors?: string[] };

/** Where a marketplace points, if it's a local folder. Never resolve a missing path: "" would
 *  resolve to the current directory, which is usually this checkout. */
const marketPath = (m: ClaudeMarketplace | undefined) => (m?.path ? path.resolve(m.path) : null);

function claudeState() {
  const market = json<ClaudeMarketplace[]>("claude", ["plugin", "marketplace", "list", "--json"])?.find((m) => m.name === MARKETPLACE);
  const plugins = json<ClaudePlugin[]>("claude", ["plugin", "list", "--json"]) ?? [];
  return { market, plugin: plugins.find((p) => p.id === PLUGIN_ID && p.scope === "user"), others: plugins.filter((p) => p.id.startsWith("superuse@") && p.id !== PLUGIN_ID) };
}

/** What Claude would run, checked as a package: version, launcher, dependencies and driver. A
 *  Claude Code that reads the folder in place passes the version and driver lines by definition;
 *  they catch one that loads a copy instead. */
function checkPackage(dir: string): string[] {
  const problems: string[] = [];
  let version = "";
  try { version = (JSON.parse(fs.readFileSync(path.join(dir, ".claude-plugin", "plugin.json"), "utf8")) as { version: string }).version; } catch { /* reported below */ }
  if (version !== VERSION) problems.push(`version ${version || "unreadable"}, expected ${VERSION}`);
  try { fs.accessSync(path.join(dir, "server", "run.sh"), fs.constants.X_OK); } catch { problems.push("server/run.sh is missing or not executable"); }
  if (!fs.existsSync(path.join(dir, "server", "node_modules", "quickjs-emscripten"))) problems.push("server dependencies are missing");
  if (sha256File(path.join(dir, "driver", "superuse-driver.exe")) !== sha256File(EXE)) problems.push("its driver differs from this checkout's");
  return problems;
}

export function checkClaude(changed = false): Check {
  const id = "client:claude";
  const { market, plugin, others } = claudeState();
  const evidence = others.map((p) => `another superuse plugin is installed: ${p.id}`);
  if (!market || !plugin) return { id, status: "action", code: "CLAUDE_NOT_REGISTERED", summary: "superuse isn't installed in Claude Code", evidence, next: "Run scripts/install.sh --clients=claude." };
  const dir = plugin.readFromFolder ?? plugin.installPath ?? "";
  // Claude says so itself when it can't load the plugin; its cache copy is not a fallback.
  const broken = (plugin.errors ?? []).map((e) => `Claude can't load it: ${e}`);
  evidence.push(...(broken.length ? broken : running(dir)));
  if (marketPath(market) !== REPO) return { id, status: "action", code: "CLAUDE_OTHER_CHECKOUT", summary: `Claude runs another checkout: its marketplace points at ${market.path ?? market.source}`, evidence, next: `Run scripts/install.sh --clients=claude from this checkout to point Claude here. To keep that checkout instead, update it and run its scripts/install.sh.` };
  if (broken.length) return { id, status: "fail", code: "CLAUDE_LOAD_FAILED", summary: "Claude Code can't load the superuse plugin", evidence, next: "Fix the error above, then rerun scripts/install.sh --clients=claude." };
  if (plugin.enabled === false) return { id, status: "action", code: "CLAUDE_DISABLED", summary: "the superuse plugin is disabled", evidence, next: `Run claude plugin enable ${PLUGIN_ID}.` };
  const recordLags = plugin.version !== VERSION;
  if (recordLags) evidence.push(`Claude's install record says ${plugin.version}, so claude plugin list shows that version`);
  const problems = checkPackage(dir);
  if (problems.length || recordLags) {
    return { id, status: "action", code: "CLAUDE_STALE", summary: dir === PLUGIN ? `Claude's install record is behind this checkout (${plugin.version}, not ${VERSION})` : `the copy Claude loads (${dir}) isn't current`, evidence: [...evidence, ...problems], next: "Run scripts/install.sh --clients=claude." };
  }
  return changed
    ? { id, status: "restart", code: "CLAUDE_RESTART", summary: `plugin ${VERSION} registered`, evidence, next: "Start a new Claude Code session (or run /reload-plugins) to load it." }
    : { id, status: "ok", code: "CLAUDE_CURRENT", summary: `plugin ${VERSION} installed`, evidence };
}

/** `changed`: this checkout's code moved since the last install, so sessions must reload it. */
export function installClaude(changed = false): Check {
  const id = "client:claude";
  const before = claudeState();
  const fail = (what: string, r: { stderr: string; stdout: string }): Check => {
    // Point the marketplace back where it was, so a half-finished move doesn't strand the plugin.
    const previous = marketPath(before.market);
    if (previous && previous !== REPO) run("claude", ["plugin", "marketplace", "add", previous]);
    return { id, status: "fail", code: "CLAUDE_INSTALL_FAILED", summary: `${what} failed`, evidence: [(r.stderr || r.stdout).trim()], next: "Fix the error above and rerun scripts/install.sh." };
  };
  if (marketPath(before.market) !== REPO) {
    const r = run("claude", ["plugin", "marketplace", "add", REPO]); // also repoints a moved checkout
    if (r.code !== 0) return fail("claude plugin marketplace add", r);
    changed = true;
  }
  if (!before.plugin) {
    const r = run("claude", ["plugin", "install", PLUGIN_ID, "--scope", "user"]);
    if (r.code !== 0) return fail("claude plugin install", r);
    changed = true;
  } else if (before.plugin.version !== VERSION) {
    let r = run("claude", ["plugin", "marketplace", "update", MARKETPLACE]);
    if (r.code === 0) r = run("claude", ["plugin", "update", PLUGIN_ID, "--scope", "user"]);
    if (r.code !== 0) return fail("claude plugin update", r);
    changed = true;
  }
  return checkClaude(changed);
}

// --- Codex -----------------------------------------------------------------------------------

type CodexServer = {
  name: string;
  enabled?: boolean;
  transport?: { type?: string; command?: string; args?: string[]; env?: Record<string, string> | null; env_vars?: string[]; cwd?: string | null };
  [setting: string]: unknown;
};

const SUPERUSE_SERVER = /plugin\/server\/(run\.sh|main\.ts)$/;

function codexServer(): CodexServer | null {
  return json<CodexServer>("codex", ["mcp", "get", "superuse", "--json"]);
}

/** A "superuse" entry is ours if it's a stdio server running some checkout's superuse launcher or server. */
const ownedBySuperuse = (s: CodexServer) => s.transport?.type === "stdio" && [s.transport.command, ...(s.transport.args ?? [])].some((a) => SUPERUSE_SERVER.test(a ?? ""));

/** Settings `codex mcp add` can't recreate. An entry with any of them is changed by hand, not replaced. */
function unportable(s: CodexServer): string[] {
  const t = s.transport ?? {};
  const set = (v: unknown) => v !== null && v !== undefined && !(Array.isArray(v) && !v.length);
  return [...(s.enabled === false ? ["enabled = false"] : []),
    ...(set(t.env_vars) ? ["env_vars"] : []), ...(set(t.cwd) ? ["cwd"] : []),
    ...["enabled_tools", "disabled_tools", "startup_timeout_sec", "tool_timeout_sec"].filter((k) => set(s[k])),
  ];
}

const isCurrent = (s: CodexServer | null) => s?.transport?.command === LAUNCHER && !(s.transport.args ?? []).length;

/** The plugin folder a superuse entry runs: the one holding its launcher or server file. */
function codexFolder(s: CodexServer): string {
  const file = [s.transport?.command, ...(s.transport?.args ?? [])].find((a) => SUPERUSE_SERVER.test(a ?? "")) ?? "";
  return path.dirname(path.dirname(file));
}

/** Other Codex servers that run a superuse launcher or server: leftovers from older installs. */
function codexDuplicates(): string[] {
  const all = json<CodexServer[]>("codex", ["mcp", "list", "--json"]) ?? [];
  return all
    .filter((s) => s.name !== "superuse" && [s.transport?.command, ...(s.transport?.args ?? [])].some((a) => SUPERUSE_SERVER.test(a ?? "")))
    .map((s) => `Codex server "${s.name}" also runs superuse (${s.transport?.command}); remove it with codex mcp remove ${s.name}`);
}

type SkillLink = "current" | "missing" | "stale" | "conflict";

/** ~/.agents/skills/computer-use: ours if it's a link to some checkout's plugin skill. */
function skillLink(): SkillLink {
  let target: string;
  try { target = fs.readlinkSync(SKILL_LINK); } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "conflict";
  }
  if (path.resolve(path.dirname(SKILL_LINK), target) === SKILL_SOURCE) return "current";
  return target.endsWith(path.join("plugin", "skills", "computer-use")) ? "stale" : "conflict";
}

export function checkCodex(changed = false): Check {
  const id = "client:codex";
  const server = codexServer();
  const evidence = codexDuplicates();
  const link = skillLink();
  if (!server) return { id, status: "action", code: "CODEX_NOT_REGISTERED", summary: "superuse isn't registered in Codex", evidence, next: "Run scripts/install.sh --clients=codex." };
  if (!ownedBySuperuse(server)) return { id, status: "action", code: "CODEX_NAME_TAKEN", summary: `Codex already has an MCP server named "superuse" that isn't superuse (${server.transport?.command ?? server.transport?.type}); setup left it alone`, evidence, next: "Rename or remove that entry (codex mcp remove superuse) if it's not needed, then rerun scripts/install.sh --clients=codex." };
  evidence.push(...running(codexFolder(server)));
  if (!isCurrent(server)) {
    const manual = unportable(server);
    return { id, status: "action", code: "CODEX_STALE", summary: `Codex runs another checkout: its superuse server is ${server.transport?.command}`, evidence,
      next: manual.length ? `Its entry has settings setup can't carry over (${manual.join(", ")}); set command = ${JSON.stringify(LAUNCHER)} and args = [] under [mcp_servers.superuse] in Codex's config.toml by hand.` : "Run scripts/install.sh --clients=codex." };
  }
  if (server.enabled === false) return { id, status: "action", code: "CODEX_DISABLED", summary: "Codex's superuse server is disabled", evidence, next: "Set enabled = true under [mcp_servers.superuse] in Codex's config.toml, if the user wants superuse on." };
  if (link === "missing" || link === "stale") return { id, status: "action", code: "CODEX_SKILL_MISSING", summary: "the computer-use skill isn't linked for Codex", evidence, next: "Run scripts/install.sh --clients=codex." };
  if (link === "conflict") return { id, status: "action", code: "CODEX_SKILL_CONFLICT", summary: `${SKILL_LINK} holds something else, so Codex won't load superuse's skill; superuse left it alone`, evidence, next: `Move it away if it isn't needed, then rerun scripts/install.sh --clients=codex. The MCP server works without the skill.` };
  evidence.push(`skill ${SKILL_LINK}`);
  return changed
    ? { id, status: "restart", code: "CODEX_RESTART", summary: "MCP server superuse registered", evidence, next: "Start a new Codex session to load it." }
    : { id, status: "ok", code: "CODEX_CURRENT", summary: "MCP server superuse registered", evidence };
}

/** `codex mcp add` arguments that recreate a stdio entry with this command, keeping its env. */
const addArgs = (command: string, args: string[], env: Record<string, string> | null | undefined) =>
  ["mcp", "add", "superuse", ...Object.entries(env ?? {}).flatMap(([k, v]) => ["--env", `${k}=${v}`]), "--", command, ...args];

/** `changed`: as for installClaude. Codex has no reload, so only a new session picks it up. */
export function installCodex(changed = false): Check {
  const id = "client:codex";
  const before = codexServer();
  // Replace only our own entry, and only when `codex mcp add` can recreate all of it; checkCodex
  // explains anything else.
  if (!isCurrent(before) && (!before || (ownedBySuperuse(before) && before.enabled !== false && !unportable(before).length))) {
    if (before) run("codex", ["mcp", "remove", "superuse"]);
    const r = run("codex", addArgs(LAUNCHER, [], before?.transport?.env));
    if (r.code !== 0) {
      const t = before?.transport;
      if (t?.command) run("codex", addArgs(t.command, t.args ?? [], t.env));
      const restored = !before || JSON.stringify(codexServer()?.transport) === JSON.stringify(before.transport);
      return {
        id, status: "fail", code: "CODEX_INSTALL_FAILED",
        summary: `codex mcp add failed; ${!before ? "nothing was registered" : restored ? "the previous entry was restored" : "the previous entry couldn't be restored"}`,
        evidence: [(r.stderr || r.stdout).trim(), ...(before && !restored ? [`previous entry: ${addArgs(before.transport?.command ?? "?", before.transport?.args ?? [], Object.fromEntries(Object.keys(before.transport?.env ?? {}).map((k) => [k, "<value>"]))).join(" ")}`] : [])],
        next: "Fix the error above and rerun scripts/install.sh.",
      };
    }
    changed = true;
  }
  const link = skillLink();
  if (link === "missing" || link === "stale") {
    fs.mkdirSync(path.dirname(SKILL_LINK), { recursive: true });
    if (link === "stale") fs.unlinkSync(SKILL_LINK);
    fs.symlinkSync(SKILL_SOURCE, SKILL_LINK);
    changed = true;
  }
  return checkCodex(changed);
}

export const checkClient = (c: Client) => (c === "claude" ? checkClaude() : checkCodex());
export const installClient = (c: Client, changed: boolean) => (c === "claude" ? installClaude(changed) : installCodex(changed));
