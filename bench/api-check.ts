// End-to-end replay of the `js` calls that failed most in real sessions because of how the page API
// behaved or read, through the real plugin server and driver, on the user's own open browser.
//
//   node bench/api-check.ts [--part pages|keys] [--title Helium] [--server <checkout>/plugin/server/run.sh]
//
// Each case is one pattern models wrote: a ref kept across reads and calls, a lookup that found
// nothing passed straight to click(), a wait that never came true, closing a tab bound again by its
// title, keys sent to a browser window. `was` is what the pattern returned before the fix.
// --server replays the same cases against another checkout, for the before numbers.
//
// The page cases (--part pages) run in tabs this check opens on a page served from here, and close
// them. The last case (--part keys) opens Edge in the benchmark's throwaway profile and sends that
// window one key. Nothing reads or touches the user's tabs. It sends input, so run it under the
// desktop lock; each part takes under two minutes. Writes bench/out/api-check-<time>.json and exits
// 1 on any failure.

import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { McpClient, textOf } from "./mcp-client.ts";
import { FORM_HTML, openFormPage } from "./tasks.ts";
import { killBenchEdge, timestamp } from "./win.ts";

const REPO = path.dirname(import.meta.dirname);
const OUT = path.join(REPO, "bench", "out");
const PORT = 8767;
const MAIN = "Superuse refs test";
const OTHER = "Superuse refs other";
const SLOW = "Superuse slow page";

const { values: flags } = parseArgs({
  options: {
    title: { type: "string", default: "Helium" },
    server: { type: "string", default: path.join(REPO, "plugin/server/run.sh") },
    part: { type: "string" }, // "pages" or "keys"; both when left out
  },
});
const runs = (part: "pages" | "keys") => flags.part === undefined || flags.part === part;

// Counters the page shows as text, so a read proves which clicks arrived. "Rerender" swaps the Next
// button for a new node with the same role and name, as a framework re-render does; "Vanish"
// removes itself.
const MAIN_PAGE = `<!doctype html><meta charset="utf-8"><title>${MAIN}</title>
<h1>Refs test</h1>
<p id="status"></p>
<button id="next">Next</button> <button id="rerender">Rerender</button>
<button class="del">Delete</button> <button class="del">Delete</button> <button id="vanish">Vanish</button>
<label>Answer <input id="answer"></label>
<script>
let next = 0, del = 0;
const $ = (id) => document.getElementById(id);
const show = () => { $("status").textContent = "next: " + next + ", delete: " + del + ", answer: " + $("answer").value; };
const wire = (b) => b.addEventListener("click", () => { next++; show(); });
wire($("next"));
$("rerender").addEventListener("click", () => { const fresh = $("next").cloneNode(true); wire(fresh); $("next").replaceWith(fresh); });
for (const b of document.querySelectorAll(".del")) b.addEventListener("click", () => { del++; show(); });
$("vanish").addEventListener("click", (e) => e.target.remove());
$("answer").addEventListener("input", show);
show();
</script>`;

const OTHER_PAGE = `<!doctype html><meta charset="utf-8"><title>${OTHER}</title>
<h1>Other page</h1>
<p id="status">other next: 0</p>
<button id="next">Next</button>
<script>
let n = 0;
document.getElementById("next").addEventListener("click", () => { document.getElementById("status").textContent = "other next: " + ++n; });
</script>`;

// /slow takes as long to answer as a real site, so a read straight after newTab() always finds its
// tab still loading.
const LOAD_MS = 700;
const pages = createServer((req, res) => {
  const slow = req.url?.startsWith("/slow");
  setTimeout(() => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(slow ? `<!doctype html><title>${SLOW}</title><h1>Slow page</h1>` : req.url?.startsWith("/other") ? OTHER_PAGE : MAIN_PAGE);
  }, slow ? LOAD_MS : 0);
});
const url = (name: string) => `http://127.0.0.1:${PORT}/${name}`;

