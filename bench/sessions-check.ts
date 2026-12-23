// End-to-end checks that agent sessions stay apart, and that a session costs a shell until it uses a
// tool, through real MCP connections to the launcher clients run and the real driver.
//
//   node bench/sessions-check.ts      writes bench/out/sessions-check-<time>.json, exits 1 on any failure
//
// Read-only on the desktop: it lists and binds windows but never sends input.
//
// The launcher (plugin/server/run.sh) answers the handshake itself, then becomes the Node server on
// the first tool call. How that can fail, and the case that guards against it:
//   handshake  the launcher answers something the server wouldn't (stale tools, version or ids), or a
//              message Claude Code or Codex sends at startup starts Node in a thread that never uses it
//   first call the call that starts Node is lost, altered or answered twice; so are messages right
//              behind it; the client's name or its ability to show prompts is forgotten on the way
//   startup    a broken install (no Node, one too old, no dependencies, a cut-off handshake.txt) looks
//              healthy until the first call, or fails without saying what to do
//   waiting    Node or the dependencies go away while a session waits (npm ci empties node_modules
//              during an update), and its first call ends the session instead of failing until they're back
// How sessions can leak into each other, checked with several running at once:
//   variables  one session reads another's, or js_reset in one clears another
//   queue      a slow, stuck or looping call in one session delays, times out or cancels another's
//   labels     two sessions get one number, an idle one holds a number, or a number isn't freed
//   approvals  a prompt goes to the wrong client; an approval, refusal or SUPERUSE_APPS reaches others
//   crash      one server dying breaks another
//   exit       a client that exits or crashes mid-call leaves its server or driver, or ends another's

import { spawn } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { McpClient, textOf, type McpOptions, type Message, type ToolResult } from "./mcp-client.ts";
import { agentNumber, isNodeServer, processTree } from "./proc.ts";
import { ps, timestamp } from "./win.ts";

const REPO = path.dirname(import.meta.dirname);
const LAUNCHER = path.join(REPO, "plugin/server/run.sh");
const MAIN = path.join(REPO, "plugin/server/main.ts");
const DRIVER = process.env.SUPERUSE_DRIVER ?? path.join(REPO, "plugin/driver/superuse-driver.exe");

type Result = { case: string; ok: boolean; detail: string };
const results: Result[] = [];
function check(name: string, ok: boolean, detail: string) {
  results.push({ case: name, ok, detail: detail.slice(0, 600) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}: ${detail.slice(0, 200)}`);
}

const work = mkdtempSync(path.join(tmpdir(), "superuse-sessions-"));
// Every session shares one empty policy file, as sessions on one machine do.
const base = { SUPERUSE_POLICY: path.join(work, "policy.json"), SUPERUSE_AUDIT: "off", SUPERUSE_AGENT: undefined, SUPERUSE_APPS: undefined, SUPERUSE_DRIVER: DRIVER };

// What Claude Code 2.1.354 and Codex 0.180.0 write at startup, in their own key order.
const HANDSHAKES = {
  "Claude Code": [
    `{"jsonrpc":"2.0","id":"server-discover-probe-1","method":"server/discover","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"claude-code","title":"Claude Code","version":"2.1.354"},"io.modelcontextprotocol/clientCapabilities":{"roots":{"listChanged":true},"elicitation":{"form":{},"url":{}}}}}}`,
    `{"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{"roots":{"listChanged":true},"elicitation":{"form":{},"url":{}}},"clientInfo":{"name":"claude-code","title":"Claude Code","version":"2.1.354","description":"Anthropic's agentic coding tool"}},"jsonrpc":"2.0","id":0}`,
    `{"jsonrpc":"2.0","method":"notifications/initialized"}`,
    `{"method":"tools/list","jsonrpc":"2.0","id":1}`,
    `{"method":"ping","jsonrpc":"2.0","id":2}`,
  ],
  Codex: [
    `{"jsonrpc":"2.0","id":0,"method":"server/discover","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"codex-mcp-client","title":"Codex","version":"0.180.0"}}}}`,
    `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{"experimental":{"codex/auth-change":{}},"elicitation":{"form":{},"url":{}}},"clientInfo":{"name":"codex-mcp-client","title":"Codex","version":"0.180.0"}}}`,
    `{"jsonrpc":"2.0","method":"notifications/initialized"}`,
    `{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{"_meta":{"progressToken":0}}}`,
    `{"jsonrpc":"2.0","id":3,"method":"ping"}`,
  ],
};
const HANDSHAKE_REPLIES = 4;
const callLine = (id: number, code: string) => JSON.stringify({ method: "tools/call", params: { name: "js", arguments: { code } }, jsonrpc: "2.0", id });
/** The same call in each client's key order. */
const CALLS = {
  "Claude Code": callLine,
  Codex: (id: number, code: string) => JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "js", arguments: { code } } }),
};

