// superuse: Windows computer use for Claude, as an MCP server with one sandboxed code-mode tool.
//
//   plugin/server/run.sh                (picks Node 24+, then runs this file; TypeScript runs through type stripping)
//
// Every client session has a process of its own. It starts as run.sh, a small shell that answers the
// handshake, and becomes this server on the first tool call. With --handoff, file descriptor 3 then
// holds two lines: the `initialize` message run.sh already answered (empty if there was none), and
// the message it left for this server. Without it, this file is a complete MCP server by itself.
// An update can replace this file while an older run.sh waits, so keep reading those two lines.
//
// Tools: `js` runs model-written JavaScript against the `desktop` API (sandbox.ts, desktop.ts);
// `js_reset` clears its variables. Approvals for apps and foreground input are asked through MCP
// elicitation when the client supports it (policy.ts). research/08-experiments.md explains the
// design; the plugin README covers setup.
//
// Env: SUPERUSE_DRIVER  path to superuse-driver.exe (default: ../driver/superuse-driver.exe)
//      SUPERUSE_CURSOR      "fast" (default: visible agent cursor, short glide), "animated" or "off"
//      SUPERUSE_APPS, SUPERUSE_FOREGROUND, SUPERUSE_POLICY  see policy.ts;  SUPERUSE_AUDIT  action log path or "off"
//      SUPERUSE_TRACE       file for per-call timings (benchmarks; off by default)
//      SUPERUSE_AGENT       label in the badge under this server's agent cursor, shown as is (about 19
//                           characters fit). Default: the MCP client's name and the lowest number no other
//                           running server holds, e.g. "Claude Code 2" (agent-label.ts)
//      SUPERUSE_ANCHOR      for checks: a desktop session task of their own (desktop-session.ts)

import fs from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { agentLabel } from "./agent-label.ts";
import { browserService, Driver, trace, type CursorMode } from "./driver.ts";
import { Desktop } from "./desktop.ts";
import { SERVER, TOOLS } from "./handshake.ts";
import { Policy, type Ask } from "./policy.ts";
import { Sandbox } from "./sandbox.ts";
import { VERSION } from "./version.ts";

const TEXT_LIMIT = 20_000;
const here = path.dirname(fileURLToPath(import.meta.url));
const DRIVER = process.env.SUPERUSE_DRIVER ?? path.join(here, "..", "driver", "superuse-driver.exe");
const CURSOR = (process.env.SUPERUSE_CURSOR ?? "fast") as CursorMode;

let clientInfo: { name?: unknown; title?: unknown } = {}; // from the client's initialize, for its cursor label

/** What the model should do about a failure the engine words tersely, or "". */
function jsHint(error: string, calls: number): string {
  const name = error.match(/^'([^']+)' is not defined/)?.[1];
  if (!name) return "";
  if (/^(require|process|module|exports|fetch|Buffer|window|document|fs|import)$/.test(name)) {
    return "\nHint: the code runs in a sandbox with desktop, log, console and setTimeout only: no Node or browser APIs.";
  }
  return `\nHint: top-level variables last until the server restarts or js_reset, and this is js call ${calls} since then. If an earlier call set ${name}, set it again (for a window: desktop.window(...)).`;
}

// --- JSON-RPC over stdio, in both directions (we send elicitation requests to the client) ---

type Message = { jsonrpc?: string; id?: number | string; method?: string; params?: Record<string, unknown>; result?: unknown; error?: unknown };
const send = (msg: object) => process.stdout.write(JSON.stringify(msg) + "\n");
const outstanding = new Map<string, (m: Message) => void>(); // our requests to the client, by id
let nextOwnId = 1;
let clientCanElicit = false;
let userWaitMs = 0; // finished prompts
let promptOpenSince: number | null = null; // a prompt the user is looking at right now
/** Time spent on approval prompts, including one still open: the js timeout doesn't count it. */
const userWait = () => userWaitMs + (promptOpenSince === null ? 0 : Date.now() - promptOpenSince);

function requestClient(method: string, params: object): Promise<Message> {
  const id = `superuse-${nextOwnId++}`;
  send({ jsonrpc: "2.0", id, method, params });
  return new Promise((resolve) => outstanding.set(id, resolve));
}

/** Ask the user through MCP elicitation. One boolean field lets them remember the answer. */
const ask: Ask = async (message, rememberLabel) => {
  if (!clientCanElicit) return "unsupported";
  const started = Date.now();
  promptOpenSince = started;
  try {
    const reply = await requestClient("elicitation/create", {
      message,
      requestedSchema: { type: "object", properties: { remember: { type: "boolean", title: rememberLabel, default: false } } },
    });
    const result = (reply.result ?? {}) as { action?: string; content?: { remember?: boolean } };
    if (reply.error || result.action !== "accept") return "no";
    return result.content?.remember ? "always" : "once";
  } finally {
    promptOpenSince = null;
    userWaitMs += Date.now() - started;
  }
};

const policy = new Policy(ask);
const label = () => agentLabel(clientInfo);
// Windows go through this server's own driver. Web pages go through the browser service that every
// server shares.
const desktop = new Desktop(new Driver(DRIVER, CURSOR, label), new Driver(DRIVER, CURSOR, label, browserService(DRIVER)), policy);
/** The API calls the running js call has made, in order, so a timeout can say how far it got. */
let apiCalls: Array<{ method: string; started: number; done: boolean }> = [];
const sandbox = await Sandbox.create(async (method, args) => {
  const entry = { method, started: Date.now(), done: false };
  apiCalls.push(entry);
  try { return await desktop.dispatch(method, args); } finally { entry.done = true; }
}, userWait);
let jsCalls = 0; // since the server started or js_reset
process.on("unhandledRejection", () => {}); // every API promise is tracked by the sandbox; nothing should land here

