// End-to-end checks of attaching to the user's own open browser, through real plugin servers and
// the real driver.
//
//   node bench/browser-attach.ts [--title Helium]
//   node bench/browser-attach.ts --soak 12 [--batch name] [--title Helium]
//
// The browser shows "Allow remote debugging?" for every new DevTools connection, and the driver
// answers it. The plugin's servers send page calls through one shared browser service, which keeps
// the connection, so the browser asks once and not once per session.
//
// Without --soak the run starts with no service, then checks, in order:
//   - session A binds the browser window: the one prompt
//   - session B binds it: no prompt, and the foreground stays put
//   - A exits, B binds again: no prompt
//   - session C starts and binds: no prompt
//   - the driver ends B's idle session, B binds again: no prompt
//   - B exits: the service exits by itself
// The driver's session idle timeout (5 minutes) and the service's exit-when-unused time are
// shortened to 5 seconds for it. Every open browser window is bound each time, so a browser with
// several windows also checks that each one binds. Only tab counts are read, never a page or a
// title. Writes bench/out/browser-attach-<time>.json.
//
// --soak repeats the real lifecycle that many times and counts what a person would have had to do.
// Cycles rotate through three kinds:
//   cold      the service is stopped, then a fresh server attaches: one prompt, answered by the driver
//   warm      a fresh server attaches while the service is running: no prompt
//   parallel  the service is stopped, then three fresh servers attach at the same moment: one prompt
// Every server opens a background tab on a page this run serves, reads it, types, clicks and
// presses a key in it, closes it and exits. The page calls must leave the foreground window and the
// real cursor where they were. A cycle fails on an attach failure, a wrong prompt count, a prompt
// left open (that one needs a person), or a page call that moved the foreground. Cycles append to
// bench/out/browser-soak-<batch>.json, so a long soak runs as several short ones that each hold the
// desktop for a couple of minutes.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { createServer } from "node:http";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { closeTestTabs, driverCalls, EXE, foregroundAwayMs, OUT, PromptWatch, promptSummary, REPO, SERVICE, serviceCost, services, session, type Session } from "./browser-watch.ts";
import { textOf } from "./mcp-client.ts";
import { listWindows, ps, Sampler, timestamp, WIN_TYPES } from "./win.ts";

const SHORT_S = 5;
const IDLE_WAIT_MS = (SHORT_S + 30 + 10) * 1000; // the session timeout, one sweep period, and slack
const SHORT_TIMEOUTS = { CUA_DRIVER_RS_SESSION_IDLE_TTL_SECS: String(SHORT_S), SUPERUSE_DRIVER_EXIT_UNUSED_SECS: String(SHORT_S) };

const { values: flags } = parseArgs({ options: { title: { type: "string", default: "Helium" }, soak: { type: "string" }, batch: { type: "string" } } });

const isPrompt = (title: string) => title.toLowerCase().includes("remote debugging");

