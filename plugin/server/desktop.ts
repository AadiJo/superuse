// Host side of the `desktop` API. Model code runs in the QuickJS sandbox (sandbox.ts); every API call
// there reaches Desktop.dispatch as a method name plus JSON arguments. Nothing in here is reachable
// from model code except through dispatch, which validates every argument.
//
// Calls arrive one at a time in the order the model wrote them (the sandbox queues them), so
// implementations here may call each other freely without re-queueing.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sleep, trace, type Args, type BrowserTab, type Driver, type DriverResult, type DriverWindow, type Image } from "./driver.ts";
import { appOf, type App, type Policy } from "./policy.ts";

const SHOT_MAX = 1200; // long edge; inside Claude's no-rescale box for common window shapes
const SEARCH_MAX = 5_000; // the driver's walk budget for a query read (uia::DEFAULT_MAX_TOTAL_ELEMENTS), against 250 otherwise
const SETTLE_AFTER_ACTION_MS = 2_000; // reads this soon after an action wait for the tree to stop changing
const SETTLE_CAP_MS = 1_500;
const SETTLE_POLL_MS = 100;
const PAINT_AFTER_ACTION_MS = 250; // a screenshot is taken no sooner than this after an action, so the app has painted
const SLEEP_CAP_MS = 300;
const AUDIT = process.env.SUPERUSE_AUDIT ?? path.join(os.homedir(), ".local", "state", "superuse", "actions.jsonl");

type StateOpts = { query?: string; max?: number; diff?: boolean; screenshot?: boolean };
type InputOpts = { foreground?: boolean };
type ClickOpts = InputOpts & { double?: boolean; right?: boolean };
type WindowQuery = string | { pid?: number; id?: number; title?: string; app?: string };
type WindowInfo = { pid: number; id: number; app: string; title: string; minimized?: true };
type PageInfo = { title: string; url: string };

/** What one `js` call shows the model besides its logs and return value. */
export type RunOutput = { images: Image[]; notes: Set<string> };

// --- Argument checks: everything below arrives from model code as JSON ---

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

function str(x: unknown, what: string): string {
  if (typeof x !== "string") throw new Error(`${what}: expected a string, got ${JSON.stringify(x)}`);
  return x;
}
const optStr = (x: unknown, what: string) => (x == null ? undefined : str(x, what));
function optNum(x: unknown, what: string): number | undefined {
  if (x == null) return undefined;
  if (typeof x !== "number" || !Number.isFinite(x)) throw new Error(`${what}: expected a number, got ${JSON.stringify(x)}`);
  return x;
}
const flag = (o: Record<string, unknown>, k: string) => o[k] === true;

/** An element number from state()/find(). null usually means an un-awaited find() found nothing. */
function elem(x: unknown, what: string): number {
  if (typeof x === "number" && Number.isInteger(x) && x >= 0) return x;
  if (x == null) throw new Error(`${what}: no element (find() returned null; check the text, or read state() to pick a row)`);
  throw new Error(`${what}: expected an element number from state() or find(), got ${JSON.stringify(x)}`);
}

function point(x: unknown, what: string): [number, number] {
  if (Array.isArray(x) && x.length === 2 && x.every((n) => typeof n === "number" && Number.isFinite(n))) return [x[0], x[1]];
  throw new Error(`${what}: expected [x, y] pixels in the latest screenshot, got ${JSON.stringify(x)}`);
}

function stateOpts(x: unknown): StateOpts {
  if (x == null) return {};
  if (!isObj(x)) throw new Error("state: options must be an object like {query: \"Save\"}");
  return { query: optStr(x.query, "state query"), max: optNum(x.max, "state max"), diff: flag(x, "diff"), screenshot: flag(x, "screenshot") };
}

const isRef = (x: unknown): x is string => typeof x === "string" && /^p\d+:\d+$/.test(x);

/** A page element ref from p.read() or p.find(), like "p3:12". null passes through to the page
 *  method, which knows whether a find() just came back empty and says so (Page.need). */
function ref(x: unknown, what: string): string | null {
  if (x == null) return null;
  if (isRef(x)) return x;
  throw new Error(`${what}: expected an element ref from p.read() or p.find() like "p3:12", got ${JSON.stringify(x)}`);
}

function webUrl(x: unknown, what: string): string {
  const u = str(x, what);
  if (!/^(https?:\/\/|about:)/i.test(u)) throw new Error(`${what}: only http, https and about URLs, got ${JSON.stringify(u)}`);
  return u;
}

function pageReadOpts(x: unknown): { query?: string; screenshot?: boolean } {
  if (x == null) return {};
  if (!isObj(x)) throw new Error("read: options must be an object like {query: \"Sign in\"}");
  return { query: optStr(x.query, "read query"), screenshot: flag(x, "screenshot") };
}

const inputOpts = (x: unknown): InputOpts => (isObj(x) ? { foreground: flag(x, "foreground") } : {});
const clickOpts = (x: unknown): ClickOpts => (isObj(x) ? { foreground: flag(x, "foreground"), double: flag(x, "double"), right: flag(x, "right") } : {});

function windowQuery(x: unknown): WindowQuery {
  if (typeof x === "string") return x;
  if (isObj(x)) return { pid: optNum(x.pid, "pid"), id: optNum(x.id, "id"), title: optStr(x.title, "title"), app: optStr(x.app, "app") };
  throw new Error(`expected a window name or {pid, id, title, app}, got ${JSON.stringify(x)}`);
}

