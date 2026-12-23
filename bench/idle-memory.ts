// What superuse costs in memory while agent threads sit idle, before and after the launcher that
// starts Node on the first tool call.
//
//   node bench/idle-memory.ts [--before <commit>]     writes bench/out/idle-memory-<time>.json
//
// Each session is a real MCP connection that has done what a client does at startup: initialize and
// tools/list. The numbers are totals over the servers' processes, Pss + SwapPss from
// /proc/<pid>/smaps_rollup, so pages shared between them count once. `--before` is the commit to
// compare with; its plugin/ is unpacked to a temporary folder. Nothing starts a driver.

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { McpClient } from "./mcp-client.ts";
import { memoryKb, processTree } from "./proc.ts";
import { timestamp } from "./win.ts";

const REPO = path.dirname(import.meta.dirname);
const COUNTS = [1, 10, 30];
const { values } = parseArgs({ options: { before: { type: "string", default: "59cd014" } } }); // main before the launcher

async function measure(launcher: string) {
  const start = async () => {
    const t0 = performance.now();
    const client = await McpClient.start([launcher], { env: { SUPERUSE_AUDIT: "off" }, elicit: "unsupported" });
    await client.request("tools/list", {});
    return { client, ms: performance.now() - t0 };
  };
  const totalMb = (clients: McpClient[]) => Math.round(clients.flatMap((c) => processTree(c.pid)).reduce((kb, pid) => kb + memoryKb(pid), 0) / 102.4) / 10;

  const { client: first, ms } = await start();
  const sessions = [first];
  try {
    const idleMb: Record<number, number> = {};
    for (const n of COUNTS) {
      sessions.push(...(await Promise.all(Array.from({ length: n - sessions.length }, start))).map((s) => s.client));
      await sleep(2000); // startup garbage settles
      idleMb[n] = totalMb(sessions);
    }
    const call = await first.call("js", { code: "return 1" }); // no desktop call, so no driver
    await sleep(2000);
    return { idleMb, connectMs: Math.round(ms), firstCallMs: Math.round(call.ms), usedSessionMb: totalMb([first]) };
  } finally {
    await Promise.all(sessions.map((s) => s.close()));
  }
}

const old = mkdtempSync(path.join(tmpdir(), "superuse-before-"));
try {
  execFileSync("tar", ["-x", "-C", old], { input: execFileSync("git", ["-C", REPO, "archive", values.before, "plugin"], { maxBuffer: 64 << 20 }) });
  symlinkSync(path.join(REPO, "plugin/server/node_modules"), path.join(old, "plugin/server/node_modules"));
  const before = await measure(path.join(old, "plugin/server/run.sh"));
  const after = await measure(path.join(REPO, "plugin/server/run.sh"));

  console.log("| Idle sessions | Before | After |\n| --- | --- | --- |");
  for (const n of COUNTS) console.log(`| ${n} | ${before.idleMb[n]} MB | ${after.idleMb[n]} MB |`);
  for (const [name, r] of Object.entries({ before, after })) console.log(`${name}: connect ${r.connectMs} ms, first js call ${r.firstCallMs} ms, a session that has used js ${r.usedSessionMb} MB`);
  const out = path.join(REPO, "bench", "out", `idle-memory-${timestamp()}.json`);
  mkdirSync(path.dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify({ baseline: values.before, before, after }, null, 2));
  console.log(out);
} finally {
  rmSync(old, { recursive: true });
}
