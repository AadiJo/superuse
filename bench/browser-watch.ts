// Shared pieces of the browser attach checks (browser-attach.ts, browser-prompt.ts): a watch for
// the browser's "Allow remote debugging?" prompt, this checkout's browser services, plugin-server
// sessions with a driver-call trace, and how long the foreground left the user's window.

import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { browserService } from "../plugin/server/driver.ts";
import { setTimeout as sleep } from "node:timers/promises";
import { McpClient, textOf, type Structured } from "./mcp-client.ts";
import { desktopSpawnEnv, encode, listWindows, POWERSHELL, ps, type Sampler } from "./win.ts";

export const REPO = path.dirname(import.meta.dirname);
export const OUT = path.join(REPO, "bench", "out");
export const EXE = process.env.SUPERUSE_DRIVER ?? path.join(REPO, "plugin/driver/superuse-driver.exe");
export const SERVICE = browserService(EXE).pipe.split("\\").at(-1)!;

/** One prompt window: when it showed and when it closed, in epoch milliseconds on Windows' clock. */
export type Prompt = { hwnd: number; shown: number; closed?: number };

// A compiled loop, because the driver answers a prompt about 50 ms after it shows and a PowerShell
// loop is too slow to see that. It lists top-level windows every 5 ms and prints a line when a
// prompt shows ("+ hwnd ms") or closes ("- hwnd ms"). Only that one title is ever matched.
const WATCH = String.raw`
Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
public static class SuperusePrompts {
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  public static void Watch() {
    var open = new HashSet<long>();
    var text = new StringBuilder(256);
    Console.Out.WriteLine("ready"); Console.Out.Flush();
    while (true) {
      var now = new HashSet<long>();
      EnumWindows((h, l) => {
        if (!IsWindowVisible(h)) return true;
        text.Length = 0; GetWindowText(h, text, 256);
        if (text.ToString().IndexOf("remote debugging", StringComparison.OrdinalIgnoreCase) >= 0) now.Add(h.ToInt64());
        return true;
      }, IntPtr.Zero);
      long ms = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
      foreach (var h in now) if (!open.Contains(h)) Console.Out.WriteLine("+ " + h + " " + ms);
      foreach (var h in open) if (!now.Contains(h)) Console.Out.WriteLine("- " + h + " " + ms);
      Console.Out.Flush();
      open = now;
      Thread.Sleep(5);
    }
  }
}
"@
[SuperusePrompts]::Watch()`;

/** Records every "Allow remote debugging?" prompt that shows while it runs, with its lifetime. */
export class PromptWatch {
  /** Every prompt seen, oldest first. */
  readonly prompts: Prompt[] = [];
  private readonly proc: ChildProcess;

  private constructor(proc: ChildProcess) { this.proc = proc; }

  static async start(): Promise<PromptWatch> {
    const proc = spawn(POWERSHELL, ["-NoProfile", "-NonInteractive", "-EncodedCommand", encode(WATCH)], { stdio: ["ignore", "pipe", "ignore"], env: await desktopSpawnEnv() });
    const watch = new PromptWatch(proc);
    const ready = Promise.withResolvers<void>();
    createInterface({ input: proc.stdout! }).on("line", (line) => {
      const [kind, hwnd, ms] = line.trim().split(" ");
      if (kind === "ready") ready.resolve();
      else if (kind === "+") watch.prompts.push({ hwnd: Number(hwnd), shown: Number(ms) });
      else if (kind === "-") {
        const prompt = watch.prompts.findLast((p) => p.hwnd === Number(hwnd) && p.closed === undefined);
        if (prompt) prompt.closed = Number(ms);
      }
    });
    await ready.promise;
    return watch;
  }

  /** How many prompts there are so far. Slice `prompts` from this mark to get the ones after it. */
  mark() { return this.prompts.length; }

  /** Prompts that are open now. A prompt still open after its attach returned needs a person. */
  open() { return this.prompts.filter((p) => p.closed === undefined); }

  stop() { this.proc.kill("SIGKILL"); }
}

/** What an attach's prompts cost: how many showed, the longest one's lifetime, and how many stayed
 *  open (those need a person). */
export function promptSummary(prompts: Prompt[]) {
  return {
    shown: prompts.length,
    open_ms: prompts.flatMap((p) => (p.closed === undefined ? [] : [p.closed - p.shown])),
    left_open: prompts.filter((p) => p.closed === undefined).length,
  };
}

/** Milliseconds the foreground was away from the window that had it at the first sample. */
export function foregroundAwayMs(sampler: Sampler): number {
  const s = sampler.samples;
  let away = 0;
  for (let i = 1; i < s.length; i++) if (s[i - 1].fg !== s[0].fg) away += (s[i].t - s[i - 1].t) * 1000;
  return Math.round(away);
}