/** A connection that writes exact lines, for what McpClient would format its own way. */
function raw(argv: string[], env: NodeJS.ProcessEnv = {}) {
  const [command, ...args] = argv;
  const proc = spawn(command, args, { env: { ...process.env, ...base, ...env }, stdio: ["pipe", "pipe", "inherit"] });
  proc.stdin.on("error", () => {}); // the server may already have exited
  const replies: Message[] = [];
  createInterface({ input: proc.stdout }).on("line", (l) => replies.push(JSON.parse(l) as Message));
  let gone = false;
  const exited = new Promise<void>((r) => proc.on("close", () => { gone = true; r(); })); // "close": its last output has been read
  return {
    pid: proc.pid!,
    write: (...lines: string[]) => proc.stdin.write(lines.map((l) => `${l}\n`).join("")),
    /** Write `text` as it is and close the pipe. */
    async end(text: string) { proc.stdin.end(text); await exited; return replies; },
    /** All replies so far, once there are `n`, the server is gone or 30 s have passed. */
    async replies(n: number) {
      for (const until = Date.now() + 30_000; replies.length < n && !gone && Date.now() < until;) await sleep(20);
      return replies;
    },
    async [Symbol.asyncDispose]() { proc.stdin.end(); await exited; },
  };
}

const session = (elicit: McpOptions["elicit"] = "unsupported", env: McpOptions["env"] = {}) => McpClient.start([LAUNCHER], { env: { ...base, ...env }, elicit });
async function js(c: McpClient, code: string) {
  const { result, ms } = await c.call("js", { code }, 60_000);
  return { text: textOf(result), error: !!result.isError, ms: Math.round(ms) };
}
const textIn = (m: Message | undefined) => textOf((m?.result ?? {}) as ToolResult);
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** This checkout's window drivers running on Windows. */
async function drivers() {
  const exe = DRIVER.replaceAll("/", "\\");
  return Number((await ps(`@(Get-CimInstance Win32_Process -Filter "Name='superuse-driver.exe'" | Where-Object { $_.ExecutablePath -like '*${exe}' -and $_.CommandLine -notlike '*--socket*' }).Count`)).trim());
}

// --- handshake -----------------------------------------------------------------------------------

for (const [client, lines] of Object.entries(HANDSHAKES)) {
  await using launcher = raw([LAUNCHER]);
  await using server = raw([process.execPath, MAIN]);
  launcher.write(...lines);
  server.write(...lines);
  const [got, want] = [await launcher.replies(HANDSHAKE_REPLIES), await server.replies(HANDSHAKE_REPLIES)];
  const differ = want.filter((w, i) => !isDeepStrictEqual(got[i], w)).map((w) => String(w.id));
  check(`handshake: ${client} gets from the launcher what the server would answer`, got.length === HANDSHAKE_REPLIES && want.length === HANDSHAKE_REPLIES && !differ.length, `${got.length} replies, ${want.length} expected; differing ids: ${differ.join(", ") || "none"}`);
  const tree = processTree(launcher.pid);
  check(`handshake: ${client} connected and idle runs no Node`, tree.length === 1 && !isNodeServer(launcher.pid), `${tree.length} process(es), Node: ${isNodeServer(launcher.pid)}`);
}

{
  // Messages neither client sends today. The launcher must leave what it can't be sure of to the server.
  const nested = `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"capabilities":{"experimental":{"x":{"protocolVersion":"1999-01-01"}}},"protocolVersion":"2025-06-18","clientInfo":{"name":"x"}}}`;
  await using launcher = raw([LAUNCHER]);
  await using server = raw([process.execPath, MAIN]);
  for (const c of [launcher, server]) c.write(nested);
  const [got, want] = [await launcher.replies(1), await server.replies(1)];
  check("handshake: a protocolVersion nested elsewhere isn't taken for the client's", isDeepStrictEqual(got, want), JSON.stringify(got[0]?.result).slice(0, 120));

  // The launcher leaves the first to the server, which ignores it, and answers the second.
  for (const [junk, replies] of [[" trailing", 1], [" {trailing}", 2]] as const) {
    await using c = raw([LAUNCHER]);
    c.write(HANDSHAKES.Codex[1] + junk, callLine(5, "return 'alive'"));
    const last = (await c.replies(replies)).at(-1);
    check(`handshake: an initialize with "${junk}" behind it doesn't break the next call`, last?.id === 5 && textIn(last) === "alive", JSON.stringify(last)?.slice(0, 200) ?? "no answer");
  }

  const last = await raw([LAUNCHER]).end(`{"method":"ping","jsonrpc":"2.0","id":9}`);
  check("handshake: a last message without a newline is answered", last.length === 1 && last[0].id === 9, JSON.stringify(last));
}