/** Driver refusals the model can recover from, and what to do next. Nothing was sent in any of them. */
const HINTS: Array<[RegExp, string]> = [
  [/window_target_mismatch|window_target_not_found/, "This window closed or changed. Bind it again with desktop.window(...) and read state() before acting."],
  [/target_not_at_point/, "Another window covers that point, so nothing was sent. Act by element number instead, or ask the user to uncover the window."],
  [/background_unavailable[\s\S]*Chrome_WidgetWin|Chrome_WidgetWin[\s\S]*background_unavailable|Background delivery is not available for target window class 'Chrome_WidgetWin/, "This is a Chromium window: a browser, or an app built on one. In a browser, do everything inside the tab through `const p = await w.page()`: p.find(), p.click(ref), p.type() and p.key() run in the background, and p.go(url) or p.newTab(url) opens a URL without the address bar. For the browser's own buttons and shortcuts, or in an app, use setValue()/select() on fields, or retry this one action with {foreground: true}."],
  [/background_unavailable|delivery_mode:"foreground"/, "setValue()/select() work in the background for text boxes and combo boxes. Otherwise retry this one action with {foreground: true}, which briefly takes focus and the real cursor (the user may be asked first)."],
];

function fail(r: DriverResult, what: string): never {
  let msg = r.text.slice(0, 600);
  const hint = HINTS.find(([re]) => re.test(r.text));
  if (hint) msg += `\nHint: ${hint[1]}`;
  throw new Error(`${what} failed: ${msg}`);
}

/** Refusals that pass by themselves. A tab that is still loading has no document, so the driver
 *  can't prove which site it is on, and refuses every read and action there before it sends
 *  anything: the first call after newTab(), go() or a click that navigates. A read racing a
 *  re-render can also lose its frame. Page calls wait these out for up to LOADING_WAIT_MS. */
const NO_DOCUMENT = /live top-level browser (origin|document)/i;
const LOST_FRAME = /frameId is not found/i;
const LOADING_WAIT_MS = 5_000;

const refusalText = (r: DriverResult) => r.data.refusal?.message ?? r.data.error?.hint ?? r.text;
const refused = (r: DriverResult) => r.data.status === "refused" || r.data.effect === "refused";

/** Call a browser tool, and again every 250 ms while it is refused for a reason in `passing`. */
async function settled(send: () => Promise<DriverResult>, passing: RegExp[], until: number): Promise<DriverResult> {
  let r = await send();
  while (refused(r) && passing.some((re) => re.test(refusalText(r))) && Date.now() < until) {
    await sleep(250);
    r = await send();
  }
  return r;
}

/** A browser read or action the driver refused, with its code, e.g. "browser_ref_stale". */
class BrowserRefusal extends Error {
  readonly code: string;
  constructor(code: string, message: string) { super(message); this.code = code; }
}

/** Browser reads refuse with {status: "refused", refusal: {code, message}}; browser actions with the
 *  action envelope {effect: "refused", error: {code, hint}}. */
function browserFail(r: DriverResult, what: string): never {
  const code = r.data.refusal?.code ?? r.data.error?.code ?? "";
  let msg = r.data.refusal?.message ?? r.data.error?.hint ?? r.text.slice(0, 400);
  if (/stale/.test(code)) msg += "\nHint: the page changed under this ref; read it again and use the refs it shows.";
  if (NO_DOCUMENT.test(msg)) msg += "\nHint: the tab has no page yet: it is still loading, or the URL didn't load. Wait with p.waitFor(\"text\"), or check the URL with p.tabs().";
  if (code === "browser_consent_required") msg += "\nHint: the browser didn't grant DevTools access; ask the user to allow it in the browser.";
  throw new BrowserRefusal(code, `${what} failed (${code || "error"}): ${msg}`);
}

function audit(entry: Record<string, unknown>) {
  if (AUDIT === "off") return;
  try {
    fs.mkdirSync(path.dirname(AUDIT), { recursive: true });
    fs.appendFileSync(AUDIT, JSON.stringify({ t: new Date().toISOString(), ...entry }) + "\n");
  } catch { /* auditing must never break an action */ }
}

/** How the driver delivered a pixel click, from its result's `route`. */
const PIXEL_ROUTES: Record<string, string> = {
  accessibility: "a UI Automation action on the control at that point",
  synthetic_events: "mouse messages sent to the window",
  global_input: "real mouse input",
};

const KEY_ALIASES: Record<string, string> = { enter: "return", esc: "escape", del: "delete", ctl: "ctrl", control: "ctrl", win: "cmd" };
const rowIndex = (line: string) => Number(line.match(/\[(\d+)\]/)?.[1] ?? NaN);

/** Rows matching `query` (case-insensitive) with their ancestors for context, as the driver's own
 *  query filter returns them. "a|b" matches either, and keeps only the matching rows. */
function filterTree(tree: string, query: string): string {
  const lines = tree.split("\n").filter(Boolean);
  if (query.includes("|")) {
    const any = new RegExp(query.split("|").map((q) => q.trim().replace(/[.*+?^${}()[\]\\]/g, "\\$&")).join("|"), "i");
    return lines.filter((l) => any.test(l)).join("\n");
  }
  const needle = query.toLowerCase();
  const ancestors: string[] = []; // the latest row at each depth
  const out: string[] = [];
  const emitted = new Set<string>();
  for (const line of lines) {
    const depth = Math.floor((line.length - line.trimStart().length) / 2);
    ancestors.length = depth;
    ancestors[depth] = line;
    if (!line.toLowerCase().includes(needle)) continue;
    for (const a of ancestors.slice(0, depth)) if (a && !emitted.has(a)) { emitted.add(a); out.push(a); }
    emitted.add(line);
    out.push(line);
  }
  return out.join("\n");
}

/** One window's element numbers, kept by Desktop so they outlive a binding. The driver numbers the
 *  rows of each snapshot from scratch, so after the tree changes its [N] can name another element:
 *  setValue(Email) wrote into Name once a field appeared above it. The model sees these numbers
 *  instead. An element keeps its number across reads, matched by the identity the driver's own row
 *  diff uses (depth, role, and automation id or else label), and a number is never reused. A number
 *  whose element is missing from the latest read is refused instead of landing on another element;
 *  it works again if the element comes back. If the count of rows sharing an identity changes,
 *  their old numbers are retired, since order alone can't say which one is which. */
class WindowTree {
  snapshot: string | null = null; // the driver snapshot that `index` points into
  private next = 0;
  private readonly byIdentity = new Map<string, number[]>(); // in tree order
  private index = new Map<number, number>(); // number -> the driver's row index in `snapshot`
  private rows = new Map<number, string>(); // number -> "[N] Role ..." in `snapshot`
  private readonly lastSeen = new Map<number, string>(); // every number handed out -> its latest row
  private shown = new Map<number, string>(); // rows of the last state() returned, for diff reads
  /** The tree that two reads in a row agreed on, and the action it settled after (Desktop.actions).
   *  A later read that returns this same tree is settled without a second read to confirm it. */
  settled: { after: number; tree: string } | null = null;

  /** Renumber one full read (snapshot `snapshot`, the driver's Markdown) and return it. */
  update(snapshot: string, tree: string): string {
    const lines = tree.split("\n");
    const groups = new Map<string, number[]>(); // identity -> line numbers
    lines.forEach((line, k) => {
      const m = line.match(ROW);
      if (!m) return;
      // A value with line breaks pushes the rest of the row (its id=) onto later lines. Reading
      // only the first line keyed a text box by its label while its value had several lines and by
      // its id after, so setting a one-line value renumbered it.
      let whole = m[3];
      for (let j = k + 1; j < lines.length && !ANY_ROW.test(lines[j]); j++) whole += `\n${lines[j]}`;
      const identity = identityOf(m[1].length, whole);
      groups.set(identity, [...(groups.get(identity) ?? []), k]);
    });
    const numbers = new Map<number, number>(); // line number -> element number
    for (const [identity, at] of groups) {
      let mine = this.byIdentity.get(identity) ?? [];
      if (mine.length !== at.length) this.byIdentity.set(identity, (mine = at.map(() => this.next++)));
      at.forEach((k, j) => numbers.set(k, mine[j]));
    }
    this.snapshot = snapshot;
    this.index = new Map();
    this.rows = new Map();
    return lines.map((line, k) => {
      const n = numbers.get(k);
      const m = line.match(ROW);
      if (n === undefined || !m) return line;
      this.index.set(n, Number(m[2]));
      this.rows.set(n, `[${n}] ${m[3]}`);
      this.lastSeen.set(n, `[${n}] ${m[3]}`);
      return `${m[1]}- [${n}] ${m[3]}`;
    }).join("\n");
  }

  /** The driver's row index for element `n` in the latest snapshot. */
  resolve(n: number): number {
    const i = this.index.get(n);
    if (i !== undefined) return i;
    const was = this.lastSeen.get(n);
    if (was) throw new Error(`element ${n} (${was.replace(/^\[\d+\] /, "").replace(/ \[.*$/, "")}) is no longer in this window's latest read; read state() again and use its numbers`);
    throw new Error(`no element ${n} in this window; use a number from state() or find()`);
  }

  row(n: number) { return this.rows.get(n); }

  /** Rows added (+), changed (~) and removed (-) since the last state() returned; null on the first. */
  diff(): string | null {
    if (!this.shown.size) return null;
    const out: string[] = [];
    for (const [n, row] of this.rows) if (this.shown.get(n) !== row) out.push(`${this.shown.has(n) ? "~" : "+"} ${row}`);
    for (const [n, row] of this.shown) if (!this.rows.has(n)) out.push(`- ${row}`);
    return out.join("\n");
  }

  markShown() { this.shown = new Map(this.rows); }
}

/** An actionable row of the driver's Markdown: indentation, the driver's index, the rest. `s`: a
 *  value with Windows line breaks leaves a \r on the row's first line, which `.` won't match. */
const ROW = /^(\s*)- \[(\d+)\] (.*)$/s;
/** The start of any row, actionable or not. Other lines continue the row above them. */
const ANY_ROW = /^\s*- /;

/** The driver's row identity (superuse-core window_state_view.rs identity_of): depth, role, and
 *  automation id or else the quoted label right after the role. Values change, so they're left out,
 *  and an "id=" inside a quoted label or value isn't the row's id. */
function identityOf(indent: number, rest: string): string {
  const role = rest.split(/\s/, 1)[0];
  const id = rest.replace(/"[^"]*"/g, '""').match(/\bid=([^\s\]]+)/)?.[1];
  const label = rest.slice(role.length).trimStart().match(/^"([^"]*)"/)?.[1];
  return `${indent}|${role}|${id ?? label ?? ""}`;
}

