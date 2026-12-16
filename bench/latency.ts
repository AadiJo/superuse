// How long each step of a Superuse call takes, with no model involved.
//
//   node bench/latency.ts [--n 20] [--label main] [--into file.json] [scenario ...]
//   node bench/latency.ts --diff before.json after.json    prints a before/after table, runs nothing
//
// Writes bench/out/latency-<time>-<label>.json. With --into, this run's scenarios are added to
// that artifact instead, so a long set can run a few scenarios at a time on a shared desktop.
//
// Every scenario is one `js` tool call through the real plugin server (plugin/server/run.sh) and
// driver, on fixture windows this script opens and closes: TestPad and MenuPad from bench/apps.
// The time is the round trip the MCP client sees. The server's own trace (SUPERUSE_TRACE) splits
// each call into its driver calls, so the artifact also says which driver tool the time went to.
// It sends input, so run it on an idle desktop. SUPERUSE_DRIVER picks the driver.

import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { McpClient, textOf } from "./mcp-client.ts";
import { editAppendSetup, start } from "./tasks.ts";
import { killTestPad, listWindows, ps, Sampler, timestamp, WIN_TEMP, WSL_TEMP, type Disturbance, type Win } from "./win.ts";

const REPO = path.dirname(import.meta.dirname);
const SERVER = [path.join(REPO, "plugin/server/run.sh")];
const DRIVER = process.env.SUPERUSE_DRIVER ?? path.join(REPO, "plugin/driver/superuse-driver.exe");
const COLD_RUNS = 5;
/** The server re-reads a window until it stops changing for this long after an action
 *  (SETTLE_AFTER_ACTION_MS in plugin/server/desktop.ts). Idle scenarios wait it out first. */
const SETTLE_WINDOW_MS = 2_100;
const CALL_GAP_MS = 1_500;
// Its own exe name, so stopping it never touches a MenuPad another check opened.
const MENUPAD = "MenuPad-latency";

type Scenario = {
  what: string;
  /** js run once, untimed, before the timed runs. */
  setup?: string;
  /** The timed js call; `i` is the run number. */
  code: (i: number) => string;
  /** js run once, untimed, after the timed runs. */
  teardown?: string;
  /** Measure on a window nothing has acted on lately, so reads skip the settle loop. */
  idle?: boolean;
  /** Untimed pause before each run. An agent's calls come seconds apart, and a driver that is
   *  still busy with the last call's window scan answers the next one from a shortcut. */
  gapMs?: number;
  /** The call's output must pass, or the run counts as an error. */
  check?: (text: string, i: number) => boolean;
};

