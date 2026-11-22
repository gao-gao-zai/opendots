# OpenDots

English | [简体中文](README.zh-CN.md)

OpenDots is an open-source, local-first multi-agent orchestration tool. Long-lived **Dots**, each with its own memory, manage the **Agents** that do the actual work. Agents run on external coding agents such as Codex, Claude Code and DeepSeek Harness, with your own accounts and API keys.

The idea is borrowed from OpenAI's dots. Unlike dots, OpenDots is not tied to any model vendor and has no cloud computers. Everything runs on your own computer, and a Dot's memory is a set of Markdown files that you can open and edit, with version history. Dots can call any model API you configure, or run on Codex or Claude.

> 0.1.0 is the first release. The web UI, the tray and all messages are in Chinese only for now. See [Status](#status) for what has and has not been tested with real models and on real machines.

## How it works

```
You
├─ General Dot ──work order──▶ Specialist Dot (owns a repository or module)
│                                └─ Agents (Codex / Claude Code / DeepSeek Harness / other ACP agents)
└─ You can also talk to a specialist Dot directly, or operate any Agent yourself
```

A Dot only manages: it breaks work down, dispatches Agents, follows up, reviews what comes back and decides what to remember. It never edits files or runs commands, and it does not read source code. It reads project structure and documentation, and sends an Agent when it needs to know what the code does. Each Dot has a single continuous conversation and only sees the condensed reports that Agents hand back, so it uses few tokens. Dispatching an Agent returns immediately, so you can step in at any time.

Orchestration is the core of the project. Every Agent is recorded in an event-sourced task system: state survives a restart, an interrupted Agent session can be resumed (the Dot decides whether to continue), the same job is not dispatched twice, and Agents that get stuck or go in circles are caught by a watchdog and by periodic patrols.

Project Agents work in git worktrees. OpenDots makes the commits for them, runs the project's checks in a sandbox, checks that the changes stay within the declared scope, and merges only when the checks pass. Agents run sandboxed by default; full access needs your approval, and only you can answer approvals.

Codex also supports **computer tasks** without a project or workspace. Each gets a dedicated working directory, defaults to read-only with external networking off, and uses no Git initialization, project checks or commits. Working files remain until you explicitly clean them up. See the [projectless Agent design](docs/projectless-agent-design.md).

## What 0.1.0 includes

**Dots**

- One General Dot, which hands work orders to specialist Dots. The hierarchy (you → General Dot → specialist Dots → Agents) is enforced by the tools each Dot gets. Only you create specialist Dots.
- Work orders with an A2A-style lifecycle and a plan; messages between Dots; an append-only status board.
- Two kinds of "brain": call a model API directly (through pi's `pi-ai` and `pi-agent-core`; any provider in pi-ai's model catalog, or a custom base URL), or run on Codex (App Server) or Claude (through `claude-runner`).
- Between compactions a Dot's context is only appended to, never rewritten, so the cached prompt prefix stays valid.
- Concise replies and shared platform Skills across all three brain types, with model routing and a Claude-design/Codex-build workflow. Model cards distinguish user preferences, official claims and community observations. Cross-model work needs your approval; design versions, consultation limits and stages are tracked. See [usage and limits](docs/dot-skills-implementation.md) (Chinese).

**Agents**

- Codex, Claude Code (through `claude-runner` and the Claude Agent SDK), DeepSeek Harness, and other ACP agents added from the ACP registry or as a local command.
- One permission scale for all agents (read-only, ask at each step, workspace-write, full access), mapped onto each agent's own sandbox and approval settings. The approval card shows how strong each constraint really is for that agent.
- A built-in read-only research agent: web search (Brave, Tavily, SearXNG, DeepSeek), page fetching with SSRF protection, read-only access to allowed local files, and remote MCP tools.
- Version checks against the agent versions OpenDots was tested with.

**Memory**

- Each Dot has private memory: one Markdown file per entry, versioned in a git repository (isomorphic-git), with full-text search (SQLite FTS5). You can edit and revert it in the web UI.
- A user profile that Dots read.
- Compaction for Dots that call a model API: save memory first, then summarize, then continue in a fresh session; plus emergency compaction.

**Reliability and control**

- Event sourcing on SQLite (commands are recorded before they run), deduplication, reconciliation after a restart, a watchdog, model patrols and stall detection.
- Agent process trees are contained with cgroups on Linux and Job objects on Windows, so stopping an Agent also stops the commands it started.
- Spend tracking by source; optional daily and monthly caps per Dot, a platform-wide cap and work-order budgets.
- Scheduled tasks (a Dot requests, you approve), browser notifications, and a global pause.
- An encrypted secret store with an optional passphrase mode, and moving the data directory from the web UI.

**Interfaces**

- Web UI (React). The service listens on `127.0.0.1` only, and each browser has to be paired first.
- REST + SSE API, with an OpenAPI document at `/api/v1/openapi.json`.
- An MCP endpoint (`/mcp`) and a small bridge program, `opendots-mcp`, so Claude Code or Codex in your terminal can view and operate OpenDots. Access uses external-program tokens with three permission levels.
- On Windows: a tray icon and start at login.

## Status

0.1.0 is the first release. It was built in six milestones:

| Milestone | What it added | Checked with real models or machines |
| --- | --- | --- |
| 1 | A single specialist Dot that calls a model API and dispatches Codex Agents, with work orders and plans, worktrees, sandboxed project checks, a watchdog, the inbox, the core API and the web UI | Scenario 1 ran end to end with a real Codex Agent |
| 2 | The General Dot, work orders between Dots, messages between Dots, the status board, patrols and stall detection, the built-in research agent, and creating Agents yourself | Passed a real-model acceptance run (DeepSeek for the Dots, Codex for the Agent) |
| 3 | Memory, compaction and the user profile | Passed a real-model acceptance run (DeepSeek) |
| 4 | Generic ACP, DeepSeek Harness, the Claude runner, the unified permission levels and version checks | DeepSeek Harness passed; Claude Agents have not been run against a real model |
| 5 | Dots running on Codex or Claude, external-program tokens and MCP, spend and budgets, scheduled tasks, notifications, passphrase mode, moving the data directory | Spend, the secret store and moving the data directory passed; Dots running on Codex or Claude have not been run against real models |
| 6 | Packaging (Windows installer and zip, Linux tar.gz, all with Node bundled), the Windows tray, start at login, global pause | Linux and Windows packages smoke-tested on Linux and under wine respectively. Problems found during Windows 11 acceptance were fixed, and the fixes await another run on the real machine |

Computer tasks have been checked with native Codex and a synthetic model on Linux and Windows. They have not passed real-model acceptance; these focused checks do not change the Windows release acceptance status below.

Known gaps:

- **Claude:** neither Claude Agents nor Dots running on Claude have been tested with a real model yet.
- **Windows:** installing, the tray and shutting down have been checked on a real Windows 11 machine. The problems found were fixed, and the fixes have not yet been checked again on that machine. Upgrading, uninstalling, start at login and running Agents on Windows also await real-machine verification.
- **Model APIs:** real-model runs so far used DeepSeek models only. Other providers come from pi-ai's catalog and have not been tried with OpenDots.
- **macOS:** there is no package, and the macOS code paths have never run on a Mac.
- The UI is Chinese only, and the packages are not code-signed.

## Platforms and installation

| Platform | Download | Notes |
| --- | --- | --- |
| Windows 11, x64 | `OpenDots-0.1.0-setup-win-x64.exe` (installer) or `OpenDots-0.1.0-win-x64.zip` | Tray icon, start at login. Windows 10 has not been tested. The installer requires Windows 10 or newer |
| Linux, x64 | `opendots-0.1.0-linux-x64.tar.gz` | Run it in a terminal. An example systemd user unit for start at login is below |
| macOS | none | Not supported |

Each package bundles the official Node.js 26.13.1, so you do not need to install Node to run it. A release also ships `opendots-0.1.0-source.tar.gz` (the corresponding source) and `SHA256SUMS.txt`.

### Requirements

- **git** 2.38 or newer.
- **Codex CLI**, installed and signed in. OpenDots is tested with Codex 0.169.0 and shows a warning for other versions. It is used for Codex Agents and for Dots that run on Codex, and project checks run inside its sandbox.
- **A model API key** for Dots that call a model API directly. Keys are kept in OpenDots's secret store.
- **Claude (optional).** Using Claude always requires the Claude Agent SDK. The first time you enable Claude, the settings page asks you to install it; when you confirm, OpenDots downloads it with its bundled npm into your data directory (pinned to the tested version, 0.3.326). By default the entry uses the `claude` program supplied with the SDK. If you already installed `claude` 2.1.261 or newer, you can set its executable path in the entry and use it with the SDK. Authentication is mainly an Anthropic API key; a subscription login is optional and you do it yourself in your own terminal.
- **DeepSeek Harness (optional).** A built-in entry, off by default. When you enable it, OpenDots installs it from npm into the data directory, or you can use a `dsh` already on your `PATH`. It needs a DeepSeek API key.

### Windows

1. Run `OpenDots-0.1.0-setup-win-x64.exe`. It installs for the current user into `%LOCALAPPDATA%\Programs\OpenDots` and does not need administrator rights. If you start it with **Run as administrator**, it refuses to install.
   - The packages are not code-signed. SmartScreen shows "Windows protected your PC": click **More info**, then **Run anyway**. With Smart App Control turned on, Windows blocks the program and there is no way past it.
2. The tray icon starts and opens the pairing page in your browser. The tray then shows a 6-digit number; if it matches the one in the browser, click **是我** ("It's me").
3. To install a newer version, run its installer over the old one. Uninstalling keeps your data; the last page of the uninstaller shows where the data and configuration directories are.

The zip needs no installation: extract it anywhere and double-click `OpenDots.exe`. Start at login is off by default for the zip; turn it on from the tray menu or the web settings. The zip and the installed version share one data directory, and only one of them can run at a time.

If you installed Codex through npm, what `PATH` has is `codex.cmd`, which OpenDots cannot start directly, so the Codex check fails and asks for an `.exe`. Set the Codex path in the settings page to the **full path to the native `codex.exe`** inside the npm package's `node_modules` tree. This executable is separate from the `codex.cmd` launcher. A bare `codex.exe` is found only when its directory is on `PATH`.

### Linux

```bash
tar -xzf opendots-0.1.0-linux-x64.tar.gz
cd opendots-0.1.0-linux-x64
./opendots
```

The terminal prints a one-time pairing link (valid for 5 minutes, single use); open it in your browser. Type `p` and press Enter for a new link, and Ctrl-C to quit.

#### Start at login with systemd

The following user-unit example has not been tested on a real machine. Save it as `~/.config/systemd/user/opendots.service`, adjusting `ExecStart`, `WorkingDirectory` and `PATH` to your installation. Use an absolute path for the launcher and absolute directories for Codex and git in `PATH`, since a user service does not load your shell's PATH settings. For example, an executable at `/opt/codex/bin/codex` needs `/opt/codex/bin` in `PATH`. You can also set Codex's full executable path in the web settings.

```ini
[Unit]
Description=OpenDots

[Service]
Type=simple
WorkingDirectory=%h/apps/opendots-0.1.0-linux-x64
ExecStart="%h/apps/opendots-0.1.0-linux-x64/opendots"
Environment="PATH=/opt/codex/bin:/usr/local/bin:/usr/bin:/bin"
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
```

After saving the unit, run these commands in your own terminal to enable it for your user account.

```bash
systemctl --user daemon-reload
systemctl --user enable --now opendots.service
journalctl --user -u opendots
```

When no browser has been paired, the service prints a pairing link to standard output. `journalctl --user -u opendots` shows that output. Each link expires after 5 minutes and can be used only once.

### Data and settings

- Data directory: `~/.opendots` (`%USERPROFILE%\.opendots` on Windows). Set `OPENDOTS_DATA_DIR` to use another location, or move it from the web UI. Events and work orders are stored in SQLite; memory is stored as Markdown files.
- The master key of the secret store lives outside the data directory, in the system configuration directory: `%APPDATA%\OpenDots` on Windows, `$XDG_CONFIG_HOME/opendots` (default `~/.config/opendots`) on Linux.
- Port: 7787. Set `OPENDOTS_PORT` to change it.

## Quick start

1. Install git and the Codex CLI, and sign in to Codex.
2. Install OpenDots as described above (or [run it from source](#development)) and pair your browser.
3. In the settings page, add a model provider and its API key for your Dots, and check that Codex is detected.
4. Add a project (a local git repository) and create a specialist Dot for it: a name, what it is responsible for, and its model.
5. Tell the Dot what you want done. It plans the work, dispatches Codex Agents into worktrees, follows up and reports back. Approvals and questions show up in the inbox.

For a computer task, choose **New Agent → Computer task** (`新建 Agent` → `电脑任务`); no project is needed. To delegate through a Dot, create one from the **Computer Assistant** (`电脑助手`) specialist template, which prefers an available, tool-checked Codex brain and its existing default model, so an API key is not required. For an existing specialist Dot, enable **Allow computer tasks** (`允许电脑任务`, `allowHostAgents`) in its settings and replace any older session with a new one to use the current tools (computer tasks require at least V6; Skills use V7).

## Development

You need Node 24.15 or newer (development uses Node 26), pnpm (the version in the `packageManager` field of `package.json`), git 2.38 or newer, and the Codex CLI.

```bash
git clone https://github.com/gao-gao-zai/opendots.git
cd opendots
pnpm install
pnpm build:web   # build the web UI first
pnpm dev         # start the service from source (node packages/server/src/main.ts)
```

Checks:

```bash
pnpm typecheck                     # all packages plus scripts/package
pnpm lint                          # oxlint
pnpm test                          # vitest: unit and scenario tests (everything except the web UI)
pnpm --filter @opendots/web test   # web UI tests
```

Some tests use the real `codex sandbox` (no model calls), so they need the Codex CLI installed. Tests run with a temporary home directory and do not touch your real one. The real-model acceptance scripts (`packages/testkit/e2e/real-*.ts`) call paid model APIs; they are not part of `pnpm test` and only run when you set their environment variables.

### Building packages

```bash
pnpm package:linux     # opendots-<version>-linux-x64.tar.gz
pnpm package:windows   # Windows zip and installer
pnpm package:all       # both
pnpm package --target win-x64 --no-inno   # pass options through; see the header of scripts/package/build.ts
```

Output goes to `release/<version>/`. The build refuses to run with uncommitted changes unless you pass `--dirty`. It downloads the official Node archive and checks it against the hashes pinned in `scripts/package/node.json`.

Building on Linux needs Node, pnpm, git, `unzip`, `zip`, GNU `tar`, `xz` and `gzip`. The Windows packages additionally need:

- **mono** (`mcs`, `mono`, `monodis`, with the 4.8 reference assemblies) to compile `OpenDots.exe` and `odjob.exe`;
- **wine** (64-bit is enough) and **Inno Setup 7** (7.1.1), installed in a wine prefix at `C:\Inno7`, for the installer. Pass the prefix with `--wineprefix` or `OPENDOTS_WINEPREFIX`, or pass `--no-inno` to skip the installer. Before installing Inno Setup, verify its signature with `node scripts/package/verify-issig.ts <def02.ispublickey> <installer.exe> <installer.exe.issig>` (the key and `.issig` come from the Inno Setup download page).

Tell the build where these tools are with a shell file that puts them on `PATH`, passed as `--toolchain-env <file>` or through `OPENDOTS_TOOLCHAIN_ENV`. See [`scripts/package/windows/toolchain-env.example.sh`](scripts/package/windows/toolchain-env.example.sh) for an example.

On Windows you can build with [`scripts/package/build-windows.ps1`](scripts/package/build-windows.ps1) instead. It uses the C# compiler that comes with .NET Framework (no mono or wine) and a locally installed Inno Setup 7. Run it from the repository root in Windows PowerShell 5.1:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\package\build-windows.ps1
```

This script has not been run end to end on Windows yet; the 0.1.0 packages were built on Linux.

`pnpm smoke:package` builds the packages offline (reusing the Node archives cached by an earlier `pnpm package`) and smoke-tests them without calling any model. Its options are described at the top of `packages/testkit/e2e/package-smoke.ts`.

### Repository layout

| Path | Contents |
| --- | --- |
| `packages/contracts` | Shared schemas (zod): entities, commands, events, HTTP routes, the agent interface |
| `packages/core` | Pure decision functions, scheduling and the in-memory read model |
| `packages/server` | The background service: event store, executor, process manager, git and workspaces, Dot runtime, research agent, MCP, HTTP and SSE |
| `packages/adapter-codex` | Codex App Server adapter, with protocol types generated from Codex 0.169.0 |
| `packages/adapter-acp` | Generic ACP adapter (DeepSeek Harness and other ACP agents) |
| `packages/adapter-claude` | Claude adapter, running in the service process |
| `packages/claude-runner` | Standalone Claude process that loads the Claude Agent SDK at run time (MIT) |
| `packages/web` | Web UI (React, Vite) |
| `packages/testkit` | Fake Codex, fake models, scenario tests, acceptance and smoke scripts |
| `native/windows/tray` | The Windows tray program (C#, .NET Framework 4.8) |
| `scripts/package` | Packaging scripts |
| `spikes` | One-off code from technical spikes |

## Documentation

The design documents and implementation notes are written mainly in Chinese.

| File | What it is |
| --- | --- |
| [`docs/design.md`](docs/design.md) | The overall design: what OpenDots does and why. The source of truth |
| [`docs/decisions.md`](docs/decisions.md) | Decision log (D-01 onward): every decision, its reasoning, and whether it was later revised |
| `docs/m1-spec.md` … `docs/m6-spec.md` | Detailed design for each milestone: interfaces, state machines, commands and events, tables, API, test plan |
| `docs/m1-impl-notes.md` … `docs/m5-impl-notes.md` | Implementation notes: where the code differs from the spec, review fixes, real-model acceptance results, known gaps |
| [`docs/handoff.md`](docs/handoff.md) | Handoff document: current state, how to run things, the development process |
| [`docs/spikes/`](docs/spikes) | Results of technical spikes (pi-agent-core, Codex App Server, Windows, Claude Agent SDK, ACP, Node SEA) and pre-milestone checks |
| [`docs/research/`](docs/research) | Notes from studying T3 Code's source |

## Security notes

OpenDots is a single-user tool that runs as you. Agents work inside their agent's sandbox by default, and OpenDots runs Agent-written code in a sandbox. With the model API proxy enabled, an Agent receives a short-lived local proxy token, and the upstream API key stays in OpenDots. An ACP entry with its proxy disabled receives the real key. An Agent approved for full access can read all your files, including stored credentials. How much a sandbox can enforce differs between agents (DeepSeek Harness, for example, cannot block network access or file reads), and approval cards say so. Other programs running under your account can do whatever you can, including taking over the web session. Defences against prompt injection reduce the risk but cannot remove it. The threat model is in section 10.4 of `docs/design.md`.

## License

Copyright (C) 2026 gao-gao-zai

- OpenDots as a whole is licensed under the GNU General Public License v3.0 or later (GPL-3.0-or-later); see [`LICENSE`](LICENSE).
- [`packages/claude-runner`](packages/claude-runner) is licensed under the MIT License; see its own [`LICENSE`](packages/claude-runner/LICENSE).
- `packages/adapter-codex/gen/0.169.0` contains protocol types generated from OpenAI Codex 0.169.0, licensed under Apache-2.0.
- The files adapted from pi-coding-agent are licensed under GPL-3.0-or-later AND MIT.
- Third-party notices are in [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).
- The Claude Agent SDK is a closed-source component from Anthropic. It is not in this repository or in the packages; you install it yourself at run time, and Anthropic's terms apply to it.

The packages also contain a `licenses/` directory with the license texts and the notices for everything bundled.

## Acknowledgements

The idea of long-lived Dots with memory that manage working Agents comes from OpenAI's dots. OpenDots keeps that idea and leaves out the parts tied to one vendor, such as a cloud computer for each Dot and memory you cannot see. Dots that call model APIs are built on pi's [`pi-ai` and `pi-agent-core`](https://github.com/earendil-works/pi), and the compaction code is adapted from pi-coding-agent. Studying the source of [T3 Code](https://github.com/pingdotgg/t3code) shaped the adapter interface, the event sourcing and deduplication, and the replay-based tests.

OpenDots is not affiliated with OpenAI or Anthropic. Codex, Claude and other names are trademarks of their respective owners.