// --- Desktop: windows, binding, dispatch ---

/** A page call the driver refused because its binding is gone, not because of what it asked.
 *  The code is the refusal's own, or leads the message when the driver's proof before a call
 *  refused. A stale ref has another code and is the model's to fix with a new read. */
const DROPPED_BINDING = /\b(browser_binding_stale|browser_consent_required)\b/;

export class Desktop {
  out: RunOutput = { images: [], notes: new Set() };
  private lastActionAt = 0;
  /** How many actions this session has sent. Names the latest action for WindowTree.settled. */
  actions = 0;
  private readonly trees = new Map<number, WindowTree>(); // by window id, so rebinding keeps them
  private readonly bindings = new Map<number, Promise<Win>>();
  private readonly pages = new Map<number, Promise<Page>>();
  /** Pages opened with newTab() and not closed since. Under "browsers": "tab" these and each
   *  window's selected tab are the only tabs pages reach. The driver mints new tab ids on every
   *  bind, so a tab this session opened is known by its Page, not by an id. */
  readonly opened = new Set<Page>();
  readonly driver: Driver;
  /** The driver for DevTools work (get_browser_state, browser_*): the browser service all servers
   *  share, so the browser is asked to allow debugging once for all of them. */
  readonly browser: Driver;
  readonly policy: Policy;

  constructor(driver: Driver, browser: Driver, policy: Policy) {
    this.driver = driver;
    this.browser = browser;
    this.policy = policy;
  }

  beginRun() { this.out = { images: [], notes: new Set() }; }
  note(text: string) { this.out.notes.add(text); }
  markAction() { this.lastActionAt = Date.now(); this.actions++; }
  get recentlyActed() { return this.sinceAction < SETTLE_AFTER_ACTION_MS; }
  /** Milliseconds since the last action finished. */
  get sinceAction() { return Date.now() - this.lastActionAt; }

  /** What this session knows about a window's tree: its latest snapshot and element numbers. */
  tree(windowId: number): WindowTree {
    let t = this.trees.get(windowId);
    if (!t) this.trees.set(windowId, (t = new WindowTree()));
    return t;
  }

  /** Entry point for every sandbox call: `desktop.*` and `w.*` methods with JSON arguments. */
  async dispatch(method: string, args: unknown[]): Promise<unknown> {
    const started = performance.now();
    try {
      return await this.route(method, args);
    } finally {
      trace({ api: method, ms: Math.round(performance.now() - started) });
    }
  }

  private async route(method: string, args: unknown[]): Promise<unknown> {
    switch (method) {
      case "desktop.windows": return this.windows(args[0] == null ? undefined : windowQuery(args[0]));
      case "desktop.window": return this.bind(args[0], () => this.findWindow(windowQuery(args[1])));
      case "desktop.open": return this.bind(args[0], () => this.open(str(args[1], "open")));
      case "desktop.sleep": return this.cappedSleep(optNum(args[0], "sleep") ?? 0);
    }
    if (method.startsWith("p.")) return this.dispatchPage(method.slice(2), args);
    if (!method.startsWith("w.")) throw new Error(`unknown API method ${method}`);
    const w = await this.boundWindow(args[0]);
    const [a, b, c] = args.slice(1);
    switch (method.slice(2)) {
      case "page": return this.bindPage(a, () => this.openPage(w, optStr(b, "page")));
      case "state": return w.state(stateOpts(a));
      case "find": return w.find(str(a, "find"), optStr(b, "find role"));
      case "click": return w.click(Array.isArray(a) ? point(a, "click") : elem(a, "click"), clickOpts(b));
      case "setValue": return w.setValue(elem(a, "setValue"), str(b, "setValue value"));
      case "select": return w.select(elem(a, "select"), str(b, "select option"));
      case "type": return w.type(str(a, "type"), b == null ? undefined : elem(b, "type"), inputOpts(c));
      case "key": return w.key(str(a, "key"), inputOpts(b));
      case "drag": return w.drag(point(a, "drag from"), point(b, "drag to"), inputOpts(c));
      case "menu": return w.menu(Array.isArray(a) ? a.map((s) => str(s, "menu")) : str(a, "menu"), inputOpts(b));
      case "screenshot": return w.screenshot();
      case "waitFor": return w.waitFor(str(a, "waitFor"), optNum(b, "waitFor timeout") ?? 5000);
    }
    throw new Error(`unknown window method ${method.slice(2)}`);
  }

  /** Run a page method. The driver drops a page's binding when it ends an idle session, when the
   *  browser service or the browser restarts, and when a grant expires. It then refuses the call
   *  before sending anything, so the page is bound again and the call runs once more. */
  private async dispatchPage(name: string, args: unknown[]): Promise<unknown> {
    const [hid, ...rest] = args;
    const p = await this.boundPage(hid);
    try {
      return await this.pageCall(p, name, rest);
    } catch (e) {
      if (typeof hid !== "number" || !(e instanceof Error) || !DROPPED_BINDING.test(e.message)) throw e;
      const again = this.rebindPage(p);
      this.pages.set(hid, again);
      const page = await again;
      this.note("the browser had dropped this page's binding, so it was bound again; refs from earlier reads are stale");
      return this.pageCall(page, name, rest);
    }
  }

  private async pageCall(p: Page, name: string, [a, b, c]: unknown[]): Promise<unknown> {
    switch (name) {
      case "read": return p.read(pageReadOpts(a));
      case "find": return p.find(str(a, "find"), optStr(b, "find role"));
      case "click": return p.click(Array.isArray(a) ? point(a, "click") : ref(a, "click"));
      case "type": {
        // Documented as p.type(ref, text) like p.click(ref) and p.select(ref, option); w.type(text, N)
        // habits put the text first, so accept that order too. A null ref keeps its place either way.
        const [at, text] = isRef(a) || (typeof b === "string" && !isRef(b)) ? [a, b] : [b, a];
        return p.type(ref(at, "type"), str(text, "type"), isObj(c) ? { replace: flag(c, "replace") } : {});
      }
      case "key": return p.key(str(a, "key"));
      case "select": return p.select(ref(a, "select"), str(b, "select option"));
      case "go": return p.go(webUrl(a, "go"));
      case "newTab": return this.bindPage(a, () => p.newTab(webUrl(b, "newTab")));
      case "close": return p.close();
      case "tabs": return p.tabs();
      case "waitFor": return p.waitFor(str(a, "waitFor"), optNum(b, "waitFor timeout") ?? 5000);
      case "screenshot": return p.screenshot();
    }
    throw new Error(`unknown page method ${name}`);
  }

  /** Bind `old`'s tab again, as a new Page. The tab is found by its URL, so a call never moves to
   *  another page: under "browsers": "tab" a tab this session did not open must also still be the
   *  selected one. If the browser restarted, its windows are new, and the page binds through the
   *  same app's window with the same title, or else its front one. */
  private async rebindPage(old: Page): Promise<Page> {
    const opened = this.opened.has(old);
    let win = old.win;
    let bound = await this.browserBind(win).catch(() => undefined);
    if (!bound) {
      const same = (await this.listAllWindows()).filter((w) => appOf(w).key === old.win.app.key && this.approved(w));
      const next = same.find((w) => w.title === old.win.title)
        ?? same.reduce<DriverWindow | undefined>((x, y) => ((y.z_index ?? -1) > (x?.z_index ?? -1) ? y : x), undefined);
      if (!next) throw new Error("the browser window this page was bound through is gone; bind a window again with desktop.window()");
      win = this.makeWindow(next);
      bound = await this.browserBind(win);
    }
    const { url } = old.info();
    const reachable = opened || !this.tabScoped ? bound.tabs : bound.tabs.filter((t) => t.active === true);
    const tab = reachable.find((t) => t.url === url);
    if (!tab) throw new Error("the browser dropped this page's binding and its tab can't be found again by URL; bind a page again with w.page()");
    const page = new Page(this, win, bound.target, tab, opened);
    if (opened) {
      this.opened.delete(old);
      this.opened.add(page);
    }
    return page;
  }