type Result = { case: string; ok: boolean; detail: string };
const results: Result[] = [];
function check(name: string, ok: boolean, detail: string) {
  results.push({ case: name, ok, detail: detail.slice(0, 400) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}: ${detail.slice(0, 200)}`);
}

// --- the sharing check ---

// Bind every browser window and count the tabs each reaches. The driver refuses a window it can't
// tell from another of the same size (browser_binding_ambiguous); any other refusal is a failure.
const BIND = `const rows = (await desktop.windows()).filter((r) => r.id !== undefined && r.title.includes(${JSON.stringify(flags.title)}));
const out = { windows: rows.length, tabs: [], ambiguous: 0, failures: [] };
for (const row of rows) {
  try { out.tabs.push((await (await (await desktop.window({pid: row.pid, id: row.id})).page()).tabs()).length); }
  catch (e) { if (/browser_binding_ambiguous/.test(e.message)) out.ambiguous++; else out.failures.push(e.message.split("\\n")[0].slice(0, 160)); }
}
return JSON.stringify(out);`;
type Bound = { windows: number; tabs: number[]; ambiguous: number; failures: string[] };

/** Bind each browser window's page, under the prompt watch and desktop sampler. */
async function bind(s: Session, watch: PromptWatch) {
  const sampler = await Sampler.start();
  const [mark, callsBefore] = [watch.mark(), driverCalls(s.trace).length];
  const { result, ms } = await s.client.call("js", { code: BIND }, 120_000);
  await sleep(300); // a prompt that opened at the very end still gets seen
  sampler.stop();
  const calls = driverCalls(s.trace).slice(callsBefore);
  const text = textOf(result);
  const bound: Bound = result.isError ? { windows: 0, tabs: [], ambiguous: 0, failures: [text.slice(0, 200)] } : JSON.parse(text) as Bound;
  return {
    session: s.name, ...bound, ms: Math.round(ms),
    // Bound at least one window, and refused none for a reason other than ambiguity.
    ok: bound.tabs.length > 0 && bound.failures.length === 0,
    prompts: watch.prompts.length - mark,
    attaches: calls.filter((x) => x.driver === "browser_prepare").map((x) => ({ ms: x.ms, ok: x.ok })),
    calls: calls.map((x) => `${x.driver}:${x.ok ? "ok" : "refused"}`),
    foreground_changes: sampler.summary().foreground_changes ?? 0,
  };
}
type Bind = Awaited<ReturnType<typeof bind>>;
const describe = (b: Bind) => `${b.tabs.length} of ${b.windows} window(s) bound${b.ambiguous ? `, ${b.ambiguous} ambiguous` : ""}${b.failures.length ? `, failed: ${b.failures.join(" | ")}` : ""}; ${b.prompts} prompt(s); attach ${b.attaches.map((a) => `${a.ms} ms`).join(", ") || "not needed"}; ${b.foreground_changes} foreground change(s)`;
const quiet = (b: Bind) => b.ok && b.prompts === 0 && b.foreground_changes === 0;

async function sharingCheck(watch: PromptWatch) {
  const binds: Bind[] = [];
  const start = (name: string) => session(name, "chrome", SHORT_TIMEOUTS);
  const a = await start("a");
  const b = await start("b");
  try {
    binds.push(await bind(a, watch));
    check("session A binds, and the browser asks once", binds[0].ok && binds[0].prompts === 1, describe(binds[0]));
    check("one browser service is running", (await services()) === 1, `${await services()} service(s) on ${SERVICE}`);

    binds.push(await bind(b, watch));
    check("session B binds without a prompt", quiet(binds[1]), describe(binds[1]));
    check("still one browser service", (await services()) === 1, `${await services()} service(s)`);

    await a.client.close();
    binds.push(await bind(b, watch));
    check("after A exits, B binds without a prompt", quiet(binds[2]), describe(binds[2]));

    // A new session gets the cursor label A held. The service must still take it.
    {
      const c = await start("c");
      try {
        binds.push(await bind(c, watch));
        check("a session started after A exited binds without a prompt", quiet(binds[3]), describe(binds[3]));
      } finally {
        await c.client.close();
      }
    }

    console.log(`waiting ${IDLE_WAIT_MS / 1000}s for the driver to end B's idle session`);
    await sleep(IDLE_WAIT_MS);
    binds.push(await bind(b, watch));
    check("the driver ended B's idle session in between", binds[4].calls.includes("start_session:ok"), binds[4].calls.join(" > "));
    check("after its session ended, B binds without a prompt", quiet(binds[4]), describe(binds[4]));
  } finally {
    await a.client.close();
    await b.client.close();
  }
  let left = await services();
  for (const end = Date.now() + (SHORT_S + 10) * 1000; left > 0 && Date.now() < end; left = await services()) await sleep(1000);
  check("with no session left, the service exits", left === 0, `${left} service(s) running`);
  return binds;
}

// --- the soak ---

