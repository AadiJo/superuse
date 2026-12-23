# Superuse

Windows computer use for MCP clients: one sandboxed `js` tool over a background-input UI Automation driver. It runs in WSL2 on Windows 11 (x64). `README.md` covers the design, layout and privacy model.

## Setting Superuse up for the user

Use this when the user asks you to install, configure, update or repair Superuse. Each step ends on its done-condition.

1. **Permanent checkout.** Clients run Superuse in place from this checkout. Neither Claude Code nor Codex copies it, so it has to outlive your session, and what they run is whatever commit it is on. If this is a git worktree (`git rev-parse --git-dir` differs from `--git-common-dir`) or a temp directory, clone it into `~/.local/share/superuse/source` at the commit you're on: `git clone <this checkout> ~/.local/share/superuse/source`, `git -C ~/.local/share/superuse/source checkout <output of git rev-parse HEAD here>`, then `git -C ~/.local/share/superuse/source remote set-url origin https://github.com/AadiJo/superuse`. Cloning from the checkout keeps local commits; commit uncommitted changes the user wants first. If that folder already holds something else, ask the user where to clone. Work from the permanent checkout from here on, and don't switch it to other branches: that changes what the clients run. Done when you're in a checkout that isn't a worktree or temp folder.
2. **Install.** Run `scripts/install.sh --json`, with `--clients=claude`, `--clients=codex` or both when the user named their client (without it, setup picks the installed ones). It downloads what's missing, registers the clients, and tests the server. Done when the report's `outcome` is `server_verified` or `restart_required`, or the remaining checks need the user.
3. **Fix what the report lists.** Each check with status `action` or `fail` carries a `next` step. Do the ones you can, rerun install, and repeat. Give the user the steps only they can do (`gh auth login`, the browser's remote-debugging toggle), word for word. Two checks say whether the install is current:
   - `update` compares the checkout with its origin's default branch. On `UPDATE_BEHIND`, pull as its `next` step says and rerun install. Install never pulls.
   - each `client:` check names the folder, version, commit and driver that client runs. `CLAUDE_OTHER_CHECKOUT` or `CODEX_STALE` means the client runs another checkout, and the evidence says which one and how far behind it is. Installing from this checkout points the client here.
4. **Access choices.** The `policy` check shows what is already allowed. Ask the user once, in one message, about what isn't settled and what their task needs:
   - which apps Superuse may control without asking. Clients that can't show approval prompts need this (`claude -p`, T3 Code);
   - whether Superuse may briefly take the real mouse and focus when background input fails;
   - whether `w.page()` may use their running, logged-in browser, and how much of it: only the selected tab and tabs Superuse opens (`tab`), or every tab (`attach`).

   Rerun install with exactly the approved answers: `--allow-apps=TestPad,Calculator`, `--foreground=allow|ask|deny`, `--browsers=tab|attach|off`. Wildcards (`--allow-apps=*`), tab and attach come only from the user's own words. Done when every choice is either answered or left at its default by the user.
5. **Prove it.** With `restart_required`, tell the user to start a new session of that client (or run `/reload-plugins` in Claude Code). Sessions that were already open keep the older tool description until then, and the older server if they have used it. In a session that has Superuse loaded, call the `js` tool with `return (await desktop.windows()).length`. If the user turned the browser on, also run `scripts/doctor.sh --verify` with the browser open. Done when the client the user named returns a number from that call, and `browser` reads `BROWSER_VERIFIED` or `BROWSER_DISABLED`.

Finish by telling the user the outcome, what you verified, and anything still waiting on them. `scripts/doctor.sh` rechecks everything later without changing anything.

To update an install later: `git pull --ff-only origin main` in the permanent checkout, rerun `scripts/install.sh --json`, then start new client sessions. `claude plugin list` is not the place to check the result. It prints Claude's install record, and Claude loads the folder. Read the `client:` lines of `scripts/doctor.sh` instead.

## Working on Superuse

- Checks: `node bench/server-check.ts` (sandbox and policy), `node bench/sessions-check.ts` (launcher handoff, and isolation between sessions running at once), `node bench/clients-check.ts` (real Claude Code and Codex on the launcher, with a stub model and throwaway config), `node bench/idle-memory.ts` (memory of idle sessions), `node bench/ui-check.ts` (window API on fixture windows; sends input, so run it on an idle desktop), `node bench/acceptance.ts` (driver checks on real apps; also sends input), `node bench/setup-check.ts` (installer, in isolated client config), `node bench/browser-attach.ts` and `node bench/tab-scope.ts` (browser attach and tab scope, on the user's own open browser), `npm run typecheck` at the root and in `plugin/server`.
- After editing `plugin/server/handshake.ts` (the tool description and instructions), run `node plugin/server/handshake.ts` and commit `handshake.txt`: the launcher sends that file. CI fails when it's stale.
- `plugin/server/run.sh` answers the messages Claude Code and Codex send at startup and starts Node on anything else. When a client adds a startup message, `node bench/clients-check.ts` fails; teach the launcher that message.
- Bump `version` in `plugin/.claude-plugin/plugin.json` whenever the server, skill, launcher, dependencies or driver pin change. The server and setup read it from there.
- Windows keeps running the old image of `superuse-driver.exe` while any process started from that path is alive, and the shared browser service outlives the server that started it. After rebuilding the driver, stop this checkout's driver processes before you test it. `node bench/browser-attach.ts` stops the browser service itself.
- Editing `driver/` or `scripts/build-driver.sh` changes the driver's source fingerprint. Installs then need `--build`, until a maintainer runs `node scripts/release-driver.ts --publish` and commits the new `driver/release.json`.
- Agent sessions export `CLAUDE_CONFIG_DIR`, which beats `HOME`. A test that only changes `HOME` edits the user's real Claude config. Set `CLAUDE_CONFIG_DIR` and `CODEX_HOME` too, as `bench/setup-check.ts` does.