// --- first call ----------------------------------------------------------------------------------

{
  // Everything a shell could mangle, then enough of it to overflow a pipe buffer.
  const text = `\\n \\\\ $HOME \`id\` $(id) 'q' "d" % %s \t end ` + Array.from({ length: 0x2000 }, (_, i) => String.fromCodePoint(i + 1)).join("") + "漢字 😀 EOF\nEOF\n";
  const digest = "let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return s.length + ':' + h";
  const long = text.repeat(20);
  const expected = [text, long].map((s) => String(new Function("s", digest)(s)));

  // A driver that records what the server sends it, then passes it on to the real one.
  const log = path.join(work, "driver.log"), recorder = path.join(work, "recorder.sh");
  writeFileSync(recorder, `#!/bin/sh\ntee -a '${log}' | '${DRIVER}' "$@"\n`, { mode: 0o755 });

  for (const [size, i] of [["short", 0], ["long", 1]] as const) {
    await using c = raw([LAUNCHER], { SUPERUSE_DRIVER: recorder });
    const [discover, initialize, initialized, list] = HANDSHAKES["Claude Code"];
    // In one write, so what follows the first call is already waiting when Node starts.
    c.write(discover, initialize, initialized, callLine(10, `const s = ${JSON.stringify(i ? long : text)}; ${digest}`), callLine(11, "return s.length"), list);
    const replies = [...await c.replies(5)];
    const byId = (id: number) => replies.filter((r) => r.id === id);
    check(`first call: ${size} code arrives unchanged and is answered once`, byId(10).length === 1 && textIn(byId(10)[0]) === expected[i], `${textIn(byId(10)[0])}, expected ${expected[i]}; ${byId(10).length} answer(s)`);
    check(`first call: messages behind the ${size} one are answered too`, byId(11).length === 1 && textIn(byId(11)[0]) === expected[i].split(":")[0] && byId(1).length === 1, `ids answered: ${replies.map((r) => r.id).join(", ")}`);
    if (i) {
      // The shell exports a variable again if it came in exported, and one variable holds at most 128 KB.
      const shadow = Object.fromEntries(["line", "call", "initialize", "id", "answer", "problem"].map((name) => [name, "x"]));
      await using d = raw([LAUNCHER], shadow);
      d.write(initialize, callLine(10, `const s = ${JSON.stringify(long)}; ${digest}`));
      check("first call: long code survives a client environment that uses the launcher's variable names", textIn((await d.replies(2))[1]) === expected[1], textIn((await d.replies(2))[1]));
      continue;
    }
    c.write(callLine(12, "return (await desktop.windows()).length"));
    await c.replies(6);
    const label = readFileSync(log, "utf8").match(/"session":"([^"]+)"/)?.[1];
    check("first call: the cursor label still names the client", !!label && label === `Claude Code ${agentNumber(c.pid)}`, `label ${label}, number ${agentNumber(c.pid)}`);
  }
}

// --- startup -------------------------------------------------------------------------------------