const SOAK_TITLE = "Superuse soak";
// A field, a button and a log line that shows what the page received, over 150 paragraphs of
// filler, so a read is about 19,000 characters.
const SOAK_PAGE = `<!doctype html><title>${SOAK_TITLE}</title>
<label>Name <input id="name" aria-label="Name"></label> <button id="go">Go</button>
<p id="log">clicks=0 enter=0 name=</p>
${Array.from({ length: 150 }, (_, i) => `<p>Paragraph ${i + 1}. ${"The quick brown fox jumps over the lazy dog. ".repeat(2)}End of paragraph ${i + 1}.</p>`).join("\n")}
<script>
let clicks = 0, enter = 0;
const name = document.getElementById("name");
const show = () => { document.getElementById("log").textContent = "clicks=" + clicks + " enter=" + enter + " name=" + name.value; };
document.getElementById("go").addEventListener("click", () => { clicks++; show(); });
name.addEventListener("input", show);
name.addEventListener("keydown", (e) => { if (e.key === "Enter") { enter++; show(); } });
</script>`;

// Bind the browser, open the test page in a background tab and read it. The driver opens a new tab
// in the browser window its user activated last and refuses any other, so the first window that
// takes the tab is the one to use.
const openCode = (url: string) => `const rows = (await desktop.windows()).filter((r) => r.id !== undefined && r.title.includes(${JSON.stringify(flags.title)}));
let failure = new Error("no browser window matches");
for (const row of rows) {
  try {
    const w = await desktop.window({pid: row.pid, id: row.id});
    const t0 = Date.now();
    const page = await w.page();
    const attach_ms = Date.now() - t0;
    globalThis.p = await page.newTab(${JSON.stringify(url)});
    const t1 = Date.now();
    const text = await p.read();
    return JSON.stringify({ attach_ms, read_ms: Date.now() - t1, read_chars: text.length });
  } catch (e) { failure = e; }
}
throw failure;`;
type Opened = { attach_ms: number; read_ms: number; read_chars: number };

// Click, type and press a key in that background tab, and report the page's own log line.
const ACT = String.raw`const ref = async (query, pattern) => (await p.read({query})).match(pattern)[1];
await p.click(await ref("Go", /\[(p\d+:\d+)\] button "Go"/));
await p.type(await ref("Name", /\[(p\d+:\d+)\] textbox "Name"/), "ada");
await p.key("Enter");
return (await p.read({query: "clicks="})).match(/clicks=\d+ enter=\d+ name=\w*/)[0];`;
const ACTED = "clicks=1 enter=1 name=ada";

const KINDS = ["cold", "warm", "parallel"] as const;
type Kind = (typeof KINDS)[number];

/** One server's part of a cycle after the attach: the page calls, then closing its tab. */
async function act(s: Session) {
  const acted = await s.client.call("js", { code: ACT }, 60_000);
  const closed = await s.client.call("js", { code: "await p.close(); return 'closed'" }, 60_000);
  const log = textOf(acted.result).split("\n")[0].slice(0, 160);
  return { ok: !acted.result.isError && log === ACTED && !closed.result.isError, log, ms: Math.round(acted.ms) };
}