/** One js call at a time: the sandbox's queue and logs belong to the call that's running. */
let runTail: Promise<unknown> = Promise.resolve();

/** For a js call that hit the time limit: which API calls finished and which one it was waiting
 *  on. Their effects stay, so the model should read the state before it runs the code again. */
function progress(): string {
  const done = new Map<string, number>();
  for (const c of apiCalls) if (c.done) done.set(c.method, (done.get(c.method) ?? 0) + 1);
  const ran = [...done].map(([method, n]) => (n > 1 ? `${method} x${n}` : method)).join(", ");
  const stuck = apiCalls.find((c) => !c.done);
  const waiting = stuck ? `${stuck.method} was still running after ${Math.round((Date.now() - stuck.started) / 1000)} s` : "no API call was running (the code was waiting on something else)";
  return `\nFinished before the limit: ${ran || "nothing"}; ${waiting}. What finished is not undone: read the state before you retry, and split the rest across calls.`;
}

async function runJs(code: string) {
  desktop.beginRun();
  apiCalls = [];
  jsCalls++;
  const started = performance.now();
  const r = await sandbox.run(code);
  trace({ js: Math.round(performance.now() - started), error: !!r.error });
  const out = desktop.out;
  const parts = [...r.logs];
  if (r.hasValue && r.value !== null) parts.push(r.value);
  let error = r.error;
  if (error && /^timed out after \d+s; the API queue was cleared$/.test(error)) error += progress(); // sandbox.ts's own message
  else if (error) error += jsHint(error, jsCalls);
  if (error) parts.push(`Error: ${error}`);
  // An un-awaited failure that the main error already quotes ("never bound: ...") isn't repeated.
  // Each carries the statement it failed at after its first line, so compare first lines.
  const unseen = [...new Set(r.errors)].filter((e) => !error?.includes(e.split("\n")[0]));
  parts.push(...unseen.map((e) => `Error (in a call that wasn't awaited): ${e}`));
  error ??= unseen[0] ?? null;
  parts.push(...[...out.notes].map((n) => `note: ${n}`));
  let text = parts.join("\n") || (out.images.length ? `(${out.images.length} image attached)` : "(no output: return a value or call log())");
  if (text.length > TEXT_LIMIT) text = `${text.slice(0, TEXT_LIMIT)}\n[truncated ${text.length - TEXT_LIMIT} chars; use state({query}) to narrow]`;
  return {
    content: [{ type: "text", text }, ...out.images.map((i) => ({ type: "image", data: i.data, mimeType: i.mimeType }))],
    isError: !!error,
  };
}

/** Remember who the client is and whether it can show prompts, from its `initialize`. */
function meet(msg: Message) {
  const caps = (msg.params?.capabilities ?? {}) as { elicitation?: unknown };
  clientCanElicit = !!caps.elicitation;
  clientInfo = (msg.params?.clientInfo ?? {}) as typeof clientInfo;
}

// run.sh answers these too, from handshake.txt: initialize, tools/list, ping and server/discover.
async function handle(msg: Message) {
  const reply = (result: object) => send({ jsonrpc: "2.0", id: msg.id, result });
  switch (msg.method) {
    case "initialize": {
      meet(msg);
      const version = typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion : "2025-06-18";
      return reply({ protocolVersion: version, serverInfo: { name: "superuse", version: VERSION }, ...SERVER });
    }
    case "tools/list":
      return reply({ tools: TOOLS });
    case "tools/call": {
      const name = msg.params?.name;
      const args = (msg.params?.arguments ?? {}) as { code?: unknown };
      if (name === "js_reset") {
        runTail = runTail.then(() => { sandbox.reset(); jsCalls = 0; });
        await runTail;
        return reply({ content: [{ type: "text", text: "context reset" }] });
      }
      if (name !== "js") return send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: `unknown tool ${String(name)}` } });
      const run = runTail.then(() => runJs(typeof args.code === "string" ? args.code : ""));
      runTail = run.catch(() => {});
      return reply(await run);
    }
    case "ping":
      return reply({});
    default:
      return send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `unknown method ${msg.method}` } });
  }
}

/** The message on a line, or undefined when it isn't JSON. */
function parse(line: string): Message | undefined {
  try { return JSON.parse(line) as Message; } catch { return undefined; }
}

function receive(line: string) {
  const msg = parse(line);
  if (!msg) return;
  if (msg.method === undefined && msg.id !== undefined) { // a reply to one of our requests
    const done = outstanding.get(String(msg.id));
    outstanding.delete(String(msg.id));
    done?.(msg);
    return;
  }
  if (msg.id === undefined) return; // notifications
  handle(msg).catch((e) => send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: e instanceof Error ? e.message : String(e) } }));
}

if (process.argv.includes("--handoff")) {
  const [initialize, pending] = fs.readFileSync(3, "utf8").split("\n");
  const hello = parse(initialize); // run.sh doesn't check that a message is whole JSON
  if (hello) meet(hello);
  receive(pending);
}

createInterface({ input: process.stdin }).on("line", receive).on("close", () => {
  // The client closed stdin: it has exited or crashed, and nothing can be answered any more. A
  // running driver or js call would keep this process alive, still acting on the desktop. Exiting
  // closes the driver's stdin, which ends the driver.
  process.exit(0);
});