{
  // A plugin folder as `git clone` leaves it, before scripts/install.sh.
  const plugin = path.join(work, "plugin"), copy = path.join(plugin, "server/run.sh"), deps = path.join(plugin, "server/node_modules");
  cpSync(path.join(REPO, "plugin"), plugin, { recursive: true, filter: (f) => !/node_modules|plugin\/driver/.test(f) });
  /** Connecting has to fail, and say to run install.sh. */
  const refuses = async (name: string, argv: string, env: NodeJS.ProcessEnv = {}) => {
    const said = await McpClient.start([argv], { env: { ...base, ...env } }).then(async (c) => { await c.close(); return "it connected"; }, (e: Error) => e.message);
    check(`startup: ${name} fails at connect and names install.sh`, said.includes("superuse: ") && said.includes("install.sh"), said);
  };
  await refuses("missing dependencies", copy);
  cpSync(path.join(REPO, "plugin/server/node_modules"), deps, { recursive: true });

  await refuses("a missing Node", LAUNCHER, { SUPERUSE_NODE: "/nonexistent/node" });
  const old = path.join(work, "old-node"), damaged = path.join(work, "damaged-node");
  writeFileSync(old, `#!/bin/sh\nexec '${process.execPath}' -e 'Object.defineProperty(process.versions, "node", { value: "22.1.0" }); eval(process.argv[1])' "$2"\n`, { mode: 0o755 });
  writeFileSync(damaged, "not a program", { mode: 0o755 });
  await refuses("a recorded Node that is too old", LAUNCHER, { SUPERUSE_NODE: old });
  await refuses("a recorded Node that can't run", LAUNCHER, { SUPERUSE_NODE: damaged });

  const handshake = path.join(plugin, "server/handshake.txt"), whole = readFileSync(handshake, "utf8");
  for (const [name, text] of [["an empty handshake.txt", ""], ["a handshake.txt without its second line", whole.slice(0, whole.indexOf("\n") + 1)], ["a cut-off handshake.txt", whole.slice(0, -40)]]) {
    writeFileSync(handshake, text);
    await refuses(name, copy);
  }
  writeFileSync(handshake, whole);

  // Each part of the install goes away while a session waits, and comes back.
  const node = path.join(work, "node");
  symlinkSync(process.execPath, node);
  const lock = path.join(deps, ".package-lock.json"); // npm writes it last, so without it an install is unfinished
  for (const [client, call] of Object.entries(CALLS)) {
    for (const [what, file] of [["Node", node], ["node_modules", deps], ["half of node_modules", lock]]) {
      await using c = raw([copy], { SUPERUSE_NODE: node });
      c.write(...HANDSHAKES[client as keyof typeof HANDSHAKES]);
      await c.replies(HANDSHAKE_REPLIES);
      renameSync(file, `${file}.away`);
      c.write(call(20, "return 'too early'"));
      const refused = (await c.replies(5))[4];
      renameSync(`${file}.away`, file);
      if (alive(c.pid)) c.write(call(21, "return 'back'"));
      const back = alive(c.pid) ? (await c.replies(6))[5] : undefined;
      const said = (refused?.error as { message?: string } | undefined)?.message ?? "no answer";
      check(`waiting: ${client} without ${what} gets an error naming install.sh, and the next call works`, refused?.id === 20 && said.includes(path.join(work, "scripts/install.sh")) && back?.id === 21 && textIn(back) === "back", `${said}; then ${back ? textIn(back) : "the server was gone"}`);
    }
  }
}

// --- sessions side by side -----------------------------------------------------------------------

{
  const before = await drivers();
  const idle = await session();
  const [a, b, c, d] = await Promise.all([session("unsupported", { SUPERUSE_CALL_TIMEOUT_MS: "3000" }), session(), session(), session()]);
  const all = { a, b, c, d };
  // All four start Node and a driver at once.
  const first = await Promise.all(Object.entries(all).map(([name, s]) => js(s, `globalThis.me = "${name}"; return (await desktop.windows()).length`)));
  check("variables: four first calls at once all work", first.every((r) => !r.error && /^\d+$/.test(r.text)), first.map((r) => `${r.text} (${r.ms} ms)`).join(", "));
  let names = await Promise.all(Object.values(all).map((s) => js(s, "return me")));
  check("variables: each session sees only its own", names.map((r) => r.text).join() === "a,b,c,d", names.map((r) => r.text).join());
  await a.call("js_reset", {});
  names = await Promise.all(Object.values(all).map((s) => js(s, "return typeof me")));
  check("variables: js_reset clears one session", names.map((r) => r.text).join() === "undefined,string,string,string", names.map((r) => r.text).join());

  const numbers = Object.values(all).map((s) => agentNumber(s.pid));
  check("labels: running sessions hold different numbers", numbers.every((n) => n !== undefined) && new Set(numbers).size === 4, `numbers ${numbers.join(", ")}`);
  check("labels: an idle session holds none and runs no Node", agentNumber(idle.pid) === undefined && !isNodeServer(idle.pid), `number ${agentNumber(idle.pid)}`);

  // a is stuck until its 3 s limit, c burns CPU for 5 s, b works for longer than a's limit; d is asked meanwhile.
  const stuck = js(a, "await new Promise(() => {})"), loop = js(c, "while (true) {}");
  const steady = js(b, "let n = 0; for (let i = 0; i < 20; i++) { await desktop.sleep(300); n++ } return n");
  await sleep(300);
  const quick = await js(d, "return me");
  check("queue: a session answers at once while others are stuck and looping", quick.text === "d" && quick.ms < 1000, `${quick.ms} ms`);
  const [stuckR, loopR, steadyR] = await Promise.all([stuck, loop, steady]);
  check("queue: a timeout and an interrupted loop stay in their own sessions", stuckR.text.includes("timed out") && loopR.text.includes("interrupted") && steadyR.text === "20", `${stuckR.text.slice(0, 60)} | ${loopR.text.slice(0, 40)} | ${steadyR.text}`);

  const running = await drivers();
  process.kill(a.pid, "SIGKILL");
  names = await Promise.all([b, c, d].map((s) => js(s, "return me + ((await desktop.windows()).length > 0)")));
  check("crash: killing one server leaves the others and their variables", names.map((r) => r.text).join() === "btrue,ctrue,dtrue", names.map((r) => r.text).join());

  const next = await session();
  await js(next, "return (await desktop.windows()).length");
  check("labels: a dead session's number goes to the next one", agentNumber(next.pid) === numbers[0], `freed ${numbers[0]}, taken ${agentNumber(next.pid)}`);

  const busy = js(c, "for (;;) await desktop.sleep(300)").catch(() => null);
  await sleep(300);
  c.drop();
  await busy;
  await sleep(1500);
  const left = await drivers();
  check("exit: a client that crashes mid-call takes its server and driver along", !alive(c.pid) && running === before + 4 && left === before + 3, `server alive: ${alive(c.pid)}; drivers ${before} before, ${running} with four sessions, ${left} after one was killed, one replaced and one client crashed`);
  const survivor = await js(b, "return me");
  check("exit: other sessions carry on", survivor.text === "b", survivor.text);

  idle.drop();
  await sleep(300);
  check("exit: an idle session ends with its client", !alive(idle.pid), `alive: ${alive(idle.pid)}`);
  await Promise.all([b, d, next].map((s) => s.close()));
  await sleep(1000);
  const end = await drivers();
  check("exit: no driver is left", end === before, `${end}, ${before} before`);
}