async function cycle(n: number, kind: Kind, url: string, watch: PromptWatch) {
  if (kind !== "warm") await services(true);
  const sessions = await Promise.all((kind === "parallel" ? ["a", "b", "c"] : ["a"]).map((s) => session(`soak-${n}-${s}`, "chrome")));
  try {
    // Attach, open the tab and read it, under the prompt watch.
    const mark = watch.mark();
    const attachSampler = await Sampler.start(20);
    const opens = await Promise.all(sessions.map(async (s) => {
      const { result, ms } = await s.client.call("js", { code: openCode(url) }, 120_000);
      const text = textOf(result);
      // Every driver call the server made for this, with its time: where an attach spends it.
      const calls = driverCalls(s.trace);
      const timing = { ms: Math.round(ms), prepare_ms: calls.filter((c) => c.driver === "browser_prepare").map((c) => c.ms), calls: calls.map((c) => `${c.driver} ${c.ms}`) };
      return result.isError
        ? { ok: false as const, error: text.split("\n")[0].slice(0, 200), ...timing }
        : { ok: true as const, ...(JSON.parse(text) as Opened), ...timing };
    }));
    await sleep(300); // a prompt that opened at the very end still gets seen
    attachSampler.stop();
    const prompts = promptSummary(watch.prompts.slice(mark));

    // The page calls, under a sampler of their own: they must not move the foreground or the cursor.
    const actSampler = await Sampler.start(20);
    const acts = await Promise.all(sessions.map((s, i) => (opens[i].ok ? act(s) : { ok: false, log: "not attached", ms: 0 })));
    actSampler.stop();
    const quiet = actSampler.summary();

    const expected = kind === "warm" ? 0 : 1;
    const checks = {
      attached: opens.every((o) => o.ok),
      prompts_as_expected: prompts.shown === expected,
      no_prompt_left_open: prompts.left_open === 0,
      page_calls_worked: acts.every((a) => a.ok),
      page_calls_kept_foreground: quiet.foreground_changes === 0 && quiet.foreground_restored === true,
      page_calls_kept_cursor: quiet.cursor_max_displacement_px === 0,
    };
    return {
      n, kind, ok: Object.values(checks).every(Boolean), checks, opens, prompts, expected_prompts: expected,
      attach_foreground_away_ms: foregroundAwayMs(attachSampler), acts,
      page_calls: { foreground_changes: quiet.foreground_changes ?? 0, cursor_px: quiet.cursor_max_displacement_px ?? 0, samples: quiet.samples },
    };
  } finally {
    for (const s of sessions) await s.client.close();
  }
}
type Cycle = Awaited<ReturnType<typeof cycle>>;

const median = (xs: number[]) => (xs.length ? xs.toSorted((a, b) => a - b)[Math.floor(xs.length / 2)] : null);

/** Totals over every cycle of a batch: what the soak is for. */
function soakSummary(cycles: Cycle[]) {
  const opens = cycles.flatMap((c) => c.opens);
  const attached = opens.flatMap((o) => (o.ok ? [o] : []));
  const prepares = opens.flatMap((o) => o.prepare_ms);
  const shown = cycles.reduce((n, c) => n + c.prompts.shown, 0);
  const leftOpen = cycles.reduce((n, c) => n + c.prompts.left_open, 0);
  return {
    cycles: cycles.length, failed_cycles: cycles.filter((c) => !c.ok).map((c) => c.n),
    attaches: opens.length, attach_failures: opens.length - attached.length,
    prompts_shown: shown, prompts_answered_by_driver: shown - leftOpen, prompts_that_needed_a_person: leftOpen,
    prompt_open_ms: { median: median(cycles.flatMap((c) => c.prompts.open_ms)), max: Math.max(0, ...cycles.flatMap((c) => c.prompts.open_ms)) },
    // w.page() as the model's code sees it, split by whether the browser had to ask.
    attach_ms_with_prompt: { median: median(cycles.filter((c) => c.kind === "cold").flatMap((c) => c.opens.flatMap((o) => (o.ok ? [o.attach_ms] : [])))) },
    attach_ms_without_prompt: { median: median(cycles.filter((c) => c.kind === "warm").flatMap((c) => c.opens.flatMap((o) => (o.ok ? [o.attach_ms] : [])))) },
    browser_prepare_ms: { median: median(prepares), max: Math.max(0, ...prepares) },
    read_ms: { median: median(attached.map((o) => o.read_ms)), chars: median(attached.map((o) => o.read_chars)) },
    page_call_foreground_changes: cycles.reduce((n, c) => n + c.page_calls.foreground_changes, 0),
    page_call_cursor_px: Math.max(0, ...cycles.map((c) => c.page_calls.cursor_px)),
  };
}

