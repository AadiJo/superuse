// What Linux says about a running superuse server: which program it is, what it holds, what it costs.

import { readdirSync, readFileSync, readlinkSync } from "node:fs";

/** Whether `pid` is the Node server. A session that hasn't used a tool is still the launcher, a shell. */
export const isNodeServer = (pid: number) => readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").some((arg) => arg.endsWith("/main.ts"));

/** `pid` and every process under it. */
export function processTree(pid: number): number[] {
  const children = readdirSync(`/proc/${pid}/task`).flatMap((tid) => readFileSync(`/proc/${pid}/task/${tid}/children`, "utf8").split(" ").filter(Boolean).map(Number));
  return [pid, ...children.flatMap(processTree)];
}

/** Memory `pid` accounts for, in kB: its own pages plus its share of shared ones, in RAM and in swap. */
export function memoryKb(pid: number): number {
  const rollup = readFileSync(`/proc/${pid}/smaps_rollup`, "utf8");
  const field = (name: string) => Number(rollup.match(new RegExp(`^${name}:\\s+(\\d+)`, "m"))?.[1] ?? 0);
  return field("Pss") + field("SwapPss");
}

/** The number at the end of `pid`'s cursor label: the slot socket it listens on
 *  (plugin/server/agent-label.ts). Undefined while it holds none. */
export function agentNumber(pid: number): number | undefined {
  const slots = new Map<string, number>(readFileSync("/proc/net/unix", "utf8").split("\n").flatMap((l) => {
    const m = l.match(/ (\d+) @superuse-agent-\d+-(\d+)$/); // inode, then the socket name
    return m ? [[`socket:[${m[1]}]`, Number(m[2])] as const] : [];
  }));
  return readdirSync(`/proc/${pid}/fd`)
    .map((fd) => { try { return slots.get(readlinkSync(`/proc/${pid}/fd/${fd}`)); } catch { return undefined; } })
    .find((n) => n !== undefined);
}
