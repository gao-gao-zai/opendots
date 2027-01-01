# OpenDots

English | [简体中文](README.zh-CN.md) | [Contributing](CONTRIBUTING.md) | [Security](SECURITY.md)

**[Download v0.1.0-rc.1](https://github.com/gao-gao-zai/opendots/releases/tag/v0.1.0-rc.1)** · Windows x64 installer or portable ZIP, Linux x64 archive, source and checksums. This pre-release is unsigned. Windows device testing for this build is pending.

**This branch tracks [v0.3.0 development](docs/v0.3.0/README.md).** The download above points to the previous release. Start with a question, review a plan, then approve its scope. Follow progress in Activity, set a local reminder or save a reusable preference. See the [internal evaluation guide](docs/v0.3.0/13-evaluation-guide.md), [private messaging and browser access](docs/v0.2.0/08-private-access.md) and [separately authorized configuration changes](docs/agent-guide/README.md). Use a separate data directory for evaluation. Before upgrading, stop the service and back up the entire data directory. Before rolling back, retain a separate copy of the upgraded data. Restore the backup in isolation and reconcile later work and charges before resuming. The older app cannot open a migrated database.

OpenDots is an open-source, local-first multi-agent orchestration tool. Long-lived **Dots**, each with its own memory, manage **Agents** that use your accounts and API keys. Agents can run on Codex, Claude Code, DeepSeek Harness and other ACP drivers, or use the built-in lightweight runtime.

Inspired by OpenAI's dots, OpenDots keeps orchestration, memory and secrets on your computer. Dots use a configured model API, Codex or Claude, and store their memory in versioned Markdown files you can open and edit. The SSH preview can run Agents on your own Linux server.

> On Windows x64, run the installer or extract the portable ZIP. On Linux x64, extract the archive and run `./opendots`. Pair your browser, then configure your model and Agent runtime. The web UI and Windows tray are in Chinese. [Installation](#platforms-and-installation) · [Validation status](#status)

On the owner web console, sending a question uses the selected Dot’s API model, Codex or Claude and may incur charges. Plain chat sends only the current question. Review any attached excerpts or conversation history before sending. Chat has no execution tools. Action requests go through a preview or clarification before approval. You can still stop work in progress.

## How it works

```
You
├─ General Dot ──work order──▶ Specialist Dot (owns a repository or module)
│                                └─ Agents (Codex / Claude Code / ACP / built-in lightweight runtime)
└─ You can also talk to a specialist Dot directly, or operate any Agent yourself
```

A Dot only manages: it breaks work down, dispatches Agents, follows up, reviews what comes back and decides what to remember. It never edits files or runs commands, and it does not read source code. It reads project structure and documentation, and sends an Agent when it needs to know what the code does. Each Dot has a single continuous conversation and only sees the condensed reports that Agents hand back, so it uses few tokens. Dispatching an Agent returns immediately, so you can step in at any time.

Orchestration is the core of the project. Every Agent is recorded in an event-sourced task system: state survives a restart, an interrupted Agent session can be resumed (the Dot decides whether to continue), the same job is not dispatched twice, and Agents that get stuck or go in circles are caught by a watchdog and by periodic patrols.

Project Agents work in git worktrees. OpenDots creates commits, runs project checks in a sandbox, checks that changes stay within the declared scope, and merges after the checks pass. The approval card shows the permissions the selected driver can enforce.

Codex also supports **computer tasks** without a project or workspace. Each gets a dedicated working directory, defaults to read-only with external networking off, and uses no Git initialization, project checks or commits. Working files remain until you explicitly clean them up. See the [projectless Agent design](docs/projectless-agent-design.md).

## Features

**Dots**

- One General Dot, which hands work orders to specialist Dots. The hierarchy (you → General Dot → specialist Dots → Agents) is enforced by the tools each Dot gets. Only you create specialist Dots.
- Work orders with an A2A-style lifecycle and a plan; messages between Dots; an append-only status board.
- Two kinds of "brain": call a model API directly (through pi's `pi-ai` and `pi-agent-core`; any provider in pi-ai's model catalog, or a custom base URL), or run on Codex (App Server) or Claude (through `claude-runner`).
- Between compactions a Dot's context is only appended to, never rewritten, so the cached prompt prefix stays valid.
- Concise replies and shared platform Skills across all three brain types, with model routing and a Claude-design/Codex-build workflow. Model cards distinguish user preferences, official claims and community observations. Cross-model work needs your approval; design versions, consultation limits and stages are tracked. See [usage and limits](docs/dot-skills-implementation.md) (Chinese).

**Agents**

- Codex, Claude Code (through `claude-runner` and the Claude Agent SDK), DeepSeek Harness, and other ACP agents added from the ACP registry or as a local command.
- The built-in lightweight runtime uses a configured model for local Agents and includes search, batch editing and patch tools. It starts disabled. Enable it and configure a model in Settings. Its computer-task preview also requires `OPENDOTS_BUILTIN_HOST_PREVIEW=1` in the OpenDots process environment, a restart and runtime detection. Linux requires a successful bubblewrap probe. Windows requires MXC isolation and output writeback checks, and MXC computer-task tools run offline.
- Antigravity is a preview for local project Agents. Install the `agy` CLI separately and enable the runtime in Settings. It starts disabled. OAuth uses the CLI login. API-key mode requires the OpenDots loopback proxy.
- One permission scale for all agents (read-only, ask at each step, workspace-write, full access), mapped onto each agent's own sandbox and approval settings. The approval card shows how strong each constraint really is for that agent.
- A built-in read-only research agent: web search (Brave, Tavily, SearXNG, DeepSeek), page fetching with SSRF protection, read-only access to allowed local files, and remote MCP tools.
- Version checks against the agent versions OpenDots was tested with.

**Memory**

- Each Dot has private memory: one Markdown file per entry, versioned in a git repository (isomorphic-git), with full-text search (SQLite FTS5). You can edit and revert it in the web UI.
- A user profile that Dots read.
- Compaction for Dots that call a model API: save memory first, then summarize, then continue in a fresh session; plus emergency compaction.

**Reliability and control**

- Event sourcing on SQLite (commands are recorded before they run), deduplication, reconciliation after a restart, a watchdog, model patrols and stall detection.
- Process tracking helps OpenDots stop the commands started by an Agent. Local process isolation uses cgroups where available on Linux and Job objects on Windows.
- Spend tracking by source; optional daily and monthly caps per Dot, a platform-wide cap and work-order budgets.
- Scheduled tasks (a Dot requests, you approve), browser notifications, and a global pause.
- An encrypted secret store with an optional passphrase mode, and moving the data directory from the web UI.

**Interfaces**

- Web UI (React). The service listens on `127.0.0.1` only, and each browser has to be paired first.
- REST + SSE API, with an OpenAPI document at `/api/v1/openapi.json`.
- An MCP endpoint (`/mcp`) and a small bridge program, `opendots-mcp`, so Claude Code or Codex in your terminal can view and operate OpenDots. Access uses external-program tokens with three permission levels.
- In development builds, the Dot conversation header shows the current account’s remaining quota. Open it or go to Settings → Quotas for all platform balances, subscription windows, reset times and observation times. Refresh from the main console or opt in to ten-minute background checks. The read-only `opendots_quotas` MCP tool returns the same snapshot.
- On Windows: a tray icon and start at login.

## Status

Earlier milestones have the following acceptance records. These runs covered specific versions and scenarios.

| Milestone | What it added | Checked with real models or machines |
| --- | --- | --- |
| 1 | A single specialist Dot that calls a model API and dispatches Codex Agents, with work orders and plans, worktrees, sandboxed project checks, a watchdog, the inbox, the core API and the web UI | Scenario 1 ran end to end with a real Codex Agent |
| 2 | The General Dot, work orders between Dots, messages between Dots, the status board, patrols and stall detection, the built-in research agent, and creating Agents yourself | Passed a real-model acceptance run (DeepSeek for the Dots, Codex for the Agent) |
| 3 | Memory, compaction and the user profile | Passed a real-model acceptance run (DeepSeek) |
| 4 | Generic ACP, DeepSeek Harness, the Claude runner, the unified permission levels and version checks | DeepSeek Harness passed; Claude Agents have not been run against a real model |
| 5 | Dots running on Codex or Claude, external-program tokens and MCP, spend and budgets, scheduled tasks, notifications, passphrase mode, moving the data directory | Spend, the secret store and moving the data directory passed; Dots running on Codex or Claude have not been run against real models |
| 6 | Packaging (Windows installer and zip, Linux tar.gz, all with Node bundled), the Windows tray, start at login, global pause | Linux packages smoke-tested on Linux and Windows packages under Wine. Earlier Windows 11 checks covered installation, the tray and shutdown |

Recent checks used different candidates and environments:

- **Windows x64:** Earlier Windows 11 runs covered a local project task with a real Codex model and a simulated Dot. Earlier installers passed install, cross-version upgrade and uninstall checks in a non-interactive Windows 11 session, including data and configuration retention and start-at-login registration. Later portable-package checks exercised MXC in three permission levels for project and non-Git computer tasks without calling a model. Full acceptance of the final installer, interactive sign-in autostart and notification-area interactions are pending.
- **Linux x64 and SSH:** Packaging checks covered the Linux bundle. SSH checks used a Linux loopback SSH server and test doubles, with selected flows covering project registration, document and diff reads, and reconnection. End-to-end acceptance against a separate Linux server from both Linux and Windows, including real-model runs and remote sandbox checks, is pending.
- **Runtimes:** Codex computer tasks were checked with the native CLI and a synthetic model on Linux and Windows. Antigravity research covered offline model fixtures and the native OAuth handshake. Real-model acceptance is pending for Codex computer tasks, Codex Dots, Claude Agents and Dots, and Antigravity.
- **Model APIs:** real-model acceptance for Dots using direct model APIs used DeepSeek. Other configured providers lack equivalent coverage.
- **Platform coverage:** Windows testing has focused on Windows 11 x64. Windows 10 lacks release verification. macOS has no release package or release verification.
- The UI is Chinese only, and the packages are not code-signed.

## Platforms and installation

| Platform | Download | Notes |
| --- | --- | --- |
| Windows x64 | [Installer](https://github.com/gao-gao-zai/opendots/releases/download/v0.1.0-rc.1/OpenDots-0.1.0-rc.1-setup-win-x64.exe) or [portable ZIP](https://github.com/gao-gao-zai/opendots/releases/download/v0.1.0-rc.1/OpenDots-0.1.0-rc.1-win-x64.zip) | Per-user installer, tray and optional start at login. The installer requires Windows 10 or newer and the tray uses .NET Framework 4.8 |
| Linux x64 | [opendots-0.1.0-rc.1-linux-x64.tar.gz](https://github.com/gao-gao-zai/opendots/releases/download/v0.1.0-rc.1/opendots-0.1.0-rc.1-linux-x64.tar.gz) | Run it in a terminal. An example systemd user unit for start at login is below |

The Windows and Linux packages bundle Node.js 26.13.1. The release also includes the [source archive](https://github.com/gao-gao-zai/opendots/releases/download/v0.1.0-rc.1/opendots-0.1.0-rc.1-source.tar.gz) and [SHA256SUMS.txt](https://github.com/gao-gao-zai/opendots/releases/download/v0.1.0-rc.1/SHA256SUMS.txt). Before installing or extracting, compare the SHA-256 of your download with the entry for that filename. For example, run `Get-FileHash -Algorithm SHA256 .\OpenDots-0.1.0-rc.1-setup-win-x64.exe` in PowerShell or `sha256sum opendots-0.1.0-rc.1-linux-x64.tar.gz` on Linux.

### Requirements

- **git** 2.38 or newer.
- **Codex CLI**, installed and signed in for Codex Agents and Dots. Project checks also use its sandbox. The App Server protocol types and replay fixtures use **0.169.0**. A version warning indicates a difference from that baseline. Check the runtime detection results and the permissions on the approval card.
  - For **Codex computer tasks**, workspace write access requires a [verified combination](packages/adapter-codex/src/config.ts). Linux supports `0.171.0-alpha.13` and `0.172.0-alpha.2` for this permission. Windows requires `0.171.0-alpha.13` and MXC as a standard user. The baseline `0.169.0` does not enable this permission. These checks used a synthetic model.
- **A model API key** for Dots that call a model API directly. Keys are kept in OpenDots's secret store.
- **Claude (optional).** Using Claude always requires the Claude Agent SDK. The first time you enable Claude, the settings page asks you to install it; when you confirm, OpenDots downloads it with its bundled npm into your data directory (pinned to the tested version, 0.3.326). By default the entry uses the `claude` program supplied with the SDK. If you already installed `claude` 2.1.261 or newer, you can set its executable path in the entry and use it with the SDK. Authentication is mainly an Anthropic API key; a subscription login is optional and you do it yourself in your own terminal.
- **DeepSeek Harness (optional).** A built-in entry, off by default. When you enable it, OpenDots installs it from npm into the data directory, or you can use a `dsh` already on your `PATH`. It needs a DeepSeek API key.

### Windows

1. Run `OpenDots-0.1.0-rc.1-setup-win-x64.exe` as your current user. It installs into `%LOCALAPPDATA%\Programs\OpenDots`.
   - The packages are unsigned. Windows SmartScreen may show a warning, and Smart App Control may block the installer under your system policy.
2. The tray icon starts and opens the pairing page in your browser. The tray then shows a 6-digit number; if it matches the one in the browser, click **是我** ("It's me").
3. Before upgrading, back up your [data and configuration directories](#data-and-settings). Run the new installer over the old version. Uninstalling keeps your data and configuration. The last page of the uninstaller shows their locations.

The zip needs no installation: extract it anywhere and double-click `OpenDots.exe`. Start at login is off by default for the zip; turn it on from the tray menu or the web settings. The zip and the installed version share one data directory, and only one of them can run at a time.

Leave **Codex program** blank to use automatic discovery on Windows. OpenDots checks native executables on `PATH`, the standalone installation, common global npm locations and the Codex desktop package registered for your account. It never runs `codex.cmd`. Select **Recheck** after updating the CLI. Restart the OpenDots tray if the desktop package changed. For a custom installation, enter the full path to `codex.exe`. An explicit path takes priority and will not fall back to another installation.

### Linux

```bash
version=0.1.0-rc.1  # match the downloaded archive
tar -xzf "opendots-$version-linux-x64.tar.gz"
cd "opendots-$version-linux-x64"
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
WorkingDirectory=%h/apps/opendots-0.1.0-rc.1-linux-x64
ExecStart="%h/apps/opendots-0.1.0-rc.1-linux-x64/opendots"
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

For a computer task, choose **New Agent → Computer task** (`新建 Agent` → `电脑任务`). No project is needed. To delegate through a Dot, create one from the **Computer Assistant** (`电脑助手`) specialist template, which prefers an available, tool-checked Codex brain and its existing default model, so an API key is not required. For an existing specialist Dot, enable **Allow computer tasks** (`允许电脑任务`, `allowHostAgents`) in its settings and start a new session to use the current tools. Local computer tasks require toolset V6 or later, Skills require V7 or later, and remote computer tasks require V8.

## Projects on an SSH server (preview)

The package build bundles the remote helper. Preview checks used a Linux loopback SSH server and test doubles. Full acceptance on a separate Linux server from Linux and Windows clients is pending. See [validation status](#status).

OpenDots stays installed on your computer. After you register a Linux server with SSH key access, project code, environment and compute can run on the server, while Dots, the event store, memory and OpenDots secrets stay on your computer. OpenDots sends a temporary helper for each connection. On disconnect, the helper stops the processes it started and exits. The selected runtime's dependencies live on the server.

The interface is Chinese only; button names are given in parentheses.

### Requirements

- The server runs Linux on x64 or arm64, and you are its only user.
- Your local `ssh` logs in with a key without asking for a passphrase (ssh-agent is fine). Passwords, keys with a passphrase and interactive two-factor login are not supported. On Linux OpenDots uses the `ssh` on your `PATH`; on Windows it uses the built-in `%SystemRoot%\System32\OpenSSH\ssh.exe`. If yours is installed elsewhere (for example `C:\Program Files\OpenSSH`), enter its absolute path under Settings → Machines → "本机的 ssh 程序" (local ssh program).
- The server needs Node 22 or later and git 2.38 or later. For Codex, install codex and log in. For Claude, the server needs the Claude Agent SDK (the machine page can have the server install it).
- Use a package built from a revision that contains the SSH preview, or build the helper when running from source:
  - From source (see "Development"): first run `pnpm -F @opendots/remote-helper build` once to build the helper that is sent to the server on each connection (`dist/` is not in the repository; without it every connection fails with "找不到要传到服务器上的助手", helper not found). Running from source has no bundled `claude-runner.mjs` to send, so **Claude on a server does not work** (the helper answers `runner_mismatch`); only Codex on a server does.
  - The package build includes the helper and `claude-runner.mjs` needed to try Claude on a server. See [building packages](#building-packages).

### Registering a machine

1. Settings → Machines (机器) → Add machine (添加机器). Fill in:
   - Name: lowercase letters, digits and `-`. It cannot be changed later. The server's external agents are called "Codex@name" and "Claude@name".
   - ssh alias: a Host from `~/.ssh/config`, or `user@host`.
   - Port: optional; empty means ssh's own default.
2. Tick "only I use this server" (这台服务器只有我一个人用). You cannot add the machine without it: other users on the same server could reach the port the helper opens on 127.0.0.1 and see the process list.
3. After you click Add, OpenDots fetches the host key fingerprints with an ssh that does not log in.

OpenDots does not read your `~/.ssh`. `ssh` resolves the alias, jump hosts and keys from your own configuration.

### Confirming the host key

The page lists the fingerprints it got, one per key type. Run this on the server and compare each line:

```bash
for f in /etc/ssh/ssh_host_*_key.pub; do ssh-keygen -lf "$f"; done
```

When they all match, click "fingerprints match" (指纹对得上). The keys go into OpenDots's own `known_hosts` (`<data dir>/remote/known_hosts`), and every later connection checks them strictly.

- If the host key changes, the connection is refused and the page shows old and new fingerprints. OpenDots will not connect again until you confirm.
- If the server's identity (a hash of machine-id, and the uid) changes, for example after a reinstall or when the alias points somewhere else, you also have to confirm. Until then nothing is dispatched and write locks stay held.

### The detection table

After you confirm the fingerprints, OpenDots connects once and runs checks. Each row of the table on the machine page:

| Row | Requirement | If it fails |
| --- | --- | --- |
| System | Linux, x64 or arm64 | Cannot connect |
| Node | 22 or later | Cannot connect. If Node is installed but not found (for example via nvm), put the absolute path of node in the machine settings |
| git | 2.38 or later | Install or upgrade notes are shown; projects cannot be registered with an older git |
| codex | App Server protocol baseline 0.169.0 | Codex@this-machine needs the CLI. A different version triggers a warning |
| Codex and Claude login | Manage credentials on the server | The read-only check can report an unknown status. Login warnings do not block SSH |
| claude | 2.1.261 or later, or the one bundled with the SDK | Optional; the SDK's bundled one works. Not installed with the tested SDK version installed counts as met; with no SDK either it is a yellow warning |
| Claude Agent SDK | 0.3.326, installed by the server itself from npm | Click "let the server install the SDK" (让服务器装 SDK) |
| bubblewrap | Present (the Codex sandbox needs it) | Yellow notice; the sandbox row usually fails too |
| Sandbox | The `codex sandbox` probe passes | Codex on this machine can only run with full access, and every dispatch needs you to approve a card that states the risk; project checks do not run. Codex is not dispatched until the probe finishes; a failed probe is retried automatically |
| Process isolation | systemd user scope, system systemd scope (root login), a delegated cgroup, or a process group | Process group only: yellow notice. Processes that leave the group are tracked by an environment marker and descendant records |
| Proxy | From the machine settings, or from the server's environment | Informational only. Proxy values from the server's environment do not come back to your computer |

Each missing item comes with a command to run on the server, with a copy button. Commands that have not been checked on a real server are not shown, only a documentation link. After changing something on the server, click "check again" (重新检测).

### What to install on the server

OpenDots does not use sudo for you and does not install system packages. Run these yourself on the server.

| What | Command |
| --- | --- |
| git | Debian, Ubuntu: `sudo apt-get install -y git`. If the distribution's git is older than 2.38, Ubuntu can use the [git-core PPA](https://launchpad.net/~git-core/+archive/ubuntu/ppa) |
| bubblewrap | Debian, Ubuntu: `sudo apt-get install -y bubblewrap` |
| Node 22 or later | Distribution packages are usually too old. Use the [NodeSource](https://github.com/nodesource/distributions) repositories, or without sudo install [nvm](https://github.com/nvm-sh/nvm) in your home; follow their documentation. Then put the absolute path of node in the machine settings |
| codex | `npm install -g @openai/codex`. npm's global directory must be writable (root, or Node installed with nvm). Then log in to codex on the server |
| claude (optional) | Install it following the [official documentation](https://code.claude.com/docs/en/setup), or skip it and use the SDK's bundled one |
| Claude Agent SDK | Click "let the server install the SDK" on the machine page. The server installs it with its own npm under `~/.opendots-remote/claude-sdk/`, through this machine's proxy. The SDK is covered by Anthropic's commercial terms, and OpenDots does not distribute it |

For Fedora, RHEL and similar, and other distributions, the page gives documentation links only, except for the codex command.

### Login and model APIs

You set up Codex and Claude login and model APIs on the server yourself. OpenDots only checks that they work, and does not carry credentials over from your computer. [CC Switch](https://github.com/farion1231/cc-switch) is a good way to manage them in one place.

If your Codex configuration needs an environment variable (for example the one `env_key` names in `config.toml`), add its name under "environment variables to inherit" in the machine settings. The helper on the server takes the value from your login environment; the value never comes back to your computer.

### Registering a project

Projects → New, then choose which machine:

- An existing directory on the server: give its absolute path on the server. It must be a git repository, and the machine must be connected.
- Clone on the server: give the repository URL and a target directory. The clone uses the server's own git credentials, progress shows on the page, and the project is registered when it finishes.

Workspaces and Agents then work as they do locally. Agent lists say which machine an Agent is on; while the machine is offline, Agents wait in the queue for it.

### When the connection drops

A dropped connection stops the work; nothing keeps running on the server:

- Running and finishing Agents become "failed", with the reason "the connection to the server dropped". Idle Agents keep their state; their session ends with the connection and is reopened the next time you message them.
- The Dots that manage those Agents get a message. Dots do not re-dispatch automatically.
- The helper on the server notices the disconnect, kills every process it started, and exits.
- Your computer cannot confirm the processes are gone, so the workspaces' write locks stay held. The machine page shows "N processes not confirmed cleaned up".
- A banner appears at the top of the page, and there is a system notification in the "machine connection" category.

Reconnecting: OpenDots reconnects in the background with backoff, or you can click Connect on the machine page. The new helper first cleans up what the previous one left behind and confirms each process is gone; then the write locks are released and the Dots are told. Whether to continue is the Dot's call: messaging an Agent continues it in its original session.

On a normal shutdown, OpenDots asks the helper to stop its processes and waits at most 10 seconds. If OpenDots crashes or is killed, the ssh connection drops and the server cleans up anyway; after a restart, write locks are released once the machine connects and the cleanup is confirmed.

### Abandoning processes on a machine

Use "abandon the processes on this machine" (放弃这台机器上的进程) when write locks stay held and no confirmation is coming:

- The server has been unreachable for a long time (taken offline, reinstalled).
- It is connected, but the last cleanup reported processes it could not kill or could not identify.

Rules:

- Only you can do this, in the web page. Dots and external program tokens cannot.
- While the machine is unreachable, it abandons every process still recorded as running there. While connected, it only abandons the ones the last cleanup could not confirm; processes started on the current connection are never touched.
- Before you confirm, the page states the count, the kinds and the risk: these processes may still be running and changing the workspace; after abandoning them the write locks are released, and a new Agent may write to the same workspace at the same time. If you can reach the server, check with `ps` first.
- The run records on the server are left alone and are cleaned up on the next connection.

A machine can only be deleted when it has no unconfirmed processes; wait for the cleanup or abandon them first. Deleting a machine does not delete files on the server; the page shows the directory and command for removing them by hand.

## Development

You need Node 24.15 or newer (development uses Node 26), pnpm (the version in the `packageManager` field of `package.json`), git 2.38 or newer, and the Codex CLI.

```bash
git clone https://github.com/gao-gao-zai/opendots.git
cd opendots
pnpm install --frozen-lockfile
pnpm build:web   # build the web UI first
pnpm -F @opendots/remote-helper build   # for SSH servers: build the helper sent to the server (Claude on a server does not work from source, see "Requirements" above)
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
pnpm package:windows --toolchain-env /path/to/env.sh   # Windows zip and installer from Linux
pnpm package:all --toolchain-env /path/to/env.sh       # both from Linux
pnpm package --target win-x64 --toolchain-env /path/to/env.sh --no-inno   # Windows zip only
```

Output goes to `release/<version>/`. The build refuses to run with uncommitted changes unless you pass `--dirty`. It downloads the official Node archive and checks it against the hashes pinned in `scripts/package/node.json`.

Building on Linux needs Node, pnpm, git, `unzip`, `zip`, GNU `tar`, `xz` and `gzip`. The Windows packages additionally need:

- **Mono** (`mcs`, `mono`, `monodis`, with the 4.8 reference assemblies) to compile `OpenDots.exe`, `odjob.exe` and `od-sandbox.exe`.
- **Wine** and **Inno Setup 7.1.1** in the 64-bit prefix at `C:\Inno7` for the installer. The toolchain environment supplies the prefix. Override it with `--wineprefix` or `OPENDOTS_WINEPREFIX`. Pass `--no-inno` for the zip only. Verify the Inno Setup installer before running it with `node scripts/package/verify-issig.ts <def02.ispublickey> <installer.exe> <installer.exe.issig>`.

Tell the build where these tools are with a shell file that puts them on `PATH`, passed as `--toolchain-env <file>` or through `OPENDOTS_TOOLCHAIN_ENV`. See [`scripts/package/windows/toolchain-env.example.sh`](scripts/package/windows/toolchain-env.example.sh) for an example.

On Windows you can build with [`scripts/package/build-windows.ps1`](scripts/package/build-windows.ps1) instead. It uses the C# compiler that comes with .NET Framework (no mono or wine) and a locally installed Inno Setup 7. Run it from the repository root in Windows PowerShell 5.1:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\package\build-windows.ps1
```

The Linux recipe is the tested cross-build route. Native Windows packaging is a separate path. See the [Windows toolchain instructions](scripts/package/windows/README.md) for prerequisites, pinned MXC SDK assets and architecture checks.

`pnpm smoke:package` builds the packages offline (reusing the Node archives cached by an earlier `pnpm package`) and smoke-tests them without calling any model. Its options are described at the top of `packages/testkit/e2e/package-smoke.ts`.

### Repository layout

| Path | Contents |
| --- | --- |
| `packages/contracts` | Shared schemas (zod): entities, commands, events, HTTP routes, the agent interface |
| `packages/core` | Pure decision functions, scheduling and the in-memory read model |
| `packages/server` | The background service: event store, executor, process manager, git and workspaces, Dot runtime, research agent, MCP, HTTP and SSE |
| `packages/adapter-codex` | Codex App Server adapter, with protocol types generated from Codex 0.169.0 |
| `packages/adapter-acp` | Generic ACP adapter (DeepSeek Harness and other ACP agents) |
| `packages/adapter-antigravity` | Local Antigravity Agent adapter over ACP |
| `packages/builtin-toolhost` | Local execution and file tools for the built-in lightweight runtime |
| `packages/adapter-claude` | Claude adapter, running in the service process |
| `packages/claude-runner` | Standalone Claude process that loads the Claude Agent SDK at run time (MIT) |
| `packages/web` | Web UI (React, Vite) |
| `packages/testkit` | Fake Codex, fake models, scenario tests, acceptance and smoke scripts |
| `native/windows/tray` | The Windows tray program (C#, .NET Framework 4.8) |
| `scripts/package` | Packaging scripts |
| `spikes` | One-off code from technical spikes |

## Documentation

For OpenDots configuration requests, start with the [opendots-config skill](skills/opendots-config/SKILL.md). It links to the [Agent guide in Chinese](docs/agent-guide/README.md). The packaged skill and its references are in `app/skills/opendots-config/`. An agent can prepare a JSON draft without a tool connection. The owner reviews and approves it in the local console.

The design documents and implementation notes are written mainly in Chinese.

| File | What it is |
| --- | --- |
| [v0.3.0 design proposal](docs/v0.3.0/README.md) | Proposed product requirements, architecture, development plan, interaction design and acceptance criteria (in Chinese) |
| [`docs/design.md`](docs/design.md) | The overall design: what OpenDots does and why. The source of truth |
| [`docs/decisions.md`](docs/decisions.md) | Decision log (D-01 onward): every decision, its reasoning, and whether it was later revised |
| `docs/m1-spec.md` … `docs/m7-spec.md` | Detailed design for each milestone: interfaces, state machines, commands and events, tables, API, test plan |
| `docs/m1-impl-notes.md` … `docs/m5-impl-notes.md`, `docs/m7-impl-notes.md` | Implementation notes: where the code differs from the spec, review fixes, real-model acceptance results, known gaps |
| [`docs/handoff.md`](docs/handoff.md) | Handoff document: current state, how to run things, the development process |
| [`docs/spikes/`](docs/spikes) | Results of technical spikes (pi-agent-core, Codex App Server, Windows, Claude Agent SDK, ACP, Node SEA) and pre-milestone checks |
| [`docs/research/`](docs/research) | Notes from studying T3 Code's source |

## Security notes

OpenDots runs under your account and is intended for one user. Check the runtime status and approval card for the actual limits on filesystem access, networking and commands. System sandbox enforcement varies by driver and platform. Tool rules and per-command approvals apply where a driver lacks an OS sandbox. Full access can expose your files and credentials.

For runtimes using the model API proxy, Agents receive a short-lived local token and the upstream key stays in OpenDots. Direct ACP configurations can receive the actual key. Antigravity API-key mode requires the proxy, and native OAuth uses the CLI's own login. Other software running under your account can access the local service with your privileges. Review the [threat model](docs/design.md#104-威胁模型) and use [private vulnerability reporting](SECURITY.md) for suspected vulnerabilities.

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
