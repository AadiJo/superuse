// Runs inside the QuickJS sandbox before any model code. Model code sees `desktop`, `log`, `console`
// and `setTimeout`. Its only way out of the sandbox is `host(method, argsJson)`, captured below and
// removed from the global object; the host validates every call (desktop.ts).
//
// API calls run one at a time in the order they were written, whether or not the model awaits
// them: `w.setValue(...); await w.menu(...)` must not race. A call's arguments may be promises
// (an un-awaited `w.find(...)`); they resolve inside the queue, just before the call runs.
// Calls queued by a js call that timed out are cancelled, not run later behind the next call.
//
// A js call that fails reports the statement it failed at ("  at: ..."), because the engine's own
// messages ("not a function", "cannot read property of null") don't name what was called or read.
(() => {
  const host = globalThis.__superuse_host;
  delete globalThis.__superuse_host;

  const METHODS = ["state", "find", "click", "setValue", "select", "type", "key", "drag", "menu", "screenshot", "waitFor"];
  const PAGE_METHODS = ["read", "find", "click", "type", "key", "select", "go", "close", "tabs", "waitFor", "screenshot"];
  const isThenable = (x) => !!x && typeof x.then === "function";
  const message = (e) => (e && typeof e.message === "string" ? e.message : String(e));
  const show = (v) => {
    if (typeof v === "string") return v;
    try { return JSON.stringify(v); } catch { return String(v); }
  };

  let tail = Promise.resolve();
  let epoch = 0; // bumped when a timed-out js call's queue is abandoned
  let pending = []; // every API call and log() started during the current js call
  let errors = []; // failures of API calls: {message, seen()}; reported unless the model handled them
  let logs = [];
  let nextHandle = 0;
  let source = []; // the running js call's code as evaluated, by line

  /** "\n  at: <statement>" for a stack that runs through the running js call's own code. That code
   *  is the function __superuse_run names RUN, so its frame is told apart from frames of functions
   *  an earlier call defined, whose line numbers belong to that call's code. A failure inside such
   *  a function, or after an `await` in a nested one, has no RUN frame and gets no location. */
  const RUN = "__js";
  const RUN_FRAME = /at __js \(js:(\d+):(\d+)\)/;
  function where(stack) {
    const m = RUN_FRAME.exec(stack || "");
    const line = m && m[1] > 1 && source[m[1] - 1]; // line 1 is the wrapper, never the model's code
    if (!line) return "";
    const col = m[2] - 1, end = line.indexOf(";", col);
    const text = line.slice(line.lastIndexOf(";", col - 1) + 1, end < 0 ? line.length : end).trim();
    return text ? `\n  at: ${text.length > 120 ? `${text.slice(0, 120)}...` : text}` : "";
  }

  function call(method, args) {
    const queuedIn = epoch;
    const site = new Error().stack; // where the model's code made this call
    const cancelled = () => { throw new Error("cancelled: the js call that queued this timed out"); };
    const run = tail.then(async () => {
      if (queuedIn !== epoch) cancelled();
      const resolved = await Promise.all(args.map((a) => (isThenable(a) ? a : Promise.resolve(a))));
      if (queuedIn !== epoch) cancelled();
      try {
        return JSON.parse(await host(method, JSON.stringify(resolved)));
      } catch (e) {
        if (e && typeof e === "object") e.site = site; // a host error's own stack has no model frames
        throw e;
      }
    });
    tail = run.then(() => {}, () => {});
    // A failure is reported only if the model never awaited or attached a handler to this call
    // (awaiting runs `then`), so `try { await w.find(...) } catch {}` stays quiet. Failures of an
    // abandoned (timed-out) run's calls belong to that run, not the next one.
    let observed = false;
    pending.push(run.then(() => {}, (e) => { if (queuedIn === epoch) errors.push({ message: message(e) + where(site), seen: () => observed }); }));
    return {
      then: (ok, err) => { observed = true; return run.then(ok, err); },
      catch: (err) => { observed = true; return run.catch(err); },
      finally: (f) => { observed = true; return run.finally(f); },
    };
  }

  /** Resolve promises the model returned without awaiting, e.g. `return [desktop.windows(), w.state()]`. */
  async function settle(v) {
    if (isThenable(v)) v = await v;
    if (Array.isArray(v)) return Promise.all(v);
    if (v && typeof v === "object" && Object.values(v).some(isThenable)) {
      const entries = await Promise.all(Object.entries(v).map(async ([k, x]) => [k, await x]));
      return Object.fromEntries(entries);
    }
    return v;
  }

  function methodsFor(handle) {
    const m = {};
    for (const name of METHODS) m[name] = (...a) => call(`w.${name}`, [handle, ...a]);
    m.page = (query) => bindPage((h) => call("w.page", [handle, h, query]));
    return m;
  }

  function pageMethodsFor(handle) {
    const m = {};
    for (const name of PAGE_METHODS) m[name] = (...a) => call(`p.${name}`, [handle, ...a]);
    m.newTab = (url) => bindPage((h) => call("p.newTab", [handle, h, url]));
    return m;
  }

  /** What a window or page binding offers before it's awaited: its methods, which queue behind the
   *  binding, and a promise's then/catch/finally, so `desktop.window("A").catch(() => null)` and
   *  `w.page("Inbox").catch(() => w.page())` work. Awaiting yields the methods plus `info`. */
  function unbound(binding, methods) {
    const bound = () => binding.then((info) => Object.freeze({ ...info, ...methods, toJSON: () => info }));
    return Object.freeze({
      ...methods,
      then: (ok, err) => bound().then(ok, err),
      catch: (err) => bound().catch(err),
      finally: (f) => bound().finally(f),
    });
  }

  /** Like bindWindow, for a browser tab: usable with or without `await`. */
  function bindPage(start) {
    const handle = ++nextHandle;
    return unbound(start(handle), pageMethodsFor(handle));
  }

  /** `desktop.window(...)` and `desktop.open(...)` work with or without `await`: methods queue behind the
   *  binding, and awaiting yields the same methods plus {pid, id, app, title}. */
  function bindWindow(method, args) {
    const handle = ++nextHandle;
    return unbound(call(method, [handle, ...args]), methodsFor(handle));
  }

  const desktop = Object.freeze({
    windows: (filter) => call("desktop.windows", [filter]),
    window: (query) => bindWindow("desktop.window", [query]),
    open: (name, opts) => bindWindow("desktop.open", [name, opts]),
    sleep: (ms) => call("desktop.sleep", [ms]),
  });

  function log(...args) {
    const slot = logs.push("") - 1;
    pending.push(Promise.all(args.map(settle)).then(
      (vals) => { logs[slot] = vals.map(show).join(" "); },
      (e) => { logs[slot] = `log() argument failed: ${message(e)}`; }));
  }

  const fixed = (name, value) => Object.defineProperty(globalThis, name, { value, writable: false, configurable: false });
  fixed("desktop", desktop);
  fixed("console", Object.freeze({ log, info: log, warn: log, error: log }));
  // `log` is the one API name models also give their own variables (`const log = []`, a window
  // called log), and a top-level declaration is an assignment to this global (sandbox.ts). So the
  // model's value shadows the function until it assigns null or the context is reset; console.log
  // keeps printing either way.
  let ownLog;
  Object.defineProperty(globalThis, "log", { get: () => ownLog ?? log, set: (v) => { ownLog = v ?? undefined; }, configurable: false });
  // Delays are capped host-side: reads already wait for the UI to settle.
  fixed("setTimeout", (fn, ms) => { call("desktop.sleep", [ms]).then(() => fn()); });

  /** Called by the host once per js call with the model's code wrapped in an async function. */
  fixed("__superuse_run", async (fn) => {
    pending = []; errors = []; logs = [];
    Object.defineProperty(fn, "name", { value: RUN });
    source = fn.toString().split("\n"); // starts on the evaluated script's first line, so lines agree
    let value, error = null;
    try { value = await settle(await fn()); } catch (e) { error = message(e) + where((e && e.site) || (e && e.stack)); }
    for (let i = 0; i < 5 && pending.length; i++) { // un-awaited calls and logs finish first
      const batch = pending;
      pending = [];
      await Promise.all(batch);
    }
    const unhandled = errors.filter((x) => !x.seen()).map((x) => x.message);
    return JSON.stringify({ value: value === undefined ? null : show(value), hasValue: value !== undefined, error, errors: unhandled, logs });
  });

  /** After a timed-out call: cancel everything it queued, and let new calls start right away. */
  fixed("__superuse_reset_queue", () => { epoch++; tail = Promise.resolve(); });
})();
