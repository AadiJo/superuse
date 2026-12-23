// Real Claude Code and Codex on the superuse launcher, with a stub in place of the model.
//
//   node bench/clients-check.ts      writes bench/out/clients-check-<time>.json, exits 1 on any failure
//
// Needs no login and calls no model: each client gets an empty config folder of its own and an API
// address on this machine. The stub asks for one `js` call, then reads the result the client sends
// back. What this guards against: a client that rejects the launcher's handshake or never lists the
// tool, one whose startup messages already start Node, and a first call that doesn't come back.

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { isNodeServer } from "./proc.ts";
import { timestamp } from "./win.ts";

const REPO = path.dirname(import.meta.dirname);
const LAUNCHER = path.join(REPO, "plugin/server/run.sh");
const CODE = "return ['漢字', 6 * 7].join(' is ')";
const ANSWER = "漢字 is 42";

type Outcome = { listed: boolean; nodeBeforeCall: boolean | undefined; answered: boolean; output: string };
type Item = { type: string; name?: string; namespace?: string; tools?: Item[] };

const sse = (events: Array<{ type: string } & Record<string, unknown>>) => events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");

/** An Anthropic Messages reply with one content block. */
function anthropic(block: object, delta: object, stop: string) {
  return sse([
    { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "stub", content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: block },
    { type: "content_block_delta", index: 0, delta },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: stop }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ]);
}

/** An OpenAI Responses reply with one output item. */
const openai = (item: object) => sse([
  { type: "response.created", response: { id: "resp_1" } },
  { type: "response.output_item.done", output_index: 0, item },
  { type: "response.completed", response: { id: "resp_1", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
]);

/** Run one client against the stub and report what the stub and /proc saw. */
async function run(client: "claude" | "codex"): Promise<Outcome> {
  const home = mkdtempSync(path.join(tmpdir(), `superuse-${client}-`));
  const pidFile = path.join(home, "pid"), wrapper = path.join(home, "server.sh");
  // Records the server's pid, then becomes the launcher.
  writeFileSync(wrapper, `#!/bin/sh\necho $$ > '${pidFile}'\nexec '${LAUNCHER}'\n`, { mode: 0o755 });
  const seen: Outcome = { listed: false, nodeBeforeCall: undefined, answered: false, output: "" };

  const api = http.createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8").on("data", (d: string) => (body += d)).on("end", () => {
      const isTurn = req.method === "POST" && /\/(messages|responses)(\?|$)/.test(req.url ?? "");
      if (!isTurn) return res.writeHead(404, { "content-type": "application/json" }).end("{}");
      const request = JSON.parse(body) as { tools?: Item[] };
      const tools = (request.tools ?? []).flatMap((t) => (t.tools ? t.tools.map((x) => ({ ...x, namespace: t.name })) : [t]));
      const tool = tools.find((t) => t.name?.endsWith("js") && `${t.namespace ?? ""}${t.name}`.includes("superuse"));
      const result = body.includes("toolu_1") || body.includes("function_call_output");
      seen.answered ||= result && body.includes(ANSWER);
      const callIt = tool && !result;
      if (callIt) {
        seen.listed = true;
        seen.nodeBeforeCall ??= existsSync(pidFile) ? isNodeServer(Number(readFileSync(pidFile, "utf8"))) : undefined;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (client === "claude") {
        res.end(callIt
          ? anthropic({ type: "tool_use", id: "toolu_1", name: tool.name, input: {} }, { type: "input_json_delta", partial_json: JSON.stringify({ code: CODE }) }, "tool_use")
          : anthropic({ type: "text", text: "" }, { type: "text_delta", text: "done" }, "end_turn"));
      } else {
        res.end(openai(callIt
          ? { type: "function_call", call_id: "call_1", name: tool.name, namespace: tool.namespace, arguments: JSON.stringify({ code: CODE }) }
          : { type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] }));
      }
    });
  });
  await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;

  // Nothing of the user's: no inherited client settings, config folders, sign-in or proxies.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(SUPERUSE_|CLAUDE|ANTHROPIC_|CODEX_|OPENAI_)|_proxy$/i.test(k)));
  writeFileSync(path.join(home, "config.toml"), `model = "stub"\nmodel_provider = "stub"
[model_providers.stub]\nname = "stub"\nbase_url = "${url}/v1"\nwire_api = "responses"\nrequest_max_retries = 0\nstream_max_retries = 0
[mcp_servers.superuse]\ncommand = "${wrapper}"\ndefault_tools_approval_mode = "approve"\n`);
  const args = client === "claude"
    ? ["-p", "go", "--strict-mcp-config", "--mcp-config", JSON.stringify({ mcpServers: { superuse: { command: wrapper } } }), "--allowedTools", "mcp__superuse__js", "--no-session-persistence"]
    : ["exec", "--skip-git-repo-check", "--ephemeral", "-s", "read-only", "go"];
  const proc = spawn(client, args, {
    cwd: home, stdio: ["ignore", "pipe", "pipe"],
    env: { ...env, CLAUDE_CONFIG_DIR: home, CODEX_HOME: home, ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: "stub", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", ENABLE_TOOL_SEARCH: "false" },
  });
  for (const s of [proc.stdout, proc.stderr]) s.on("data", (d: Buffer) => (seen.output += d));
  const timer = setTimeout(() => proc.kill("SIGKILL"), 60_000);
  await new Promise((r) => proc.on("close", r));
  clearTimeout(timer);
  api.closeAllConnections();
  api.close();
  rmSync(home, { recursive: true, force: true });
  return seen;
}

const clients = ["claude", "codex"] as const;
const outcomes = await Promise.all(clients.map(run));
const results = clients.flatMap((client, i) => {
  const o = outcomes[i];
  return [
    { case: `${client}: lists the js tool`, ok: o.listed },
    { case: `${client}: runs no Node before the first call`, ok: o.nodeBeforeCall === false },
    { case: `${client}: gets the first call's result`, ok: o.answered },
  ];
});
for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.case}`);
const failed = results.filter((r) => !r.ok);
if (failed.length) for (const [i, client] of clients.entries()) console.log(`--- ${client}\n${outcomes[i].output.slice(-1500)}`);
const out = path.join(REPO, "bench", "out", `clients-check-${timestamp()}.json`);
mkdirSync(path.dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify({ results, outcomes }, null, 2));
console.log(`${results.length - failed.length}/${results.length} passed; ${out}`);
process.exit(failed.length ? 1 : 0);