type Result = { case: string; ok: boolean; was: string; detail: string };
const results: Result[] = [];
function check(name: string, was: string, ok: boolean, detail: string) {
  results.push({ case: name, ok, was, detail: detail.slice(0, 600) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}: ${detail.slice(0, 220).replaceAll("\n", " | ")}`);
}

const session = (apps: string) =>
  McpClient.start([flags.server], { env: { SUPERUSE_AUDIT: "off", SUPERUSE_BROWSERS: "attach", SUPERUSE_APPS: apps }, elicit: "unsupported" });

/** The browser window every session uses, once the first has found one that binds. */
let target: { pid: number; id: number } | undefined;

// The driver refuses a window it can't tell from another of the same size, so with several browser
// windows open the first that binds is the one to use.
const FIND = `const rows = (await desktop.windows()).filter((r) => r.id !== undefined && r.title.includes(${JSON.stringify(flags.title)}));
let failure = new Error("no window titled " + ${JSON.stringify(flags.title)});
for (const row of rows) {
  try { await (await desktop.window({pid: row.pid, id: row.id})).page(); return JSON.stringify({pid: row.pid, id: row.id}); } catch (e) { failure = e }
}
throw failure;`;

// Helpers the cases share, defined in each session's context: the ref of a row in a read, and the
// page's counters.
const HELPERS = String.raw`globalThis.refOf = (text, row) => text.match(new RegExp("\\[(p\\d+:\\d+)\\] " + row))?.[1];
globalThis.status = async (page) => (await page.read({query: "next:"})).match(/(other )?next: [^"\n]*/)?.[0];`;

type Reply = { text: string; error: boolean; ms: number };

/** Run `code` in session `c` with `w` bound to the browser window. */
async function js(c: McpClient, code: string): Promise<Reply> {
  if (!target) {
    const { result } = await c.call("js", { code: FIND }, 120_000);
    if (result.isError) return { text: textOf(result), error: true, ms: 0 };
    target = JSON.parse(textOf(result)) as typeof target;
  }
  const { result, ms } = await c.call("js", { code: `const w = await desktop.window(${JSON.stringify(target)});\n${code}` }, 120_000);
  return { text: textOf(result), error: !!result.isError, ms };
}

/** `code`, returning its error message instead of failing the call. */
const caught = (code: string) => `try { ${code} } catch (e) { return "THREW " + e.message }`;

process.chdir(REPO);
mkdirSync(OUT, { recursive: true });
if (runs("pages")) await pageCases();
if (runs("keys")) await keyCase();

async function pageCases() {
  pages.listen(PORT, "127.0.0.1");
  await once(pages, "listening");
  try {
    await using a = await session("chrome");
    await js(a, HELPERS);
    // The read comes straight after newTab(), while the tab has no document yet.
    let r = await js(a, `globalThis.slow = await (await w.page()).newTab(${JSON.stringify(url("slow"))}); return (await slow.read()).split("\\n")[0]`);
    check("a read right after newTab() waits for the page", "read failed (authorization_host_failed): confirmation provider failed: the live top-level browser origin could not be proven",
      !r.error && r.text.includes(SLOW), r.text);
    // The other cases start from a loaded page, whatever the server under test does about loading.
    r = await js(a, `globalThis.p = await (await w.page()).newTab(${JSON.stringify(url("refs"))}); return "opened"`);
    await sleep(1500);
    check("opens its own test tab", "", !r.error && r.text.includes("opened"), r.text);

    // --- Looking an element up ---
    r = await js(a, `const next = await p.find("Next", "button"); return JSON.stringify({ref: /^p\\d+:\\d+$/.test(next), none: await p.find("No such control", "button")})`);
    check("p.find returns a ref, and null when nothing matches", "not a function: models matched the read text with a regex instead",
      r.text === '{"ref":true,"none":null}', r.text);
    r = await js(a, `await p.click(await p.find("No such control", "button")); return "CLICKED"`);
    check("a find() that found nothing, passed to click(), is named in the error", 'click: expected an element ref from p.read() like "p3:12", got null',
      r.error && r.text.includes('p.find("No such control", "button") found nothing on "Superuse refs test"'), r.text);
    r = await js(a, `const t = await p.read();\nawait p.click(refOf(t, 'button "No such control"'));\nreturn "CLICKED"`);
    check("a regex that matched nothing, passed to click(), says so and where", 'click: expected an element ref from p.read() like "p3:12", got null',
      r.error && r.text.includes("no element to act on (got null)") && r.text.includes("at: await p.click(refOf(t"), r.text);
    r = await js(a, caught(`await p.type(null, "x"); return "TYPED"`));
    check("type(null, text) reports the missing element, not the text", 'type: expected an element ref from p.read() like "p3:12", got "x"',
      r.text.includes("type: no element to act on"), r.text);

    // --- Refs from an earlier read ---
    const STALE = "browser_click failed (browser_ref_stale): ref pN:N is stale: the page navigated or the snapshot was superseded";
    r = await js(a, `globalThis.next = refOf(await p.read(), 'button "Next"'); await p.read({query: "Delete"}); await p.waitFor("Refs test"); await p.click(next); return await status(p)`);
    check("a ref works after a later read and waitFor", STALE, !r.error && r.text.startsWith("next: 1,"), r.text);
    r = await js(a, `await p.click(next); return await status(p)`);
    check("a ref works in a later js call", STALE, !r.error && r.text.startsWith("next: 2,"), r.text);
    r = await js(a, `const again = await w.page(${JSON.stringify(MAIN)}); await again.click(next); return await status(again)`);
    check("a ref works after the tab is bound again by its title", STALE, !r.error && r.text.startsWith("next: 3,"), r.text);
    r = await js(a, `globalThis.answer = refOf(await p.read(), 'textbox "Answer"'); await p.read({query: "Next"}); await p.type(answer, "42", {replace: true}); return await status(p)`);
    check("typing into a ref from an earlier read lands in that field", STALE.replace("click", "type"), !r.error && r.text.endsWith("answer: 42"), r.text);
    r = await js(a, `const t = await p.read(); const n = refOf(t, 'button "Next"'), rerender = refOf(t, 'button "Rerender"'); await p.click(rerender); await p.click(n); return await status(p)`);
    check("a ref works after the page replaced its node, and a note says so", "browser_click failed (browser_ref_stale): the ref's node has no layout box: it left the DOM or is hidden",
      !r.error && r.text.startsWith("next: 4,") && /note: click: the page replaced p\d+:\d+'s element, so this went to the one button "Next" there now/.test(r.text), r.text);

    // --- Refs that can't be found again say what the page has now ---
    r = await js(a, `const dels = [...(await p.read()).matchAll(/\\[(p\\d+:\\d+)\\] button "Delete"/g)].map((m) => m[1]); await p.read({query: "Next"});
  ${caught(`await p.click(dels[0]); return "CLICKED"`)}`);
    const offered = r.text.match(/now: (p\d+:\d+), (p\d+:\d+)\./);
    check("a ref that two elements match now is refused, with both refs", STALE,
      r.text.startsWith("THREW") && r.text.includes("2 elements match it now") && !!offered, r.text);
    r = await js(a, `await p.click(${JSON.stringify(offered?.[1] ?? "")}); return await status(p)`);
    check("one of the refs the refusal named works without another read", "", !r.error && r.text.includes("delete: 1,"), r.text);
    r = await js(a, `const v = await p.find("Vanish", "button"); await p.click(v); ${caught(`await p.click(v); return "CLICKED"`)}`);
    check("a ref whose element left the page says so", "browser_click failed (browser_ref_stale): the ref's node has no layout box: it left the DOM or is hidden",
      r.text.startsWith("THREW") && r.text.includes('(button "Vanish") is no longer on the page'), r.text);
    r = await js(a, caught(`await p.waitFor("text that never shows", 1200); return "FOUND"`));
    check("a waitFor timeout says what the page shows", 'waitFor("...") timed out after 1200 ms',
      r.text.includes("timed out after 1200 ms. The page shows:") && r.text.includes("Refs test") && r.text.includes("Rerender"), r.text);
    r = await js(a, `await p.go(${JSON.stringify(url("other"))}); await p.waitFor("Other page", 15000);
  ${caught(`await p.click(next); return "CLICKED"`)}`);
    const stayed = await js(a, `return await status(p)`);
    check("a ref from another URL is refused, and nothing is clicked", STALE,
      r.text.startsWith("THREW") && r.text.includes(`is from ${url("refs")}, and this tab is now at ${url("other")}`) && stayed.text === "other next: 0", `${r.text} | ${stayed.text}`);

    // --- Tabs ---
    const opened = await js(a, `globalThis.kept = await (await w.page()).newTab(${JSON.stringify(url("refs"))}); return "opened"`);
    await sleep(1500);
    {
      // A second session stands in for the user: it did not open `kept`, so it must not close it.
      await using b = await session("chrome");
      const other = await js(b, `const theirs = await w.page(${JSON.stringify(MAIN)}); ${caught(`await theirs.close(); return "CLOSED"`)}`);
      const alive = await js(a, `return (await kept.read({query: "Refs test"})).split("\\n")[0]`);
      check("a tab another session opened stays open, and the refusal says why", "only tabs opened with newTab() can be closed",
        !opened.error && other.text.includes("wasn't opened with newTab() in this session") && !alive.error && alive.text.includes(MAIN), `${opened.text} | ${other.text} | ${alive.text}`);
    }
    r = await js(a, `const again = await w.page(${JSON.stringify(OTHER)}); await again.close(); await kept.close();
  return (await (await w.page()).tabs()).filter((t) => t.title.startsWith("Superuse refs")).length`);
    check("its own tab closes when bound again by its title", "only tabs opened with newTab() can be closed", !r.error && r.text.trim() === "0", r.text);
    // An action straight after newTab() meets the same loading tab as a read does. On a server that
    // refuses it, the tab would stay open: the cleanup below closes it once it has loaded.
    r = await js(a, `globalThis.quick = await (await w.page()).newTab(${JSON.stringify(url("slow"))}); await quick.close(); return "closed"`);
    check("close() right after newTab() waits for the page", "browser_close_tab failed (protected_resource_scope_invalid): the live top-level browser origin could not be proven",
      !r.error && r.text.includes("closed"), r.text);
    await sleep(1500);
    // Whatever a failed case left open closes through the handle that opened it.
    r = await js(a, `for (const page of [globalThis.slow, globalThis.p, globalThis.kept, globalThis.quick]) { try { await page.close() } catch (e) {} }
return (await (await w.page()).tabs()).filter((t) => t.title.startsWith("Superuse ") && t.title !== "Superuse soak").length`);
    check("leaves none of its tabs open", "", !r.error && r.text.trim() === "0", r.text);
  } finally {
    pages.close();
    pages.closeAllConnections();
  }
}

// Keys sent to a browser window: the refusal has to send the model to the page API. The window is
// Edge in the benchmark's throwaway profile, so the key goes to nothing of the user's.
async function keyCase() {
  try {
    await openFormPage("api-check", FORM_HTML);
    await using c = await session("msedge");
    // Edge can take longer to show its window than openFormPage waits.
    const { result } = await c.call("js", { code: `let w = null;
for (let i = 0; i < 40 && !w; i++) { try { w = await desktop.window({title: "Signup form"}) } catch (e) { await desktop.sleep(300) } }
if (!w) return "the test Edge window did not open";
${caught(`await w.key("ctrl+l"); return "SENT"`)}` }, 120_000);
    const text = textOf(result);
    check("keys refused on a browser window point at w.page() and p.go(url)", "the hint named p.type() and p.key() only; models went on to type the URL in the address bar",
      text.includes("Background delivery is not available") && text.includes("await w.page()") && text.includes("p.go(url) or p.newTab(url)"), text);
  } finally {
    await killBenchEdge();
  }
}

const out = path.join(OUT, `api-check-${timestamp()}.json`);
const failed = results.filter((r) => !r.ok);
writeFileSync(out, JSON.stringify({ server: flags.server, passed: results.length - failed.length, of: results.length, results }, null, 2));
console.log(`${results.length - failed.length}/${results.length} passed; ${out}`);
process.exitCode = failed.length ? 1 : 0;