/** Browser services running from this driver exe, whichever build started them. `stop` ends them.
 *  Windows keeps running the old image of an exe while a process started from that path is alive,
 *  so a service left from before a rebuild would make a run test the old code. Stopping the service
 *  also closes its DevTools connections, so the next attach opens a new one and the browser asks. */
export async function services(stop = false): Promise<number> {
  const out = await ps(`$p = @(Get-CimInstance Win32_Process -Filter "Name='superuse-driver.exe'" | Where-Object { $_.ExecutablePath -like '*${EXE.replaceAll("/", "\\")}' -and $_.CommandLine -like '* serve *superuse-browser-*' })
${stop ? "$p | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }" : ""}
$p.Count`);
  return Number(out.trim()) || 0;
}

/** What this checkout's running browser service costs while it waits: its memory in MB and the
 *  CPU seconds it has used since it started. Undefined when no service is running. */
export async function serviceCost(): Promise<{ working_set_mb: number; cpu_s: number } | undefined> {
  const out = await ps(`$p = Get-CimInstance Win32_Process -Filter "Name='superuse-driver.exe'" | Where-Object { $_.ExecutablePath -like '*${EXE.replaceAll("/", "\\")}' -and $_.CommandLine -like '* serve *superuse-browser-*' } | Select-Object -First 1
if ($p) { "$([math]::Round($p.WorkingSetSize / 1MB, 1)) $([math]::Round(($p.KernelModeTime + $p.UserModeTime) / 1e7, 2))" }`);
  const [mb, cpu] = out.trim().split(" ").map(Number);
  return Number.isFinite(mb) && Number.isFinite(cpu) ? { working_set_mb: mb, cpu_s: cpu } : undefined;
}

export type Call = { driver: string; ms: number; ok: boolean };

/** The driver calls a server has traced so far, in order. */
export const driverCalls = (trace: string): Call[] =>
  readFileSync(trace, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Partial<Call>)
    .filter((e): e is Call => typeof e.driver === "string");

const traces = mkdtempSync(path.join(tmpdir(), "superuse-attach-"));

/** One plugin server, as an agent session, with its own driver-call trace. `apps` are the apps it
 *  may control; `vars` cross into the Windows driver processes too. */
export async function session(name: string, apps: string, vars: Record<string, string> = {}) {
  const trace = path.join(traces, `${name}.jsonl`);
  writeFileSync(trace, ""); // the server creates it on its first driver call
  // WSLENV carries `vars` into the Windows processes; driver.ts keeps what's there.
  const client = await McpClient.start(["node", path.join(REPO, "plugin/server/main.ts")], {
    env: { SUPERUSE_AUDIT: "off", SUPERUSE_TRACE: trace, SUPERUSE_BROWSERS: "tab", SUPERUSE_APPS: apps, SUPERUSE_DRIVER: EXE, ...vars, WSLENV: Object.keys(vars).join(":") },
  });
  return { name, trace, client };
}
export type Session = Awaited<ReturnType<typeof session>>;

/** Close test tabs a run left open in the user's browser, by their tab-strip Close buttons, and
 *  return how many. Only tabs whose title starts with `marker` are touched: any other tab may be
 *  the user's. `windowTitle` picks the browser's windows, as the checks' --title does. */
export async function closeTestTabs(windowTitle: string, marker: string): Promise<number> {
  let closed = 0;
  await using c = await McpClient.start([EXE, "mcp"], { env: { ...(await desktopSpawnEnv()), DO_NOT_TRACK: "1", WSLENV: "DO_NOT_TRACK" } });
  const indent = (line: string) => line.length - line.trimStart().length;
  for (const w of (await listWindows(true)).filter((x) => x.title.includes(windowTitle) && x.cls.startsWith("Chrome_WidgetWin"))) {
    for (let i = 0; i < 5; i++) {
      const { result } = await c.call("get_window_state", { pid: w.pid, window_id: w.hwnd, include_screenshot: false, max_elements: 600 });
      const d: Structured = result.structuredContent ?? JSON.parse(textOf(result));
      const lines = (d.tree_markdown ?? "").split(/\r?\n/);
      const hit = lines.findIndex((l) => l.includes("TabItem") && l.includes(`"${marker}`));
      if (hit < 0) break;
      // The tab's own Close button: one of the next few rows, nested under the tab.
      const close = lines.slice(hit + 1, hit + 6).find((l) => indent(l) > indent(lines[hit]) && l.includes('Button "Close"'));
      const row = close?.match(/\[(\d+)\]/)?.[1];
      if (!row) break;
      await c.call("click", { element_token: `${d.snapshot_id}:${row}` });
      closed++;
      await sleep(1000);
    }
  }
  return closed;
}