async function soak(count: number, watch: PromptWatch) {
  const file = path.join(OUT, `browser-soak-${flags.batch ?? timestamp()}.json`);
  const cycles: Cycle[] = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { cycles: Cycle[] }).cycles : [];
  const server = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(SOAK_PAGE);
  });
  server.listen(0, "127.0.0.1"); // any free port: the browser on Windows reaches WSL's loopback
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("the test page server has no port");
  const url = `http://127.0.0.1:${address.port}/soak.html`;
  try {
    for (let i = 0; i < count; i++) {
      const n = cycles.length + 1;
      const c = await cycle(n, KINDS[(n - 1) % KINDS.length], url, watch);
      cycles.push(c);
      const failed = Object.entries(c.checks).filter(([, ok]) => !ok).map(([k]) => k);
      check(`cycle ${n} (${c.kind})`, c.ok, `${failed.length ? `FAILED ${failed.join(", ")}; ` : ""}attach ${c.opens.map((o) => (o.ok ? `${o.attach_ms} ms` : o.error)).join(" | ")}; ${c.prompts.shown} prompt(s) open ${c.prompts.open_ms.join(", ") || "-"} ms; read ${c.opens.map((o) => (o.ok ? o.read_ms : "-")).join(" | ")} ms; page calls ${c.page_calls.foreground_changes} foreground change(s)`);
      writeFileSync(file, JSON.stringify({ driver: EXE, title: flags.title, summary: soakSummary(cycles), cycles }, null, 2));
    }
    // What keeping the connection costs: the service with no session left, then 20 seconds later.
    const before = await serviceCost();
    await sleep(20_000);
    const after = await serviceCost();
    if (before && after) {
      const idle = { working_set_mb: after.working_set_mb, cpu_s_in_20s_idle: Number((after.cpu_s - before.cpu_s).toFixed(2)) };
      console.log(`the service while idle: ${JSON.stringify(idle)}`);
      writeFileSync(file, JSON.stringify({ driver: EXE, title: flags.title, summary: soakSummary(cycles), idle_service: idle, cycles }, null, 2));
    }
  } finally {
    server.close();
    server.closeAllConnections();
    const closed = await closeTestTabs(flags.title, SOAK_TITLE);
    check("no test tab is left open", closed === 0, `${closed} closed`);
  }
  const summary = soakSummary(cycles);
  console.log(JSON.stringify(summary));
  check(`the batch so far: ${summary.cycles} cycle(s)`, summary.failed_cycles.length === 0 && summary.attach_failures === 0 && summary.prompts_that_needed_a_person === 0,
    `${summary.attach_failures} attach failure(s) in ${summary.attaches}; ${summary.prompts_shown} prompt(s), ${summary.prompts_that_needed_a_person} needed a person`);
  return file;
}

// --- run ---

process.chdir(REPO);
mkdirSync(OUT, { recursive: true });
const stopped = await services(true);
if (stopped) console.log(`stopped ${stopped} browser service(s) left from an earlier run`);
const watch = await PromptWatch.start();
let artifact: string;
try {
  if (flags.soak !== undefined) {
    artifact = await soak(Number(flags.soak), watch);
  } else {
    const binds = await sharingCheck(watch);
    artifact = path.join(OUT, `browser-attach-${timestamp()}.json`);
    writeFileSync(artifact, JSON.stringify({ driver: EXE, service: SERVICE, shortened_timeouts_s: SHORT_S, binds, results }, null, 2));
  }
} finally {
  watch.stop();
  await services(true);
}

// A prompt nobody answered denies on WM_CLOSE.
const leftover = (await listWindows(true)).filter((w) => w.proc === "chrome" && isPrompt(w.title));
if (leftover.length) await ps(WIN_TYPES + leftover.map((w) => `[void][SuperuseW]::PostMessage([IntPtr]${w.hwnd},0x0010,[IntPtr]::Zero,[IntPtr]::Zero)\n`).join(""));
check("no prompt is left open", leftover.length === 0, `${leftover.length} left`);

console.log(artifact);
process.exitCode = results.every((r) => r.ok) ? 0 : 1;
