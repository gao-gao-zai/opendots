# Spike：里程碑 6 的 SEA 技术验证（只在 Linux 上，不进产品）

2026-11-21。对应 [m6-spec.md](../m6-spec.md) 第 1.1 节第 8 项、第 14 节第 15 题（D-330）、第 15.1 节 F9。脚本和产物都在被 .gitignore 忽略的 `release/.stage/sea/` 里，没有提交；做法照抄在下面，换版本可以重跑。

**结论：D-115 不变，里程碑 6 不用 SEA。** SEA 在这台机器上能把打好的 `server.mjs` 跑起来，但它省不掉附带的 Node（装 Claude SDK 要 npm），反而让每一处 `spawn(process.execPath, …)` 都跑回内嵌的主脚本，runner、`opendots-mcp`、npm 三条路都要改；体积几乎不变，官方签名失效，文档还是 Stability 1.1（VFS 是 1.0）。

## 环境

| 项 | 值 |
| --- | --- |
| 系统 | Ubuntu 24.04，Linux 6.14，x64 |
| Node | 官方 node-v26.13.1-linux-x64（SHA-256 和 SHASUMS256.txt 一致，见 m6-checks F5） |
| 文档 | `doc/api/single-executable-applications.md`（[v26.13.1](https://github.com/nodejs/node/blob/v26.13.1/doc/api/single-executable-applications.md)）：SEA 是 "Stability: 1.1 - Active development"（第 21 行）；`--build-sea` 已内置，不用 postject；VFS（`useVfs`）v26.9.0 加的，"Stability: 1.0 - Early development"（第 180～186 行） |
| 被打的脚本 | m6-checks F1 打出来、F2 打过临时补丁的 `server.mjs`（网页、worker、runner 路径改成 `app/` 下的，去掉了 `import.meta.main`） |

## 做法

```jsonc
// sea-config.json
{ "main": "app/server.mjs", "mainFormat": "module", "output": "app/opendots-sea", "disableExperimentalSEAWarning": true }
```

`node --build-sea sea-config.json`。Windows 版加 `"executable": "node-v26.13.1-win-x64/node.exe"`、`"output": "opendots-sea.exe"`，在 Linux 上交叉生成。另有两个小探针：`probe.mjs`（`process.execPath` 起子进程、从文件系统 `import()`、`createRequire`、Worker）和 `vfs/main.mjs`（`useVfs: true`）。

## 结果

### 1. 能不能跑起服务：能（不带 VFS）

- `app/opendots-sea` 和 `migrations/`、`web/`、`info-worker.mjs`、`claude-runner.mjs` 放在同一个目录，用临时 HOME、数据目录、端口 0 跑：启动、迁移 12 个、网页 200、资源 200、SIGTERM 正常关闭，和不用 SEA 的一样（m6-checks 的 `run-packaged.mjs`）。
- 原因：不带 VFS 时 `import.meta.url` 是 `process.execPath` 的 `file:` URL（文档第 572～579 行，实测 `file:///…/probe-sea`），按 `new URL("./migrations/", import.meta.url)` 拼出来的就在 exe 旁边。
- `import.meta.main` 是 `true`（文档第 580 行，实测也是）：claude-runner 的 `if (import.meta.main)`（m6-spec 4.2）在 SEA 里一样会把 runner 跑进服务。

### 2. `process.execPath` 起子进程：跑的都是内嵌的主脚本

| 调用 | 子进程实际跑的 |
| --- | --- |
| `spawn(process.execPath, ["/tmp/other.mjs"])` | 内嵌的主脚本，argv 是 `[exe, exe, "/tmp/other.mjs"]` |
| `spawn(process.execPath, ["child"])` | 内嵌的主脚本 |
| `spawn(process.execPath, ["--version"])` | 内嵌的主脚本（不打印 Node 版本） |
| `spawn(process.execPath, ["-e", "console.log(1)"])` | 内嵌的主脚本 |

- 第一版探针没设防，主脚本收到什么参数都再起一个自己，一路递归，直到外面的 `timeout` 杀掉。SEA 的主脚本必须按参数分派，而且分派要在任何副作用之前。
- 对 OpenDots 的影响：
  - `claude-runner`：服务用 `node <runner 入口> --sdk …` 起它（S/app.ts:592、S/runtimes/claude-dot.ts:202），SEA 里会起成第二个服务。要改成 `opendots-sea --claude-runner --sdk …`，主脚本分派。
  - `opendots-mcp`：网页和 `pair` 给你的命令是 `"<process.execPath>" "<opendots-mcp.mjs>" …`（S/cli/shim-location.ts、S/cli/mcp-shim.ts 的 `nextStepCommands`），SEA 里要改成 `opendots-sea mcp …`，命令格式变了，已有的 MCP 配置要重新加。
  - npm：装 Claude SDK 用 `process.execPath` 跑 `node_modules/npm/bin/npm-cli.js`（S/effects/runtimes.ts:108-112），SEA 里没有 npm，`process.execPath` 也不是 Node 了。要么照样附带一份官方 Node（那 SEA 就白做了），要么让主脚本再分派一个 `--npm`（npm 不是一个文件，得作为 VFS 资源带进去，未验证）。

### 3. 从真文件系统加载模块

| 方式 | 不带 VFS | `useVfs: true` |
| --- | --- | --- |
| `await import(pathToFileURL(真文件))` | 失败：`ERR_UNKNOWN_BUILTIN_MODULE No such built-in module: file:///…/fs-mod.mjs`（文档第 584～590 行也这么写） | 成功 |
| `createRequire(process.execPath)(真文件.mjs)` | 成功（require(esm)）；钉住版本的 `@anthropic-ai/claude-agent-sdk` 0.3.326 的 `sdk.mjs` 也能这样加载（只加载，没调用） | 未试 |
| `new Worker(真文件)` | 成功：`info-worker.mjs` 正常转出 Markdown | 未试（预计同左） |
| `new Worker(VFS 里的文件)` | — | 失败：`MODULE_NOT_FOUND Cannot find module '/dev/null/vfs/1/w.mjs'` |
| 读 VFS 里的资源、`import("./lib.mjs")` | — | 成功。`import.meta.dirname` 是 `/dev/null/vfs/1`（运行时选的挂载点，文档第 193～199 行） |

- runner 加载 SDK 用的是 `import(pathToFileURL(...))`（packages/claude-runner/src/runner.ts:63），不带 VFS 的 SEA 里直接失败；要么改成 `createRequire`，要么开 VFS。开了 VFS，按 `import.meta.url` 拼的迁移、网页路径就指进 VFS 里了，要把它们都作为资源带进去；info worker 又不能放进 VFS，还得留在磁盘上。

### 4. 体积

| 产物 | 字节 |
| --- | --- |
| 官方 linux-x64 `bin/node` | 150,348,872 |
| SEA（linux，内嵌 `server.mjs`） | 159,841,408（多 9.5MB） |
| 官方 win-x64 `node.exe` | 100,089,160 |
| SEA（win-x64，Linux 上交叉生成，`file` 认出是 PE32+ console x86-64） | 109,376,328（多 9.3MB） |
| 对照：不用 SEA 时 `app/` 下四个 .mjs | 10,478,660（`.map` 另 18.5MB） |

SEA 不比"官方 Node 加 .mjs"小；而且第 2 条的 npm 问题让它省不掉 Node 目录。

### 5. 签名

官方 `node.exe` 带 Node.js 基金会的 Authenticode 签名。SEA 往 exe 里写资源以后签名不再有效（文档第 69～84 行让你生成后自己再签，postject 的旧流程第 704～718 行要先去掉签名）。OpenDots 第一版不签名（D-326），用 SEA 等于把一个原本有签名的 `node.exe` 换成没签名的，SmartScreen、智能应用控制的处境更差（m6-spec 第 8 节）。这台 Linux 上没有 `osslsigncode`，没有实际验签，只按文档写。

### 6. 没做的

- 没在 Windows 上跑交叉生成的 `opendots-sea.exe`。
- 没试 `useSnapshot`、`useCodeCache`（文档第 299～305、532 行：`mainFormat: "module"` 不能和 `useSnapshot` 一起用）。
- 没试把网页、迁移作为 VFS 资源时 `@hono/node-server` 的 `serveStatic` 能不能从 VFS 读。

## 以后要重新考虑 SEA 时的前提

1. 主脚本按 argv 分派：`--claude-runner`、`mcp`、`--npm`（或继续附带 npm），分派在任何副作用之前。
2. runner 加载 SDK 改成 `createRequire`，或者开 VFS 并把迁移、网页作为资源。
3. 所有拼 `process.execPath` 的地方（runner、MCP 命令、npm、testkit 的冒烟）一起改。
4. SEA 至少到 Stability 2，`useVfs` 不再是 1.0。