// --- approvals -----------------------------------------------------------------------------------

{
  const [yes, no, mute, other] = await Promise.all([session("accept"), session("decline"), session("unsupported"), session("accept")]);
  const rows = JSON.parse((await js(other, "return await desktop.windows()")).text) as Array<{ app: string; approved?: boolean }>;
  // Some windows (dwm, shell hosts) are gone by the time they are bound: take the first app that binds.
  let app: string | undefined, bound = { text: "no unapproved app on screen", error: true };
  for (const candidate of new Set(rows.filter((r) => r.approved === false).map((r) => r.app))) {
    bound = await js(yes, `return (await desktop.window(${JSON.stringify(candidate)})).app`);
    if (!bound.error) { app = candidate; break; }
  }
  const bind = `return (await desktop.window(${JSON.stringify(app)})).app`;
  const asked = yes.elicitations.length;
  const [declined, refused] = await Promise.all([js(no, bind), js(mute, bind)]);
  check("approvals: the session that asked gets the prompt and the answer", !bound.error && asked > 0 && declined.error && declined.text.includes("declined") && no.elicitations.length === 1, `accepted: ${bound.text}; declined: ${declined.text.slice(0, 80)}; prompts ${asked}/${no.elicitations.length}`);
  check("approvals: a session that can't show prompts isn't covered by another's yes", refused.error && refused.text.includes("can't show an approval prompt"), refused.text);
  const seen = await js(other, `return (await desktop.windows()).filter((r) => r.app === ${JSON.stringify(app)}).every((r) => r.approved === false)`);
  check("approvals: a yes in one session leaves the app unapproved in the others", seen.text === "true" && other.elicitations.length === 0, `still unapproved: ${seen.text}; prompts ${other.elicitations.length}`);
  const own = await js(other, bind);
  check("approvals: a no in one session doesn't refuse another", !own.error && other.elicitations.length === 1 && yes.elicitations.length === asked, `${own.text}; prompts ${other.elicitations.length}`);
  await using preapproved = await session("unsupported", { SUPERUSE_APPS: app });
  const [pre, still] = await Promise.all([js(preapproved, bind), js(mute, bind)]);
  check("approvals: SUPERUSE_APPS counts for its own session only", !pre.error && still.error, `with it: ${pre.text}; without: ${still.text.slice(0, 80)}`);
  await Promise.all([yes, no, mute, other].map((s) => s.close()));
}

rmSync(work, { recursive: true });
const out = path.join(REPO, "bench", "out", `sessions-check-${timestamp()}.json`);
mkdirSync(path.dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(results, null, 2));
const failed = results.filter((r) => !r.ok);
console.log(`${results.length - failed.length}/${results.length} passed; ${out}`);
process.exit(failed.length ? 1 : 0);