  private async bindPage(hid: unknown, make: () => Promise<Page>): Promise<PageInfo> {
    if (typeof hid !== "number") throw new Error("internal: bad page handle");
    const p = make();
    this.pages.set(hid, p);
    return (await p).info();
  }

  private async boundPage(hid: unknown): Promise<Page> {
    const p = typeof hid === "number" ? this.pages.get(hid) : undefined;
    if (!p) throw new Error("internal: unknown page handle");
    try { return await p; } catch (e) {
      throw new Error(`this page was never bound: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** Bind the browser behind window `w` over DevTools. The driver's grant on a browser covers one
   *  of its windows at a time: without a grant it refuses the bind with browser_consent_required,
   *  and with a grant for another window with browser_binding_stale. Either way this attaches `w`
   *  and binds again.
   *
   *  If the browser service has no connection to that browser yet, attaching opens one, and the
   *  browser shows "Allow remote debugging?" on the window the user activated last. The driver
   *  answers that prompt on whichever window shows it. With the connection open, attaching another
   *  window shows no prompt, and pages bound through other windows keep working. */
  async browserBind(w: Win): Promise<{ target: string; tabs: BrowserTab[]; win: Win }> {
    if (this.policy.browsers === "off") {
      throw new Error(`web pages are reached over the browser's DevTools, which is off. Set "browsers": "tab" in ${this.policy.file}, or use this window's accessibility tree (w.state, w.setValue, w.click).`);
    }
    const bind = () => this.browser.call("get_browser_state", { pid: w.pid, window_id: w.id });
    let r = await bind();
    if (r.data.refusal?.code === "browser_consent_required" || r.data.refusal?.code === "browser_binding_stale") {
      const prep = await this.browser.call("browser_prepare", { pid: w.pid, window_id: w.id, strategy: { kind: "existing_profile" } });
      if (prep.data.status !== "ok") browserFail(prep, "attaching to the browser");
      r = await bind();
    }
    if (r.data.status !== "ok" || !r.data.target_id) browserFail(r, "binding the browser");
    if (r.data.mutation_allowed === false) throw new Error("the browser window is bound read-only (its tab couldn't be matched exactly); bind the window again");
    return { target: r.data.target_id, tabs: r.data.tabs ?? [], win: w };
  }

  /** Whether pages reach only the selected tab and the tabs this session opened. */
  get tabScoped() { return this.policy.browsers === "tab"; }

  /** The selected tab of browser window `w`, or the tab whose title or URL contains `query`. Under
   *  "browsers": "tab" a query only finds the selected tab and tabs this session opened, so the
   *  user's other tabs are never searched, bound or named in an error. */
  private async openPage(w: Win, query?: string): Promise<Page> {
    const { target, tabs, win } = await this.browserBind(w);
    const q = query?.toLowerCase();
    const matches = (t: { title?: string; url?: string }) => q !== undefined && `${t.title ?? ""} ${t.url ?? ""}`.toLowerCase().includes(q);
    const selected = tabs.find((t) => t.active === true) ?? (tabs.length === 1 ? tabs[0] : undefined);
    if (q && this.tabScoped) {
      const own = [...this.opened].find((p) => p.win.pid === win.pid && matches(p.info()));
      if (own) return own;
      if (selected && matches(selected)) return new Page(this, win, target, selected, false);
      throw new Error(`no tab you can reach matches "${query}". "browsers": "tab" limits pages to the selected tab and tabs you opened with newTab(); ask the user to select the tab they mean.`);
    }
    const tab = q ? tabs.find(matches) : selected;
    if (!tab) {
      throw new Error(q
        ? `no tab matches "${query}". Tabs: ${tabs.map((t) => `"${t.title ?? ""}"`).join(", ")}`
        : "couldn't tell which tab is selected; pass part of its title: w.page(\"Inbox\")");
    }
    return new Page(this, win, target, tab, false);
  }

  private async bind(hid: unknown, make: () => Promise<Win>): Promise<WindowInfo> {
    if (typeof hid !== "number") throw new Error("internal: bad window handle");
    const p = make();
    this.bindings.set(hid, p);
    return (await p).info();
  }

  private async boundWindow(hid: unknown): Promise<Win> {
    const p = typeof hid === "number" ? this.bindings.get(hid) : undefined;
    if (!p) throw new Error("internal: unknown window handle");
    try { return await p; } catch (e) {
      throw new Error(`this window was never bound: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** Visible and minimized top-level windows, minus policy-denied apps (which includes the driver's cursor overlay). */
  private async listWindows(): Promise<DriverWindow[]> {
    return (await this.listAllWindows()).filter((w) => this.policy.status(appOf(w)) !== "denied");
  }

  /** On-screen windows plus minimized ones: a minimized browser or editor is still the user's open
   *  app, and its tree and pages stay reachable. Hidden and cloaked windows (other virtual desktops,
   *  background helpers) stay out. */
  private async listAllWindows(): Promise<DriverWindow[]> {
    const r = await this.driver.call("list_windows", { on_screen_only: false });
    if (r.isError) fail(r, "windows");
    return (r.data.windows ?? []).filter((w) => w.is_on_screen !== false || w.minimized === true);
  }

  private approved(w: DriverWindow) { return this.policy.windowApproved(appOf(w), w.pid); }

  /** Approved windows in full. Other apps appear once each, by name only: their titles stay hidden
   *  until the user approves them, because titles carry document names, tabs and messages. */
  private async windows(filter?: WindowQuery) {
    const all = await this.listWindows();
    const rows: Array<WindowInfo | { app: string; approved: false }> = [];
    const seen = new Set<string>();
    for (const w of all) {
      const app = appOf(w);
      if (this.approved(w)) {
        if (!filter || matches(w, filter)) rows.push({ id: w.window_id, pid: w.pid, app: app.label, title: w.title ?? "", ...(w.minimized ? { minimized: true } : {}) });
      } else if (!seen.has(app.key) && (!filter || matchesApp(w, filter))) {
        seen.add(app.key);
        rows.push({ app: app.label, approved: false });
      }
    }
    return rows;
  }

  /** The first window matching `q`. Right after an action a miss is looked up again until the
   *  window shows or the settle cap passes: a dialog the action opened can take longer to appear
   *  than the action took to return, and binding it used to fail with "no window matches". */
  private async findWindow(q: WindowQuery): Promise<Win> {
    const end = Date.now() + (this.recentlyActed ? SETTLE_CAP_MS : 0);
    let all = await this.listWindows();
    for (;;) {
      const hit = all.find((w) => this.approved(w) && matches(w, q));
      if (hit) return this.makeWindow(hit);
      // Unapproved apps match on identity only, never on titles, then ask the user.
      const cand = all.find((w) => !this.approved(w) && matchesApp(w, q));
      if (cand) {
        await this.policy.requireApp(appOf(cand), cand.title);
        return this.makeWindow(cand);
      }
      if (Date.now() >= end) break;
      await sleep(SETTLE_POLL_MS);
      all = await this.listWindows();
    }
    const ok = all.filter((w) => this.approved(w)).map((w) => `${appOf(w).label} "${w.title ?? ""}"`);
    const others = [...new Set(all.filter((w) => !this.approved(w)).map((w) => appOf(w).label))];
    throw new Error(`no window matches ${JSON.stringify(q)}. Approved windows: ${ok.join("; ") || "none"}. Other apps (bind one by app name to ask the user): ${others.join(", ") || "none"}.`);
  }

  private makeWindow(w: DriverWindow) { return new Win(this, w.pid, w.window_id, appOf(w), w.title ?? ""); }

  /** Launch by name or path. No command-line arguments: an approved app plus arguments can run
   *  anything (Edge's --renderer-cmd-prefix, `explorer.exe C:\\...\\cmd.exe`). Open files through
   *  the app's own File > Open instead. */
  private async open(name: string): Promise<Win> {
    const { remember } = await this.policy.requireLaunch(name);
    const isPath = /[\\/]/.test(name);
    const r = await this.driver.call("launch_app", { name: isPath ? undefined : name, path: isPath ? name : undefined });
    if (r.isError) fail(r, "open");
    // launch_app's window records carry no app_name, so identify the window from the window list,
    // which does: the policy decides by that identity, not by the name the model asked for.
    const ids = new Set((r.data.windows ?? []).map((w) => w.window_id));
    const pid = r.data.pid;
    let win: DriverWindow | undefined;
    for (let i = 0; i < 20 && !win; i++) {
      if (i) await sleep(250);
      const all = await this.listAllWindows();
      win = all.find((w) => ids.has(w.window_id)) ?? all.find((w) => w.pid === pid);
    }
    if (!win) throw new Error(`launched ${name} (pid ${pid}) but no window appeared yet; try desktop.window("${name}")`);
    const app = appOf(win);
    if (this.policy.status(app) === "denied") throw new Error(`${name} opened ${app.label}, which is blocked by policy.`);
    this.policy.launched(win.pid, app, remember);
    audit({ tool: "launch_app", app: app.key, window: win.window_id });
    this.markAction();
    return this.makeWindow(win);
  }

  private async cappedSleep(ms: number) {
    if (ms > SLEEP_CAP_MS) this.note(`desktop.sleep is capped at ${SLEEP_CAP_MS} ms: state(), find() and waitFor() already wait for the UI to settle`);
    await sleep(Math.min(Math.max(ms, 0), SLEEP_CAP_MS));
  }
}

function matches(w: DriverWindow, q: WindowQuery): boolean {
  const app = appOf(w);
  if (typeof q === "string") {
    const s = q.toLowerCase();
    return `${w.app_name ?? ""} ${app.label} ${w.title ?? ""}`.toLowerCase().includes(s);
  }
  return (!q.pid || w.pid === q.pid) && (!q.id || w.window_id === q.id)
    && (!q.title || (w.title ?? "").toLowerCase().includes(q.title.toLowerCase()))
    && (!q.app || `${w.app_name ?? ""} ${app.label}`.toLowerCase().includes(q.app.toLowerCase()));
}

/** Like matches(), without looking at the title. */
function matchesApp(w: DriverWindow, q: WindowQuery): boolean {
  const ident = `${w.app_name ?? ""} ${appOf(w).label}`.toLowerCase();
  if (typeof q === "string") return ident.includes(q.toLowerCase());
  if (q.title && !q.app && !q.pid) return false;
  return (!q.pid || w.pid === q.pid) && (!q.id || w.window_id === q.id) && (!q.app || ident.includes(q.app.toLowerCase()));
}

// --- One bound window ---

class Win {
  private hasFrame = false; // did the latest read include a screenshot? Pixel actions map through it.
  private frameSize: { w: number; h: number } | null = null; // pixel size of that screenshot
  private readonly d: Desktop;
  readonly pid: number;
  readonly id: number;
  readonly app: App;
  readonly title: string;

  constructor(d: Desktop, pid: number, id: number, app: App, title: string) {
    this.d = d; this.pid = pid; this.id = id; this.app = app; this.title = title;
  }

  info(): WindowInfo { return { pid: this.pid, id: this.id, app: this.app.label, title: this.title }; }

  private get tree() { return this.d.tree(this.id); }

  /** One full read of the window, with this session's element numbers. A query filters the rows
   *  afterwards (filterTree): the driver walks the whole tree either way, and only full reads tell
   *  which elements are still there. A read made for a query (`search`) walks as far as the
   *  driver's own query reads do. */
  private async read(opts: { max?: number; screenshot?: boolean; search?: boolean }) {
    const r = await this.d.driver.call("get_window_state", {
      pid: this.pid, window_id: this.id, max_elements: opts.search ? Math.max(opts.max ?? 0, SEARCH_MAX) : opts.max ?? 250,
      include_screenshot: !!opts.screenshot, max_image_dimension: opts.screenshot ? SHOT_MAX : undefined,
    });
    if (r.isError) fail(r, "state");
    this.hasFrame = !!opts.screenshot;
    if (opts.screenshot) this.noteFrame(r);
    const raw = r.data.tree_markdown ?? r.text;
    return { r, tree: r.data.snapshot_id ? this.tree.update(r.data.snapshot_id, raw) : raw };
  }

  /** Accessibility tree as compact text; rows tagged [N] are actionable. Right after an action, and
   *  on a window's first read, it re-reads until two reads match (UI settled), so model code never
   *  needs to sleep. Chromium (browsers, Electron apps) builds a page's tree only once a UIA client
   *  connects: the first read of a cold Edge window returned its own chrome, 20 rows, and the next
   *  read 0.1 s later all 141.
   *
   *  The window settles once per action. A later read that returns the tree the reads already
   *  agreed on is the third to match, so it returns at once; find() after find() used to pay for a
   *  second read and the pause before it every time. A read that differs settles again. */
  async state(opts: StateOpts = {}): Promise<string> {
    const readOpts = { max: opts.max, screenshot: opts.screenshot, search: !!opts.query };
    const first = this.tree.snapshot === null;
    let cur = await this.read(readOpts);
    const known = this.tree.settled;
    const settled = known?.after === this.d.actions && known.tree === cur.tree;
    if ((first || this.d.recentlyActed) && !settled) {
      const end = Date.now() + SETTLE_CAP_MS;
      while (Date.now() < end) {
        await sleep(SETTLE_POLL_MS);
        const next = await this.read({ ...readOpts, screenshot: false });
        const stable = next.tree === cur.tree;
        cur = opts.screenshot ? { ...next, r: cur.r } : next;
        if (!stable) continue;
        this.tree.settled = { after: this.d.actions, tree: cur.tree };
        break;
      }
      if (opts.screenshot) cur = await this.read(readOpts); // fresh frame bound to the final snapshot
    }
    this.d.out.images.push(...cur.r.images);
    const d = cur.r.data;
    const changes = opts.diff ? this.tree.diff() : null;
    this.tree.markShown();
    const body = changes ?? cur.tree;
    const tree = opts.query ? filterTree(body, opts.query) : body;
    const rows = opts.query || changes !== null ? tree.split("\n").filter(Boolean).length : d.returned_element_count ?? "?";
    const head = `window ${this.id} "${d.window_title ?? this.title}" (${rows}/${d.total_element_count ?? "?"} rows${d.truncated ? ", truncated: pass max or query" : ""})`;
    return `${head}\n${tree || (changes ? "no change since the last read" : "")}`;
  }

  /** Element number of the best row for `text` (and `role`), from a fresh read. Ranks by the
   *  element's name: exact, prefix, substring, then anywhere in the row. A plain substring match
   *  picked `Memory add [id=MemPlus]` for "Plus". */
  async find(text: string, role?: string): Promise<number | null> {
    const want = text.toLowerCase();
    // Query output keeps ancestor rows (e.g. the window's Close button) for context.
    const rows = (await this.state({ query: text })).split("\n").slice(1).filter((l) => /\[\d+\]/.test(l));
    const rank = (l: string) => {
      const m = l.match(/\[\d+\]\s+(\S+)(?:\s+"([^"]*)")?/);
      if (!m || (role && m[1].toLowerCase() !== role.toLowerCase())) return 0;
      const name = (m[2] ?? "").toLowerCase();
      return name === want ? 4 : name.startsWith(want) ? 3 : name.includes(want) ? 2 : l.toLowerCase().includes(want) ? 1 : 0;
    };
    let best: string | undefined, bestRank = 0;
    for (const l of rows) { const r = rank(l); if (r > bestRank) { best = l; bestRank = r; } }
    return best ? rowIndex(best) : null;
  }

  private token(n: number): string {
    const { snapshot } = this.tree;
    if (!snapshot) throw new Error("call state() on this window before using element numbers");
    return `${snapshot}:${this.tree.resolve(n)}`;
  }

  private async delivery(opts: InputOpts): Promise<"foreground" | undefined> {
    if (!opts.foreground) return undefined;
    await this.d.policy.requireForeground(this.app);
    this.d.note("used foreground input: it briefly took focus and the real cursor");
    return "foreground";
  }

  private async act(tool: string, args: Args) {
    const r = await this.d.driver.call(tool, args);
    this.d.markAction();
    audit({ tool, app: this.app.key, window: this.id, delivery: args.delivery_mode ?? "background", route: r.data.route, effect: r.data.effect, ok: !r.isError });
    if (r.isError) fail(r, tool);
    // Surface "a dialog probably opened" from the driver so the model looks for it.
    const summary = r.data.summary ?? r.text;
    if (/did not return|dispatched|new window|dialog/i.test(summary)) this.d.note(`${tool}: ${summary.slice(0, 300)}`);
    return r;
  }

  private noteFrame(r: DriverResult) {
    const { screenshot_width: w, screenshot_height: h } = r.data;
    this.frameSize = w && h ? { w, h } : null;
  }

  /** The driver maps pixels through the latest read's screenshot, so refresh it silently if needed,
   *  and keep every pixel inside it: a point outside this window would land on whatever is there. */
  private async pixelTarget(...points: Array<[number, number]>) {
    if (!this.hasFrame) await this.frame(false);
    const f = this.frameSize;
    for (const [x, y] of points) {
      if (f && (x < 0 || y < 0 || x >= f.w || y >= f.h)) {
        throw new Error(`[${x}, ${y}] is outside this window's screenshot (${f.w}x${f.h}); pixels are relative to the latest w.screenshot() of this window`);
      }
    }
  }

  /** Role of element `n` in the latest read, e.g. "ListItem". */
  private roleOf(n: number): string | undefined {
    return this.tree.row(n)?.match(/\[\d+\]\s+(\S+)/)?.[1];
  }

  async click(target: number | [number, number], opts: ClickOpts = {}) {
    const button = opts.right ? "right" : undefined, count = opts.double ? 2 : undefined;
    const delivery_mode = await this.delivery(opts);
    if (typeof target === "number") {
      // A single click on a list or tree item selects it, as a mouse click would. Without this the
      // driver's default action is Invoke, which opens a file in Explorer. {double: true} opens.
      const select = !opts.double && !opts.right && /^(ListItem|TreeItem|DataItem)$/.test(this.roleOf(target) ?? "");
      return void await this.act("click", { element_token: this.token(target), button, count, delivery_mode, action: select ? "select" : undefined });
    }
    await this.pixelTarget(target);
    const r = await this.act("click", { pid: this.pid, window_id: this.id, x: target[0], y: target[1], button, count, delivery_mode });
    // A pixel click reports success once it's sent. Say how, so a click that changed nothing can
    // be told apart from one that never reached the app.
    const { route = "", effect } = r.data;
    if (effect === "unverifiable" || effect === "suspected_noop") {
      const how = PIXEL_ROUTES[route] ?? (route.replaceAll("_", " ") || "an unreported route");
      const seen = effect === "suspected_noop" ? "the driver suspects it did nothing" : "nothing confirmed its effect";
      this.d.note(`click [${target.join(", ")}] went out as ${how}; ${seen}, so check the window before relying on it`);
    }
  }

  async setValue(i: number, value: string) {
    await this.act("set_value", { element_token: this.token(i), pid: this.pid, value });
  }

  /** Choose `option` in combo box N and verify it took. */
  async select(i: number, option: string) {
    const label = this.tree.row(i)?.match(/"([^"]*)"/)?.[1];
    await this.setValue(i, option);
    const check = async () => {
      const rows = (await this.state(label ? { query: label } : {})).split("\n");
      const row = rows.find((l) => (label ? l.includes(`"${label}"`) : rowIndex(l) === i) && /ComboBox|List/.test(l));
      return { ok: !!row && row.toLowerCase().includes(`value="${option.toLowerCase()}"`), row };
    };
    let res = await check();
    if (res.ok) return;
    // Fallback: open the list and select the option element directly.
    if (res.row) await this.act("click", { element_token: this.token(rowIndex(res.row)), action: "expand" });
    const opt = (await this.state({ query: option })).split("\n")
      .find((l) => /\[\d+\]/.test(l) && /ListItem|MenuItem|Option/.test(l) && l.includes(`"${option}"`));
    if (!opt) throw new Error(`select: no option "${option}" found after expanding the list`);
    await this.act("click", { element_token: this.token(rowIndex(opt)), action: "select" });
    res = await check();
    if (!res.ok) throw new Error(`select: "${option}" did not take; the row now reads: ${res.row?.trim() ?? "(not found)"}`);
  }

  async type(text: string, into?: number, opts: InputOpts = {}) {
    const delivery_mode = await this.delivery(opts);
    await this.act("type_text", into === undefined
      ? { pid: this.pid, window_id: this.id, text, delivery_mode }
      : { element_token: this.token(into), text, delivery_mode });
  }

  async key(combo: string, opts: InputOpts = {}) {
    const parts = combo.toLowerCase().split("+").map((k) => KEY_ALIASES[k.trim()] ?? k.trim());
    const key = parts.pop()!;
    const delivery_mode = await this.delivery(opts);
    if (parts.length) await this.act("hotkey", { pid: this.pid, window_id: this.id, keys: [...parts, key], delivery_mode });
    else await this.act("press_key", { pid: this.pid, window_id: this.id, key, delivery_mode });
  }

  async drag(from: [number, number], to: [number, number], opts: InputOpts = {}) {
    const delivery_mode = await this.delivery(opts);
    await this.pixelTarget(from, to);
    await this.act("drag", { pid: this.pid, window_id: this.id, from_x: from[0], from_y: from[1], to_x: to[0], to_y: to[1], delivery_mode });
  }

  /** Walk a menu by labels. Classic menus run in the background; a host that needs the window
   *  activated for its menu refuses with background_unavailable unless {foreground: true} passed
   *  the policy gate. */
  async menu(menuPath: string | string[], opts: InputOpts = {}) {
    const p = Array.isArray(menuPath) ? menuPath : menuPath.split(">").map((s) => s.trim());
    const delivery_mode = await this.delivery(opts);
    try {
      await this.act("invoke_menu", { pid: this.pid, window_id: this.id, path: p, delivery_mode });
    } catch (e) {
      // Labels like "Replace..." are often written without the ellipsis; retry once with it.
      const seg = Number(String(e).match(/segment (\d+) was not found/)?.[1]); // 0-based
      if (Number.isNaN(seg) || seg >= p.length || p[seg].endsWith("...")) throw e;
      await this.act("invoke_menu", { pid: this.pid, window_id: this.id, path: p.map((x, k) => (k === seg ? `${x}...` : x)), delivery_mode });
    }
  }

  async screenshot() { await this.frame(true); }

  private async frame(show: boolean) {
    // Give the app time to paint what the last action changed, counted from that action: a
    // screenshot that follows a settled read has already waited.
    const paintMs = PAINT_AFTER_ACTION_MS - this.d.sinceAction;
    if (paintMs > 0) await sleep(paintMs);
    const r = await this.d.driver.call("get_window_state", { pid: this.pid, window_id: this.id, include_accessibility_tree: false, include_screenshot: true, max_image_dimension: SHOT_MAX });
    if (r.isError) fail(r, "screenshot");
    this.hasFrame = true;
    this.noteFrame(r);
    if (show) this.d.out.images.push(...r.images);
  }

  /** Poll until `text` appears in this window's tree (case-insensitive). Returns the matching rows. */
  async waitFor(text: string, timeoutMs: number): Promise<string> {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const { r, tree } = await this.read({ search: true });
      const rows = filterTree(tree, text);
      if (rows) return `window ${this.id} "${r.data.window_title ?? this.title}"\n${rows}`;
      if (Date.now() > end) throw new Error(`waitFor("${text}") timed out after ${timeoutMs} ms`);
      await sleep(150);
    }
  }
}

// --- One browser tab, over DevTools (Cua Driver's browser route) ---

const MODIFIERS: Record<string, string> = { control: "ctrl", ctl: "ctrl", win: "meta", cmd: "meta", command: "meta", option: "alt" };

const KEY_NAMES: Record<string, string> = {
  enter: "Enter", return: "Enter", tab: "Tab", esc: "Escape", escape: "Escape", space: " ", backspace: "Backspace",
  delete: "Delete", del: "Delete", up: "ArrowUp", down: "ArrowDown", left: "ArrowLeft", right: "ArrowRight",
  home: "Home", end: "End", pageup: "PageUp", pagedown: "PageDown",
};

/** What a page ref named in the read that showed it. */
type PageElement = { role: string; name: string };

/** Every page ref this server has shown, with its element and the URL it was on. The driver
 *  resolves only the refs of a tab's latest snapshot: each read(), find(), waitFor() and screenshot()
 *  takes a new one, and binding the tab again starts with none. Models act on refs from earlier
 *  reads and earlier js calls all the same, so Page.locate finds such a ref's element again from
 *  this record. The oldest records are dropped first. */
const SHOWN = new Map<string, PageElement & { url: string }>();
const SHOWN_MAX = 20_000;

function remember(ref: string, el: PageElement & { url: string }) {
  SHOWN.delete(ref); // so the map stays ordered by when a ref was last shown
  SHOWN.set(ref, el);
  if (SHOWN.size <= SHOWN_MAX) return;
  for (const oldest of SHOWN.keys()) { SHOWN.delete(oldest); break; }
}

const describe = (el: PageElement) => (el.name ? `${el.role} "${el.name}"` : el.role || "an unnamed element");

class Page {
  private refs = new Map<string, PageElement>(); // the latest snapshot's refs: the ones the driver resolves
  private whole = false; // did that snapshot list the whole page (no query, nothing cut off)?
  private complete = true; // did it return everything it matched?
  /** The find() that just came back empty, and the js call it ran in. */
  private missed: { find: string; run: RunOutput } | null = null;
  private readonly d: Desktop;
  readonly win: Win;
  private readonly target: string;
  private readonly tab: string;
  private readonly openedHere: boolean;
  private title: string;
  private url: string;

  constructor(d: Desktop, win: Win, target: string, tab: BrowserTab, openedHere: boolean) {
    this.d = d; this.win = win; this.target = target; this.tab = tab.tab_id; this.openedHere = openedHere;
    this.title = tab.title ?? ""; this.url = tab.url ?? "";
  }

  info(): PageInfo { return { title: this.title, url: this.url }; }

  /** Run one browser action tool on this tab. Throws unless the action fully went through: the driver
   *  wraps browser_* refusals in its action envelope (effect "refused"), and text cut short by a
   *  page change comes back as effect "partial". An action on a tab that has no document yet (a
   *  close() or go() straight after newTab()) waits for it. */
  private async act(tool: string, args: Args, onTab = true) {
    const send = () => this.d.browser.call(tool, { target_id: this.target, ...(onTab ? { tab_id: this.tab } : {}), ...args });
    const r = await settled(send, [NO_DOCUMENT], Date.now() + LOADING_WAIT_MS);
    this.d.markAction();
    const failed = r.isError || r.data.status === "refused" || r.data.effect === "refused" || r.data.effect === "partial";
    audit({ tool, app: this.win.app.key, window: this.win.id, delivery: "devtools", effect: r.data.effect, ok: !failed });
    if (failed) browserFail(r, tool);
    return r;
  }

  /** One snapshot of this tab from the driver, which then resolves this snapshot's refs only.
   *  While the tab is loading it reads again, until `until`. */
  private async snap(opts: { query?: string; screenshot?: boolean } = {}, until = Date.now() + LOADING_WAIT_MS): Promise<DriverResult> {
    this.missed = null;
    const take = () => this.d.browser.call("get_browser_state", {
      target_id: this.target, tab_id: this.tab, snapshot_format: "semantic_v2", query: opts.query, include_screenshot: opts.screenshot || undefined,
    });
    const r = await settled(take, [NO_DOCUMENT, LOST_FRAME], until);
    if (r.data.status === "refused" || r.isError) browserFail(r, "read");
    const { page = {}, refs = [], snapshot = {} } = r.data;
    this.title = page.title ?? this.title;
    this.url = page.url ?? this.url;
    this.refs = new Map(refs.filter((x) => x.actions?.length).map((x) => [x.ref, { role: x.role ?? "", name: x.name ?? "" }]));
    this.complete = snapshot.complete !== false;
    this.whole = this.complete && !opts.query;
    for (const [ref, el] of this.refs) remember(ref, { ...el, url: this.url });
    return r;
  }

  private listed(max: number) {
    return [...this.refs].slice(0, max).map(([ref, el]) => `[${ref}] ${describe(el)}`).join(", ");
  }

  /** The page as an outline, then its actionable elements as refs like [p3:12]. */
  async read(opts: { query?: string; screenshot?: boolean } = {}, until?: number): Promise<string> {
    const r = await this.snap(opts, until);
    this.d.out.images.push(...r.images);
    const { outline = "", refs = [], snapshot = {} } = r.data;
    const actionable = refs.filter((x) => x.actions?.length);
    const more = snapshot.complete === false ? "; partial: pass {query} to narrow" : "";
    return [`page "${this.title}" ${this.url} (${actionable.length} actionable${more})`, outline,
      actionable.length ? "actions:" : "",
      ...actionable.map((x) => `[${x.ref}] ${x.role ?? ""}${x.name ? ` "${x.name}"` : ""} (${x.actions!.join(",")})`)].filter(Boolean).join("\n");
  }

  /** The ref of the actionable element whose name matches `text` best, like w.find(): exact, then
   *  prefix, then substring, then a role that contains it. null when nothing matches. `role` is a
   *  page role like "button". */
  async find(text: string, role?: string): Promise<string | null> {
    const r = await this.snap({ query: text });
    const want = text.toLowerCase(), wantRole = role?.toLowerCase();
    let best: string | null = null, bestRank = 0;
    for (const x of r.data.refs ?? []) {
      const itsRole = (x.role ?? "").toLowerCase(), name = (x.name ?? "").toLowerCase();
      if (!x.actions?.length || (wantRole && itsRole !== wantRole)) continue;
      const rank = name === want ? 4 : name.startsWith(want) ? 3 : name.includes(want) ? 2 : itsRole.includes(want) ? 1 : 0;
      if (rank > bestRank) { best = x.ref; bestRank = rank; }
    }
    if (best === null) {
      // The driver falls back to elements that share a word with the query: the near misses.
      const near = this.listed(5);
      const find = `p.find(${JSON.stringify(text)}${role ? `, ${JSON.stringify(role)}` : ""}) found nothing on "${this.title}"`;
      this.missed = { find: near ? `${find}. Closest: ${near}.` : `${find}. Read the page to see what it has.`, run: this.d.out };
    }
    return best;
  }

  /** The ref an action was given. null is what a lookup that found nothing returns, so the error
   *  names the find() that just came back empty in this js call, if one did. */
  private need(at: string | null, what: string): string {
    const missed = this.missed?.run === this.d.out ? this.missed.find : null;
    this.missed = null;
    if (at !== null) return at;
    throw new Error(`${what}: no element to act on (got null). ${missed ?? "A lookup that finds nothing gives null: check for it before acting, or read the page to see what it has."}`);
  }

  /** The ref that names `at`'s element in this tab's latest snapshot. A ref of that snapshot is
   *  returned as is. A ref from an earlier one (see SHOWN) is matched by role and name, in the
   *  latest snapshot if that lists the whole page and has exactly one match, and otherwise in a new
   *  snapshot of the elements with that name (`fresh` forces the new one). It resolves only while
   *  the tab is at the URL the ref was shown on and exactly one element matches: anything else
   *  could be another element, so it throws and names the refs the page has now. */
  private async locate(at: string, what: string, fresh = false): Promise<string> {
    if (!fresh && this.refs.has(at)) return at;
    const was = SHOWN.get(at);
    if (!was) throw new Error(`${what}: ${at} isn't a ref from a read since this server started. Read the page again and use the refs it shows.`);
    const same = () => [...this.refs].filter(([, el]) => el.role === was.role && el.name === was.name).map(([ref]) => ref);
    let hits = !fresh && this.whole && this.url === was.url ? same() : [];
    if (hits.length !== 1) {
      await this.snap({ query: was.name || was.role });
      hits = same();
    }
    const it = `${at} (${describe(was)})`;
    if (this.url !== was.url) throw new Error(`${what}: ${it} is from ${was.url}, and this tab is now at ${this.url}. Read the page again before acting.`);
    if (hits.length === 1 && this.complete) return hits[0];
    if (hits.length) throw new Error(`${what}: ${it} is from an earlier read, and ${this.complete ? hits.length : "many"} elements match it now: ${hits.slice(0, 8).join(", ")}. Use one of these refs, or read the page to tell them apart.`);
    const near = this.listed(5);
    throw new Error(`${what}: ${it} is no longer on the page "${this.title}". ${near ? `Closest now: ${near}.` : "Read the page to see what it has now."}`);
  }

  /** Run a browser action on the element `at` names. The driver refuses a ref whose node has left
   *  the page (a re-render replaces nodes) before it sends anything, so the element is then located
   *  in a new snapshot and the action sent once more. A note says so: the page changed since the
   *  model read it, and the one element with that role and name may not be the one it meant. */
  private async on(tool: string, what: string, at: string | null, args: Args = {}) {
    const given = this.need(at, what);
    try {
      return await this.act(tool, { ref: await this.locate(given, what), ...args });
    } catch (e) {
      if (!(e instanceof BrowserRefusal) || e.code !== "browser_ref_stale") throw e;
      const now = await this.locate(given, what, true);
      const el = this.refs.get(now);
      this.d.note(`${what}: the page replaced ${given}'s element, so this went to the one ${el ? describe(el) : "match"} there now (${now})`);
      return this.act(tool, { ref: now, ...args });
    }
  }

  async click(target: string | null | [number, number]) {
    if (Array.isArray(target)) await this.act("browser_click", { x: target[0], y: target[1] });
    else await this.on("browser_click", "click", target);
  }

  async type(at: string | null, text: string, opts: { replace?: boolean }) {
    await this.on("browser_type", "type", at, { text, replace: opts.replace || undefined });
  }

  /** "Enter", "Escape", "ctrl+a": sent to the page's focused element. */
  async key(combo: string) {
    if (!this.d.browser.has("browser_press_key")) throw new Error("page key presses need a newer driver; click the page's button instead");
    const parts = combo.split("+").map((k) => k.trim());
    const key = parts.pop()!;
    const modifiers = parts.map((m) => MODIFIERS[m.toLowerCase()] ?? m.toLowerCase());
    await this.act("browser_press_key", { key: KEY_NAMES[key.toLowerCase()] ?? key, modifiers: modifiers.length ? modifiers : undefined });
  }

  /** Choose an option of a <select>. Uses the driver's page route when it has one, otherwise the
   *  window's accessibility tree, which changes <select> values in the background. */
  async select(at: string | null, option: string) {
    if (this.d.browser.has("browser_select")) return void await this.on("browser_select", "select", at, { option });
    const given = this.need(at, "select");
    const name = this.refs.get(given)?.name;
    if (!name) throw new Error(`select: read() the page first; ${given} isn't in the latest read`);
    const n = await this.win.find(name, "ComboBox");
    if (n === null) throw new Error(`select: no list named "${name}" in the window's accessibility tree`);
    await this.win.select(n, option);
  }

  async go(url: string) {
    await this.act("browser_navigate", { url });
    this.url = url;
    this.refs.clear(); // the driver drops a tab's snapshot when the tab navigates
    this.whole = false;
  }

  /** Open a tab in the background, without touching the user's current tab. */
  async newTab(url: string): Promise<Page> {
    if (!this.d.browser.has("browser_open_tab")) throw new Error("opening tabs needs a newer driver; use p.go(url) on a tab you opened, or ask the user");
    const r = await this.act("browser_open_tab", { url }, false);
    const tabId = r.data.tab_id;
    if (!tabId) throw new Error("the browser didn't report the new tab");
    const page = new Page(this.d, this.win, this.target, { tab_id: tabId, url, title: "" }, true);
    this.d.opened.add(page);
    return page;
  }

  /** Close a tab this session opened with newTab(). The driver keeps the list of those tabs and
   *  refuses any other, so a tab bound again through w.page("its title") closes too, and the
   *  user's own tabs stay open. */
  async close() {
    try {
      await this.act("browser_close_tab", {});
    } catch (e) {
      if (!(e instanceof BrowserRefusal) || e.code !== "browser_action_unavailable") throw e;
      throw new Error("this tab wasn't opened with newTab() in this session, so it stays open: only the user closes their own tabs. Ask them to close it if it should go.");
    }
    this.d.opened.delete(this);
  }

  async tabs() {
    const { tabs } = await this.d.browserBind(this.win);
    const rows = tabs.map((t) => ({ title: t.title ?? "", url: t.url ?? "", selected: t.active === true }));
    if (!this.d.tabScoped) return rows;
    // The selected tab, then this session's own tabs as their pages last saw them.
    const own = [...this.d.opened].filter((p) => p.win.pid === this.win.pid).map((p) => ({ ...p.info(), selected: false }));
    return [...rows.filter((t) => t.selected), ...own];
  }

  /** Attach an image of the tab's viewport. Chromium doesn't paint a tab that isn't showing, so a
   *  background tab (one opened with newTab) has no image to capture; the capture would hang. */
  async screenshot() {
    if (this.openedHere) throw new Error("a background tab isn't painted, so it has no screenshot. Use p.read() for its content; screenshots work on the tab the user has selected.");
    await this.read({ screenshot: true });
  }

  /** Poll until `text` shows on the page (case-insensitive). A timeout says what the page shows
   *  instead: a sign-in wall or an error page explains the wait without another call. */
  async waitFor(text: string, timeoutMs: number): Promise<string> {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const out = await this.read({ query: text }, end); // a page that is still loading is part of the wait
      if (out.toLowerCase().includes(text.toLowerCase())) return out;
      if (Date.now() > end) {
        const [seen] = (await this.read()).split("\nactions:");
        throw new Error(`waitFor("${text}") timed out after ${timeoutMs} ms. The page shows:\n${seen.length > 700 ? `${seen.slice(0, 700)}...` : seen}`);
      }
      await sleep(250);
    }
  }
}