// Globals the fixture setup leaves in the sandbox: tp (TestPad), ed (its text box), mp (MenuPad).
const SCENARIOS: Record<string, Scenario> = {
  windows: {
    what: "desktop.windows()",
    gapMs: CALL_GAP_MS,
    code: () => "return (await desktop.windows()).length",
    check: (t) => Number(t) >= 2,
  },
  window_bind: {
    what: 'desktop.window("TestPad")',
    gapMs: CALL_GAP_MS,
    code: () => 'return (await desktop.window("TestPad")).app',
    check: (t) => t.includes("TestPad"),
  },
  state_small: {
    what: "w.state() on MenuPad",
    idle: true,
    code: () => 'return (await mp.state()).split("\\n")[0]',
    check: (t) => /\(\d+\/\d+ rows/.test(t),
  },
  state_large: {
    what: "w.state() on TestPad's Save As dialog",
    idle: true,
    // The dialog shows up a moment after the menu call returns.
    setup: `await tp.menu("File > Save As...");
globalThis.dlg = null;
for (let k = 0; k < 40 && !dlg; k++) {
  try { globalThis.dlg = await desktop.window({pid: tp.pid, title: "Save As"}); } catch (e) { await desktop.sleep(100); }
}
await dlg.state();`,
    code: () => 'return (await dlg.state()).split("\\n")[0]',
    teardown: 'await dlg.key("escape");',
    check: (t) => Number(t.match(/\((\d+)\/\d+ rows/)?.[1]) >= 50,
  },
  find: {
    what: 'w.find("Text editor")',
    idle: true,
    code: () => 'return await tp.find("Text editor", "Edit")',
    check: (t) => /^\d+$/.test(t),
  },
  wait_for: {
    what: "w.waitFor() on text that is already there",
    idle: true,
    code: () => 'return await tp.waitFor("Text editor")',
    check: (t) => t.includes("Text editor"),
  },
  set_value: {
    what: "w.setValue(N, text)",
    code: (i) => `await tp.setValue(ed, "value ${i}"); return "ok"`,
  },
  click: {
    what: "w.click(N)",
    code: () => 'await tp.click(ed); return "ok"',
  },
  click_pixel: {
    what: "w.click([x, y])",
    setup: "await tp.screenshot();",
    code: () => 'await tp.click([200, 200]); return "ok"',
  },
  key: {
    what: 'w.key("end")',
    code: () => 'await tp.key("end"); return "ok"',
  },
  hotkey: {
    what: 'w.key("ctrl+a")',
    code: () => 'await tp.key("ctrl+a"); return "ok"',
  },
  type: {
    what: 'w.type("abcde")',
    setup: 'await tp.setValue(ed, ""); await tp.click(ed);',
    code: () => 'await tp.type("abcde"); return "ok"',
  },
  state_after_action: {
    what: "w.key() then w.state(): the read waits for the window to settle",
    code: () => 'await tp.key("end"); return (await tp.state()).split("\\n")[0]',
    check: (t) => /\(\d+\/\d+ rows/.test(t),
  },
  finds_after_action: {
    what: "w.key() then three w.find() calls: the window settles once, not once per find",
    code: () => 'await tp.key("end"); return [await tp.find("Text editor", "Edit"), await tp.find("File"), await tp.find("Edit", "MenuItem")].join(",")',
    check: (t) => /^\d+,\d+,\d+$/.test(t),
  },
  batch10: {
    what: "one script with 10 API calls: bind, find, set, click, key, type, hotkey, read, set, wait",
    code: (i) => `const w = await desktop.window("TestPad");
const e = await w.find("Text editor", "Edit");
await w.setValue(e, "alpha");
await w.click(e);
await w.key("ctrl+end");
await w.type(" beta");
await w.key("ctrl+a");
const typed = await w.state({query: "Text editor"});
await w.setValue(e, "done ${i}");
return [typed, await w.waitFor("done ${i}")].join("\\n");`,
    check: (t, i) => t.includes('value="alpha beta"') && t.includes(`value="done ${i}"`),
  },
};

// --- Timing ---

type TraceEntry = { t: number; driver?: string; api?: string; js?: number; ms?: number };

/** The server's SUPERUSE_TRACE file, read a call at a time. */
class Trace {
  readonly file = path.join(mkdtempSync(path.join(tmpdir(), "superuse-latency-")), "trace.jsonl");
  private offset = 0;

  /** The entries the server wrote since the last drain. */
  drain(): TraceEntry[] {
    if (!existsSync(this.file)) return [];
    const all = readFileSync(this.file);
    const fresh = all.subarray(this.offset).toString("utf8");
    this.offset = all.length;
    return fresh.split("\n").filter(Boolean).map((line) => JSON.parse(line) as TraceEntry);
  }
}

type Run = { ms: number; driver: Record<string, number[]>; error: string | null };
type Stats = { p50_ms: number; p95_ms: number; min_ms: number; max_ms: number };
type DriverTool = { calls_per_run: number; p50_ms: number; p95_ms: number };
type Result = Stats & {
  what: string;
  n: number;
  errors: number;
  first_error: string | null;
  /** Time inside driver calls per run, and the rest: the server, the sandbox and its waits. */
  driver_p50_ms: number;
  outside_driver_p50_ms: number;
  driver: Record<string, DriverTool>;
  samples_ms: number[];
};

const round1 = (x: number) => Number(x.toFixed(1));

/** Nearest-rank percentile of `xs`. */
function percentile(xs: number[], p: number): number {
  const sorted = xs.toSorted((a, b) => a - b);
  return sorted.length ? sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)] : NaN;
}

function stats(xs: number[]): Stats {
  return { p50_ms: round1(percentile(xs, 50)), p95_ms: round1(percentile(xs, 95)), min_ms: round1(Math.min(...xs)), max_ms: round1(Math.max(...xs)) };
}

function driverCalls(entries: TraceEntry[]): Record<string, number[]> {
  const out: Record<string, number[]> = {};
  for (const e of entries) if (e.driver) (out[e.driver] ??= []).push(e.ms ?? 0);
  return out;
}

function summarize(what: string, runs: Run[]): Result {
  const ms = runs.map((r) => r.ms);
  const inDriver = runs.map((r) => Object.values(r.driver).flat().reduce((a, b) => a + b, 0));
  const tools = [...new Set(runs.flatMap((r) => Object.keys(r.driver)))].toSorted();
  const failed = runs.filter((r) => r.error);
  return {
    what, n: runs.length, ...stats(ms),
    errors: failed.length,
    first_error: failed[0]?.error ?? null,
    driver_p50_ms: round1(percentile(inDriver, 50)),
    outside_driver_p50_ms: round1(percentile(runs.map((r, k) => r.ms - inDriver[k]), 50)),
    driver: Object.fromEntries(tools.map((tool) => {
      const each = runs.flatMap((r) => r.driver[tool] ?? []);
      return [tool, { calls_per_run: round1(each.length / runs.length), p50_ms: percentile(each, 50), p95_ms: percentile(each, 95) }];
    })),
    samples_ms: ms.map(round1),
  };
}

// --- Fixtures and the server ---

const policy = path.join(mkdtempSync(path.join(tmpdir(), "superuse-")), "policy.json");
writeFileSync(policy, JSON.stringify({ allow: ["TestPad", "MenuPad"], foreground: "deny" }));

function server(trace: Trace) {
  return McpClient.start(SERVER, { env: { SUPERUSE_POLICY: policy, SUPERUSE_AUDIT: "off", SUPERUSE_TRACE: trace.file, SUPERUSE_DRIVER: DRIVER }, elicit: "unsupported" });
}

async function js(c: McpClient, code: string): Promise<{ text: string; error: boolean; ms: number }> {
  const { result, ms } = await c.call("js", { code }, 120_000);
  return { text: textOf(result), error: !!result.isError, ms };
}

async function fixtureJs(c: McpClient, code: string) {
  const r = await js(c, code);
  if (r.error) throw new Error(`fixture step failed: ${r.text.slice(0, 300)}`);
}

/** Build bench/apps/MenuPad.cs into its own exe (when the source is newer) and open one window. */
async function openMenupad(): Promise<Win> {
  const src = path.join(REPO, "bench", "apps", "MenuPad.cs");
  const exe = path.join(WSL_TEMP, `${MENUPAD}.exe`);
  if (!existsSync(exe) || statSync(exe).mtimeMs < statSync(src).mtimeMs) {
    mkdirSync(WSL_TEMP, { recursive: true });
    copyFileSync(src, path.join(WSL_TEMP, `${MENUPAD}.cs`));
    await ps(`Remove-Item '${WIN_TEMP}\\${MENUPAD}.exe' -ErrorAction SilentlyContinue
Add-Type -TypeDefinition (Get-Content -Raw '${WIN_TEMP}\\${MENUPAD}.cs') -OutputAssembly '${WIN_TEMP}\\${MENUPAD}.exe' -OutputType WindowsApplication -ReferencedAssemblies System.Windows.Forms,System.Drawing`, 120_000);
  }
  await start(`${WIN_TEMP}\\${MENUPAD}.exe`, "--title", MENUPAD);
  return fixtureWindow(MENUPAD);
}

async function fixtureWindow(proc: string): Promise<Win> {
  for (let i = 0; i < 40; i++) {
    const w = (await listWindows(true)).find((x) => x.proc === proc && x.title.includes(proc));
    if (w) return w;
    await sleep(250);
  }
  throw new Error(`no ${proc} window`);
}

const closeFixtures = () => Promise.all([killTestPad(), ps(`Stop-Process -Name ${MENUPAD} -Force -ErrorAction SilentlyContinue`)]);

// --- Scenarios ---

/** Server start to the first result, with a driver that isn't running: a new server each run.
 *  `server_ready` ends at the server's initialize reply; `first_call` is the first js call, which
 *  starts the driver. The trace splits that call into the driver's start and its first tool calls. */
async function coldStart(n: number): Promise<Record<string, Result>> {
  const total: Run[] = [], ready: Run[] = [], first: Run[] = [], driverStart: Run[] = [];
  for (let i = 0; i < n; i++) {
    const trace = new Trace();
    const t0 = performance.now();
    await using c = await server(trace);
    const readyMs = performance.now() - t0;
    const r = await js(c, "return (await desktop.windows()).length");
    const entries = trace.drain();
    const driver = driverCalls(entries);
    const error = r.error ? r.text.slice(0, 200) : null;
    const api = entries.find((e) => e.api === "desktop.windows")?.ms ?? NaN;
    const tools = Object.values(driver).flat().reduce((a, b) => a + b, 0);
    total.push({ ms: readyMs + r.ms, driver, error });
    ready.push({ ms: readyMs, driver: {}, error: null });
    first.push({ ms: r.ms, driver, error });
    driverStart.push({ ms: api - tools, driver: {}, error });
  }
  return {
    cold_start: summarize("server start to the first desktop.windows() result, driver not running", total),
    "cold_start.server_ready": summarize("server process start to its initialize reply", ready),
    "cold_start.first_call": summarize("the first js call, which starts the driver", first),
    "cold_start.driver_start": summarize("driver process start and handshake, before its first tool call", driverStart),
  };
}

async function runScenario(c: McpClient, trace: Trace, s: Scenario, n: number): Promise<Result> {
  if (s.setup) await fixtureJs(c, s.setup);
  if (s.idle) await sleep(SETTLE_WINDOW_MS);
  trace.drain();
  const runs: Run[] = [];
  for (let i = 0; i < n; i++) {
    if (s.gapMs) await sleep(s.gapMs);
    const r = await js(c, s.code(i));
    const bad = r.error || (s.check && !s.check(r.text, i));
    runs.push({ ms: r.ms, driver: driverCalls(trace.drain()), error: bad ? r.text.slice(0, 200) : null });
  }
  if (s.teardown) await fixtureJs(c, s.teardown);
  return summarize(s.what, runs);
}

// --- Output ---

type Artifact = {
  label: string;
  driver: { path: string; bytes: number; mtime: string };
  n: number;
  /** How many windows the desktop had: the window list's cost grows with it. */
  desktop_windows: number;
  results: Record<string, Result>;
  /** One entry per invocation that wrote into this artifact. */
  runs: Array<{ when: string; scenarios: string[]; disturbance: Disturbance }>;
};

const cell = (x: number) => (Number.isFinite(x) ? x.toFixed(0) : "n/a").padStart(8);

function printTable(a: Artifact) {
  console.log(`${"scenario".padEnd(26)}${"n".padStart(4)}${"p50 ms".padStart(8)}${"p95 ms".padStart(8)}${"driver".padStart(8)}${"other".padStart(8)}  driver calls per run (p50 ms each)`);
  for (const [name, r] of Object.entries(a.results)) {
    const tools = Object.entries(r.driver).map(([tool, d]) => `${tool} x${d.calls_per_run} (${d.p50_ms})`).join(", ");
    console.log(`${name.padEnd(26)}${String(r.n).padStart(4)}${cell(r.p50_ms)}${cell(r.p95_ms)}${cell(r.driver_p50_ms)}${cell(r.outside_driver_p50_ms)}  ${tools}${r.errors ? `  ERRORS ${r.errors}: ${r.first_error}` : ""}`);
  }
}

/** A Markdown table of two artifacts, for a pull request. */
function printDiff(beforeFile: string, afterFile: string) {
  const [before, after] = [beforeFile, afterFile].map((f) => JSON.parse(readFileSync(f, "utf8")) as Artifact);
  console.log(`| Scenario | ${before.label} p50 | ${before.label} p95 | ${after.label} p50 | ${after.label} p95 | p50 change |`);
  console.log("| --- | ---: | ---: | ---: | ---: | ---: |");
  for (const [name, b] of Object.entries(before.results)) {
    const a = after.results[name];
    if (!a) continue;
    const change = `${(((a.p50_ms - b.p50_ms) / b.p50_ms) * 100).toFixed(0)}%`;
    console.log(`| \`${name}\` | ${b.p50_ms.toFixed(0)} ms | ${b.p95_ms.toFixed(0)} ms | ${a.p50_ms.toFixed(0)} ms | ${a.p95_ms.toFixed(0)} ms | ${change} |`);
  }
}

// --- Main ---

const args = process.argv.slice(2);
const option = (name: string) => {
  const at = args.indexOf(name);
  return at < 0 ? undefined : args.splice(at, 2)[1];
};

if (args[0] === "--diff") {
  printDiff(args[1], args[2]);
} else {
  const n = Number(option("--n") ?? 20);
  const label = option("--label") ?? "run";
  const into = option("--into");
  const names = args.length ? args : ["cold_start", ...Object.keys(SCENARIOS)];
  for (const name of names) if (name !== "cold_start" && !SCENARIOS[name]) throw new Error(`unknown scenario ${name}; scenarios: cold_start, ${Object.keys(SCENARIOS).join(", ")}`);

  await closeFixtures();
  await editAppendSetup(); // TestPad on a scratch file
  const [testpad, menupad] = [await fixtureWindow("TestPad"), await openMenupad()];
  const results: Record<string, Result> = {};
  const sampler = await Sampler.start();
  let desktopWindows = 0;
  try {
    if (names.includes("cold_start")) Object.assign(results, await coldStart(COLD_RUNS));
    const trace = new Trace();
    await using c = await server(trace);
    await fixtureJs(c, `globalThis.tp = await desktop.window({id: ${testpad.hwnd}});
globalThis.ed = await tp.find("Text editor", "Edit");
globalThis.mp = await desktop.window({id: ${menupad.hwnd}});
await mp.state();`);
    desktopWindows = (await listWindows()).length;
    for (const name of names) {
      if (name === "cold_start") continue;
      results[name] = await runScenario(c, trace, SCENARIOS[name], n);
      console.error(`${name}: p50 ${results[name].p50_ms} ms, p95 ${results[name].p95_ms} ms`);
    }
  } finally {
    sampler.stop();
    await closeFixtures();
  }

  const exe = statSync(DRIVER);
  const out = into ?? path.join(REPO, "bench", "out", `latency-${timestamp()}-${label}.json`);
  const earlier = existsSync(out) ? (JSON.parse(readFileSync(out, "utf8")) as Artifact) : undefined;
  const run = { when: new Date().toISOString(), scenarios: names, disturbance: sampler.summary() };
  const artifact: Artifact = {
    label,
    driver: { path: DRIVER, bytes: exe.size, mtime: exe.mtime.toISOString() },
    n, desktop_windows: desktopWindows,
    results: { ...earlier?.results, ...results },
    runs: [...(earlier?.runs ?? []), run],
  };
  mkdirSync(path.dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(artifact, null, 2));
  printTable(artifact);
  console.log("disturbance:", JSON.stringify(run.disturbance));
  console.log("written:", out);
  process.exitCode = Object.values(results).some((r) => r.errors) ? 1 : 0;
}
