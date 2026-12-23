<p align="center"><img src="assets/icon.png" alt="Superuse icon" width="128"></p>

<h1 align="center">Superuse</h1>

Windows computer use for Claude Code. Claude gets one MCP tool, `js`, and writes short JavaScript programs against a `desktop` API: bind a window, read its accessibility tree, click, type, set values, walk menus, and check the result, several steps per call. Input goes to the target window in the background, so your mouse and focus stay yours.

On a 9-task Windows suite, three of them across several apps, Claude on this stack finished tasks in a median 12 s at $0.09 each, and the cursor never moved. On Codex's own computer-use runtime the same tasks took Claude 45 s at $0.26, and it moved the cursor in 24 of 27 runs (`research/08-experiments.md`).

## Install (WSL)

Point your agent at this repo and say "configure this for me". `AGENTS.md` walks it through setup. Or run it yourself from a permanent clone:

```bash
scripts/install.sh                    # Claude Code and Codex, whichever are installed
scripts/install.sh --clients=codex    # just one
scripts/doctor.sh                     # check an install without changing it; --verify drives a test app
```

The installer finds Node 24+ or downloads one for Superuse, installs the server's one dependency, and downloads the driver release that `driver/release.json` pins, checking its SHA-256. The repo is private, so the download needs `gh auth login`. It only downloads a release built from the checkout's driver sources. `--build` compiles the driver from source instead, which needs Rust, and is the only way to install while those sources have no release. Then the installer registers Superuse with each client through the client's own CLI, records the Node it used for GUI-launched clients, and starts the server once to prove it works. Reruns repair what's stale and leave everything else alone, including your policy file. The report ends on `server_verified`, or `restart_required` when a client needs a new session to load the change.

### What a client runs, and how to update it

Both clients run Superuse out of the checkout you installed from. Claude Code reads that checkout's `plugin/` folder at every session start and on `/reload-plugins`. Codex starts `plugin/server/run.sh` from it. Neither keeps a copy of its own, so a client runs whatever commit that checkout is on, and falls behind when the checkout does.

`claude plugin list` can show an older version than the one that runs. It prints Claude's install record, which changes only on `claude plugin update`, and Claude loads the folder, not the record or the copy under `~/.claude/plugins/cache`. `scripts/doctor.sh` prints the folder, version, commit and driver each client runs. It also asks the checkout's origin for its latest commit and reports `UPDATE_BEHIND` when the checkout lacks it.

To update, pull in that checkout, rerun the installer, and start a new session in each client:

```bash
git pull --ff-only origin main && scripts/install.sh
```

Install from a clone you leave on `main`. A checkout you also develop in changes what your clients run every time you switch branches.

Other MCP clients run `plugin/server/run.sh` as a stdio server with no arguments; the report prints the full path.

An agent session that never uses the desktop costs under 0.2 MB. `run.sh` is a small shell that answers the client's handshake, and it turns into the Node server (about 45 MB, plus the driver) on the first tool call. Each session is one process of its own, with its own sandbox, approvals and driver, and it ends with its client.

Several sessions can work at once. Each one's agent cursor carries a label, the client's name and the lowest free number (`Claude Code 2`), so you can tell them apart. Set `SUPERUSE_AGENT` in a session's environment to pick the label yourself.

It also works when WSL itself runs outside your desktop, as it does when a boot-time task, a service or SSH started it. Windows programs started from such a WSL land in Session 0, where there is no desktop to drive. The server then registers a scheduled task named `Superuse desktop session (<distro>)`, which holds one idle `wsl.exe` in your desktop session, and starts the driver through it. The driver then runs at medium integrity, the level of ordinary desktop apps. The task has no trigger, runs only while you are signed in, and is safe to delete. `scripts/doctor.sh` shows which way the driver is started.

Requirements: Windows 11 with WSL2 (x64). Rust only for `--build`.

## Approvals and privacy

- The first time Claude binds an app, Claude Code asks you to allow it. "Always allow" writes the app to `~/.config/superuse/policy.json`, which you can edit by hand (`allow`, `deny`, `foreground`); edits apply to running sessions. `"allow": ["*"]` approves every app, and `"foreground": "allow"` skips the foreground prompt.
- `"browsers"` lets `w.page()` reach web pages in a running Chrome, Edge or Helium over the browser's own DevTools, with your logged-in profile. `"tab"` limits Claude to the tab you have selected and tabs it opens itself: it can't list, search or bind your other tabs. `"attach"` reaches every tab. The limit is Superuse's own. The browser has one debugging switch for the whole browser, so its prompt still names the whole browser, and an approved browser window's tab strip stays readable through the accessibility tree. It needs the browser's remote debugging toggle (`chrome://inspect/#remote-debugging`) on. The browser shows "Allow remote debugging?" for every new DevTools connection, and the driver answers it on whichever browser window shows it, without the mouse: the prompt is up for about 0.6 s in Chrome and Helium, which ignore a press sooner than that, and about 0.05 s in Edge. Every agent session's page calls go through one shared browser service that keeps a single connection per browser, so that prompt shows once, not once per session. The service closes the connection when it exits, eight hours after the last session that used it has gone, so the browser asks about once a day. Off by default.
- Some clients never show these prompts. T3 Code declines them automatically, so use the policy file there (`scripts/install.sh --allow-apps=TestPad,Calculator` adds apps to it).
- Until you approve an app, Claude sees its name but none of its window titles.
- Terminals, password managers, security prompts and other agents are blocked unless the policy file's `allow` names them by exact key (`"*"` doesn't lift these blocks).
- `{foreground: true}` (real cursor and focus) asks first by default.
- Every action is logged, without typed text, to `~/.local/state/superuse/actions.jsonl`.
- Model code runs in a QuickJS sandbox with no filesystem, network or process access.

Headless runs (`claude -p`) can't show prompts. Pre-approve apps there with `SUPERUSE_APPS=TestPad,Calculator`.

## Layout

| Path | What |
| --- | --- |
| `plugin/` | The Claude Code plugin: `server/` (MCP server), `skills/computer-use/`, `driver/` (built exe, not in git) |
| `driver/` | Our hard fork of Cua Driver (Rust): source, release pin, `NOTES.md` on what we changed and why |
| `scripts/` | `install.sh`, `doctor.sh` and the setup they run; `release-driver.ts` publishes a driver build |
| `bench/` | End-to-end benchmark on the real desktop, plus `server-check.ts` for the sandbox and policy and `ui-check.ts` for the window API |
| `research/` | Research reports (`00-synthesis.md` first) and experiment results (`08-experiments.md`) |
| `assets/` | Project icon |

Server checks: `node bench/server-check.ts` (sandbox and policy, read-only on the desktop), `node bench/sessions-check.ts` (the launcher, and isolation between sessions running at once; read-only on the desktop), `node bench/clients-check.ts` (real Claude Code and Codex on the launcher, with a stub model), `node bench/ui-check.ts` (the window API on fixture windows; sends input, so keep the desktop idle) and `node bench/desktop-session.ts` (a server started outside the desktop session). Setup checks: `node bench/setup-check.ts` (fresh clones in isolated client config), and `node scripts/setup/driver.ts`, which fails while the driver sources have no release to install. CI runs it on `main`. Driver checks: `node bench/acceptance.ts`. Codex app baseline: `bench/codex_app_wizard.sh`. Type check: `npm run typecheck` in `plugin/server`, and at the repo root for the `bench/` and `fork/` scripts.
