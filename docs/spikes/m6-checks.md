# Spike：里程碑 6 的"0 核对"

2026-11-21。对应 [m6-spec.md](../m6-spec.md) v0.3 第 15.1 节。第一部分是和打包有关的 F1～F5、F7、F9～F13；第二部分是要装 mono、wine 的 F6、F8（在文末"要改 spec 的地方"之前）。SEA 的结论单独写在 [m6-sea.md](./m6-sea.md)。

**适用条件：**

| 项 | 值 |
| --- | --- |
| 系统 | Ubuntu 24.04，Linux 6.14，x64，root |
| Node | v26.13.1（本机的，和官方 linux-x64 包同版本；F2 起的服务用的是下载校验过的官方包） |
| 打包器 | tsdown 0.23.7（npm 上最新，2026-11-06 发布），rolldown 1.3.3 |
| 网页 | vite 8.3.8 |
| 代码 | 分支 `worktree-wf_94d494a1-41c-1`，基于 main `d6ca50bfccd6`；`packages/` 下的代码没改 |

**没有调用任何真模型。** 没跑 `codex`、`claude`、`dsh`。F7 的模型请求打到 testkit 的假 Responses 服务（127.0.0.1），Codex 是一个只会回 `--version` 的 shell 脚本；F7 另在 `unshare -rn` 的断网命名空间里重跑了一遍，结果一样。服务、小程序的 HOME、TMPDIR、数据目录、`GIT_CONFIG_GLOBAL` 都在 `/tmp/od-*` 临时目录里（由 `release/.stage/tools/` 下的 Node 驱动脚本设，见"做法"）。没读写 `~/.codex`、`~/.claude`、`~/.config`、`~/.wine`、`~/.mono`；gpgv 用的是临时目录里的 keyring，没有建 `~/.gnupg`。没碰 7787 端口。

**做法：** 打包产物、网页、Node 下载、驱动脚本都在 `release/` 下（.gitignore 第 9 行忽略），没有提交：

| 文件 | 干什么 |
| --- | --- |
| `release/.stage/tools/build-web.mjs` | 照 `packages/web/vite.config.ts` 构建网页，另开 `build.license`（不改产品的 vite 配置） |
| `release/.stage/tools/run-packaged.mjs` | 在按 2.1 搭好的目录里跑 `node/bin/node app/server.mjs`：临时 HOME、TMPDIR、数据目录，端口 0，三路管道；取首页、资源、`/.vite/license.md`；往 stdin 写一行 JSON-RPC；关掉 stdin |
| `release/.stage/tools/f2-worker-runner.mjs` | 单独试 `info-worker.mjs`、`claude-runner.mjs`（假 SDK），和服务算出来的旧路径 |
| `release/.stage/tools/f3-comments.mjs` | 按 `.map` 的 `sourcesContent` 比对源文件里的 Copyright 注释在产物里还在不在 |
| `release/.stage/tools/f7-scenario1.mjs` | 场景 1 的干跑（F7） |
| `release/.stage/tools/f10-fd.mjs` | 管道继承（F10） |
| `release/.stage/tools/f13-mcp.mjs` | 经符号链接跑打包的 `opendots-mcp.mjs`：领令牌、桥接调只读工具（F13） |

打包用的 mono、wine 要一个单独的 HOME，不碰真的家目录；开发环境里也不在命令行上直接设 `HOME`，所以临时 HOME 都由驱动脚本在 `spawn` 的 `env` 里给；npm 用 `--cache`、`--userconfig` 指到工具链目录的 `home/` 代替。

提交了的草稿：`scripts/package/tsdown.config.ts`、`scripts/package/entries/opendots-mcp.ts`（临时入口）、`scripts/package/node.json`，根 `package.json` 加了 `tsdown` 0.23.7（精确版本），`pnpm-lock.yaml` 跟着变。

---

## F1：tsdown 打成单个文件

**结论：成立。** 四个入口各自单独构建（配置是数组），每个产物一个 `.mjs` 加一个 `.map`，没有切出别的块；两处动态 import 内联进 `server.mjs`；`node:sqlite` 等内置模块原样外部；四个可选原生模块缺了不报错。四个一起打 2.5～4 秒。

**证据：**

- 命令：`node_modules/.bin/tsdown -c scripts/package/tsdown.config.ts`。关键配置：`format: "esm"`、`platform: "node"`、`fixedExtension: true`、`minify: false`、`sourcemap: true`、`deps.alwaysBundle`（除可选原生模块外全打）、`deps.neverBundle: ["bufferutil","utf-8-validate","canvas","kerberos"]`、`outputOptions.codeSplitting: false`。
- 第一次用相对路径（`entry: "packages/server/src/main.ts"`）报 `[UNRESOLVED_ENTRY] Cannot resolve entry module packages/server/src/info/worker.ts`；配置里一律改成按配置文件位置算的绝对路径（`new URL("../../…", import.meta.url)`）后通过。
- 本文引的产物行号（`server.mjs:…`、`info-worker.mjs:…`、`opendots-mcp.mjs:…`）都是加 `banner` 以前那一版的（就是 F2 搭目录用的那份）；加了 `banner` 以后每个产物多一行，行号都加 1。大小是加了 `banner` 以后的。
- 产物大小：

| 产物 | 字节 | `.map` 字节 | 打进去的 npm 包 |
| --- | --- | --- | --- |
| `server.mjs` | 9,145,094 | 15,975,747 | 61 个（按名字） |
| `info-worker.mjs` | 1,201,134 | 2,259,732 | 16 个（linkedom、readability、turndown 和它们的依赖，主包里没有） |
| `claude-runner.mjs` | 116,963 | 254,891 | 0 个（`.map` 的 13 个源文件都在 `packages/claude-runner/src/`，只有 MIT 代码） |
| `opendots-mcp.mjs` | 15,469 | 31,946 | 0 个 |

  合计 JS 10,478,660 字节，`.map` 18.5MB。四个产物一共 83 个"包名@版本"（77 个包名，`entities` 有 3 个版本，`domelementtype`、`domhandler`、`dom-serializer`、`domutils` 各 2 个），和 m6-spec 9.1 的"试打是 83 个"一致。`@hono/zod-openapi` 没进任何产物（没有被 import，摇树摇掉了）。
- 动态 import：S/app.ts:1106 的 `import("@earendil-works/pi-ai/compat")` 在 `server.mjs:262944` 变成 `Promise.resolve().then(() => (init_compat(), compat_exports))`；S/runtime/models.ts:17 的 `import("@earendil-works/pi-ai/providers/all")` 在 `server.mjs:261229` 同样内联。`server.mjs` 里剩下的 `import(` 只有：pi-ai 按变量的四处（`importNodeModule`、`dynamicImport` 只加载 `node:` 内置模块；OAuth `load.js` 和 `bedrock-converse-stream.lazy.js` 按 `new URL(变量, import.meta.url)`，走不到，m6-spec 4.3）、runner 加载 SDK 的 `import(pathToFileURL(…))`、`import("node:net")`、`import("crypto")`。
- 外部模块：每个产物顶部的 `import … from` 全是 Node 内置模块。`server.mjs` 有 `node:sqlite`，还有不带前缀的 `fs`、`fs/promises`、`path`（依赖自己这么写的），也是内置。
- 可选原生模块：`server.mjs:154167`（`try { const bufferUtil = __require("bufferutil") …`）、`:154755`（`utf-8-validate`，在 `try … catch (e) {}` 里），`info-worker.mjs:20564`（`try { module.exports = __require("canvas") } catch { … canvas_shim }`）。`kerberos` 没出现：`proxy-agent-negotiate` 没被打进去（没有 import 路径到它）。`__require` 是 `createRequire(import.meta.url)`（`server.mjs:87`）。F2 里服务启动、info worker 转 HTML（走了 canvas 的退路）都没报错。
- 没有 `@anthropic-ai/claude-agent-sdk` 的模块（四个 `.map` 的 `sources` 里都没有）；`@anthropic-ai/sdk`（127 个源文件）照常打进去。

**对 spec 的影响：**

- 3.2 第 3 步"留作外部的只有 `node:*`"改成"只有 Node 内置模块（有的依赖写 `fs`、`path`，不带 `node:` 前缀）和四个可选原生模块"；要是用 tsdown 的 `deps.onlyImport` 做白名单，内置模块本来就放行。
- 3.2 第 3 步"怎么配未核实"改成已核实：每个入口单独一份配置，`outputOptions.codeSplitting: false`。
- 3.2 第 3 步的产物扫描规则按实测收窄（见 F2 第 5 条、F13）：
  - "出现 `.ts"` 结尾的模块路径"会误报：`server.mjs` 里有 pi-ai 的 10 处 `importOAuthModule("./anthropic.ts")`、`importNodeOnlyApi("./bedrock-converse-stream.ts")`（按变量加载，走不到），还有 4 处内联进来的 package.json 里的 `"types": "./build/…/index.d.ts"`。改成：只查来源是 `packages/` 的模块（按 `.map` 定位），或者只查 `new URL("./….ts"` 和 `import("./….ts")` 这两种写法，pi-ai 那两个文件列白名单。
  - `new URL("./` 的白名单：B 块改完 layout 以后，`packages/` 来源的模块里不该再有；pi-ai 的是 `new URL(变量, import.meta.url)`，不会命中。
- 2.1 的体积估计"服务不压缩约 10～15MB"改成实测：四个 .mjs 共 10.5MB，`.map` 另 18.5MB（要不要随包带 `.map` 见第 15.1 节以外的决定；带的话 `app/` 约 29MB）。
- 9.1 的"`@hono/zod-openapi` 打包前从依赖里删掉，免得进清单"：按模块清单生成时它本来就不会进；删不删只是整洁，不影响清单。

---

## F2：按 2.1 搭目录跑打包后的服务

**结论：服务能起来，但坏了 4 处，和 spec 4.1～4.3 预期的一样，外加 2 处 spec 没写的。** 迁移目录碰巧是对的。claude-runner 的 `import.meta.main`（spec 4.2）确实出现，而且比 spec 写的更糟：关掉 stdin 服务直接以 0 退出。按下面 4 行临时补丁改了搭好的目录里的 `server.mjs`（没改 `packages/`）以后全部正常。

**目录：** `release/.stage/f2/opendots/`：`node/` 是官方 linux-x64 包解开（去掉顶层目录），`app/` 放四个 .mjs 和 .map、`migrations/`（从 S/db/migrations 原样拷）、`web/`（F4 构建的）。命令：`node release/.stage/tools/run-packaged.mjs <目录>`，环境只有 `PATH=<目录>/node/bin:/usr/bin:/bin`、临时 HOME、TMPDIR、`OPENDOTS_DATA_DIR`、`OPENDOTS_PORT=0`、`GIT_CONFIG_NOSYSTEM=1`、`GIT_CONFIG_GLOBAL=<临时>/.gitconfig`、`LANG=C.UTF-8`。

**没打补丁时：**

| # | 现象 | 原因（文件:行号） | 要怎么改（B 块） |
| --- | --- | --- | --- |
| 1 | 首页、资源都是 404 `Not Found`；终端打印"还没有构建网页：先运行 pnpm build:web。" | S/main.ts:108 `new URL("../../web/dist", import.meta.url)`，打包后指到安装目录外面 | 照 4.1：`staticDir` 取 `layout.webDir`（打包后 `app/web`，缺了拒绝启动，不打印"先运行 pnpm build:web"） |
| 2 | 迁移正常：`schema_migrations` 12 条，最大版本 12 | S/db/migrate.ts:9 `new URL("./migrations/", import.meta.url)`：打包后 `import.meta.url` 是 `app/server.mjs`，`app/migrations/` 碰巧就在旁边 | 照 4.1 仍然改成问 layout（开发时的路径照旧），构建脚本核对拷过去的和源码一字不差。4.1 的表里注明"打包后碰巧对，改是为了不靠巧合" |
| 3 | info worker 起不来：`MODULE_NOT_FOUND Cannot find module '…/app/worker.ts'` | S/info/runner.ts:42 `new URL("./worker.ts", import.meta.url)` | 照 4.3：`new Worker(layout.infoWorker, …)`，打包后 `app/info-worker.mjs`。单独试 `info-worker.mjs`：正常回 `{"ok":true,"value":{"title":"T","markdown":"# 标题\n\n正文一段，足够长的文字。"}}` |
| 4 | runner 起不来：`Error: Cannot find module '…/app/main.ts'`，退出码 1 | packages/claude-runner/src/index.ts:17 的 `CLAUDE_RUNNER_ENTRY`，经 adapter-claude/src/index.ts:60-64 的 `claudeRunnerEntry()`、S/app.ts:592、S/runtimes/claude-dot.ts:202（spec 写的 :201 差一行）传给子进程 | 照 4.1：runner 入口由 layout 给（打包后 `app/claude-runner.mjs`），`bindings.claudeRunnerEntry()` 和 claude-dot 的默认值都改成取 layout。单独试 `claude-runner.mjs --sdk <假 SDK>`：协议正常，回 `{"jsonrpc":"2.0","id":1,"error":{"code":-32003,"message":"加载 Claude Agent SDK 失败：SDK 里没有 query 函数"}}`（假 SDK 什么都不导出，说明 `import()` 加载 SDK 那条路通） |
| 5 | **runner 的 main 跑进了服务**：`OpenDots 0.1.0 已启动…`、配对链接这些本该在 stdout 的都出现在 stderr；往 stdin 写一行 `{"jsonrpc":"2.0","id":1,"method":"ping"}`，stdout 回 `{"jsonrpc":"2.0","id":1,"error":{"code":-32601,"message":"没有这个方法：ping"}}`；**关掉 stdin 后服务立刻以退出码 0 退出**，日志里没有"正在关闭"，不走正常关闭 | packages/claude-runner/src/index.ts:20 `if (import.meta.main) await import("./main.ts")`，打包后是 `server.mjs:217483` 的 `if (import.meta.main) await Promise.resolve().then(() => (init_main(), main_exports));`；runner 的 main 接管 console（claude-runner/src/main.ts:11-14）、读 stdin（:50-52），stdin 关闭时 `runner.stdinClosed()` 调 `process.exit` | 照 4.2 删掉这一行。4.2 补一句实测的后果：托盘的控制通道就是 stdin/stdout，不删的话 `--control-stdio` 根本用不了，托盘一关 stdin 服务就不收尾地退出 |
| 6 | `opendots-mcp` 的位置是对的：`GET /api-tokens` 的 `mcpShim.scriptPath` 是 `app/opendots-mcp.mjs` | S/cli/shim-location.ts:32-34 先找 `./opendots-mcp.mjs` | 照 4.1 改成问 layout；开发时的候选要跟着 F13 改成 `mcp-shim-main.ts` |
| 7 | （spec 没写）`GET /.vite/license.md` 回 200，`application/octet-stream`，就是网页依赖的许可证清单 | vite 的 `build.license` 把清单写在输出目录里的 `.vite/license.md`（F4），整个目录拷成 `app/web` 以后被静态服务（S/http/static.ts）原样给出去 | 构建脚本第 4、6 步：把它从 `app/web/` 挪到 `licenses/` 用（或者用 `build.license.fileName` 写到输出目录以外再合并），`app/web/` 里不留 `.vite/`。不算泄密，只是不该出现在网页目录里 |
| 8 | （spec 没写）打包版的 `opendots-mcp.mjs` 直接跑时，同一件事做两遍 | 见 F13 | 见 F13 |

可选原生模块缺了不报错（F1）；主密钥文件落在临时 HOME 的 `.config/opendots/keys/` 下；SIGTERM 正常关闭，退出码 0。

**临时补丁（只改了 `release/.stage/f2/opendots/app/server.mjs`，没提交）：**

```
server.mjs:217482  new URL("./main.ts", import.meta.url)        → new URL("./claude-runner.mjs", import.meta.url)
server.mjs:217483  if (import.meta.main) await …(init_main()…)   → 删掉
server.mjs:222465  new URL("./worker.ts", import.meta.url)       → new URL("./info-worker.mjs", import.meta.url)
server.mjs:263620  new URL("../../web/dist", import.meta.url)    → new URL("./web", import.meta.url)
```

打补丁后：首页 200（`text/html`）、资源 200、启动的几行在 stdout、stdin 上的 JSON-RPC 没人理、关掉 stdin 服务照常跑（没有 `--control-stdio` 时本该如此）、SIGTERM 后"收到 SIGTERM，正在关闭"再退出码 0。F7、F9、F13 都用的这个打过补丁的目录。

**对 spec 的影响：** 4.1 的表"`migrationsDir`"一行注明打包后碰巧对；4.2 补上"关掉 stdin 直接退出"；3.2 第 4 或第 6 步写明 `.vite/` 不进 `app/web/`；4.1 的 `claudeRunnerEntry` 一行"S/runtimes/claude-dot.ts:201"改成 :202，并点名 adapter-claude/src/index.ts:60-64 这一层。

---

## F3：不压缩时依赖文件头的许可证注释留不留

**结论：只留一部分。** rolldown 默认 `comments: true`，只保留三类：legal 注释（含 `@license`、`@preserve`，或以 `/*!`、`//!` 开头）、注解（`@__PURE__` 等）、JSDoc（`/** … */`）。普通的 `/* … */` 和 `//` 注释一律去掉（rolldown 的类型说明原话："Regular line and block comments without these markers are always removed regardless of this option"，`rolldown/dist/shared/define-config-xoG-U3XZ.d.mts:900-915`、`CommentsOptions` 在 :353-366）。很多包的版权头是普通块注释，被去掉了。

**证据：** `node release/.stage/tools/f3-comments.mjs <产物>.map`（按 `.map` 的 `sourcesContent` 找每个源文件第一段带 Copyright 的注释，看那一行在产物里有没有）：

| 产物 | 源文件里有版权注释的 | 留下 | 去掉 |
| --- | --- | --- | --- |
| `server.mjs` | 92 | 31（3 个带 legal 标记，28 个是 JSDoc 形式：gaxios、gcp-metadata、google-auth-library、@google/genai、web-streams-polyfill、content-type） | 61（全是普通注释：`@earendil-works/pi-schema` 里抄的 typebox"Copyright (c) 2017-2026 Haydn Paterson"、bignumber.js"Copyright (c) 2025 Michael Mclaughlin"、isomorphic-git、diff3、@stablelib/base64、google-logging-utils，gaxios、google-auth-library 的一部分） |
| `info-worker.mjs` | 7 | 4（cssomnom、domino 的 select.js、turndown） | 3（@mozilla/readability 的"Copyright (c) 2010 Arc90 Inc"Apache-2.0 文件头，`grep -c Arc90 info-worker.mjs` 是 0；domino 的 DOMException.js 的 W3C 版权） |

带 legal 标记的一个没丢（`server.mjs` 里 `@license` 99 处、`/*!` 8 处）。我们自己源文件开头的 `// SPDX-License-Identifier: …` 也都被去掉了（`claude-runner.mjs` 里 0 处），所以 `tsdown.config.ts` 给每个产物加了 `banner`（`/*! … SPDX-License-Identifier: GPL-3.0-or-later … */`，runner 是 MIT），legal 注释形式，以后再打包也留得住。

**对 spec 的影响：** 9.1"rolldown 会不会去掉某些注释未核实"改成已核实：会去掉普通注释里的版权头（举 Readability 的 Apache-2.0 头为例），所以 `THIRD_PARTY_NOTICES.txt` 必须按模块清单取每个包的 LICENSE、NOTICE 原文，这一条从"不依赖它"升格为"唯一来源"。另加一句：四个产物开头用 tsdown 的 `banner` 写自己的许可证声明（legal 注释形式）。

---

## F4：vite 的 `build.license` 产物

**结论：** `build.license: true` 时在输出目录写 `.vite/license.md`（vite `index.d.ts:2862-2866`，默认关）；`build.license: { fileName: "….json" }` 时写 JSON。只列打进网页的 npm 包，不列工作区包（`@opendots/contracts`）。

**证据：** `node release/.stage/tools/build-web.mjs <输出目录> <仓库根>`（编程调用 vite 的 `build()`，`configFile` 用产品的 vite.config.ts，只覆盖 `build.outDir` 和 `build.license`；产品配置没改）：

```
release/.stage/web/index.html                     1.00 kB
release/.stage/web/.vite/license.md               6.76 kB
release/.stage/web/assets/index-B1d8u1uY.css     97.85 kB
release/.stage/web/assets/index-D4sJN4oq.js   1,022.98 kB
```

- Markdown 的格式：开头 `# Licenses` 和一句 "The app bundles dependencies which contain the following licenses:"，然后每个包一节 `## <包名> - <版本> (<SPDX>)`，下面是 LICENSE 原文。6 个：@tanstack/query-core 5.107.1、@tanstack/react-query 5.107.1、react-dom 19.3.1、react 19.3.1、scheduler 0.28.0、zod 4.6.7，都是 MIT。
- JSON（`fileName: ".vite/license.json"`）：数组，每项 `{name, version, identifier, text}`。构建脚本合并进 `THIRD_PARTY_NOTICES.txt` 时用 JSON 省事。
- 位置在网页输出目录里，会跟着进 `app/web/` 被静态服务给出去（F2 第 7 条）。
- 网页一共 5 个文件（另有 `theme-init.js`），1.13MB；spec 2.1 写的"网页 856KB"偏小。

**对 spec 的影响：** 3.2 第 4 步写明：用 `build.license: { fileName: ".vite/license.json" }`（改 vite.config.ts 或构建脚本里编程调用都行），读完挪走，`app/web/` 里不留 `.vite/`；2.1 的网页体积改成约 1.1MB。

---

## F5：下载 Node 并校验，看 zip 的布局

**结论：** v26.13.1 在 nodejs.org/dist 上；两个文件的 SHA-256 和 `SHASUMS256.txt` 一致；`SHASUMS256.txt` 的签名用 nodejs/release-keys 的 keyring 验过，签名人 Antoine du Hamel（5BE8A3F6C8A5C01D106C0AD820B1A390B168D356），和 spec 3.2 第 2 步写的一样。zip 的布局和 S/effects/runtimes.ts:108-112 拼的路径一致。`scripts/package/node.json` 已写。

**证据：**

- 下载到 `release/.cache/node-v26.13.1/`（nodejs.org 直连；Linux 包第一次下到一半连接被重置，`curl -C -` 续上）：

```
e2edda75bfb089654705cf65a13b58933bfd5f57148e8ebda916f58a2474f1f7  node-v26.13.1-win-x64.zip      （41,166,246 字节）
5c063e46bab0fbc1c17cc445d7ff129cbdcd0471be6ed83b6ab864f8143bc864  node-v26.13.1-linux-x64.tar.xz （sha256sum 和 SHASUMS256.txt 的同名行一字不差）
```

- keyring：`https://github.com/nodejs/release-keys/raw/main/gpg/pubring.kbx`（直连超时，经本机代理下到；95,960 字节，"GPG keybox database version 1, created-at Tue Sep 1 2026"），放 `release/.cache/release-keys/`。
- `gpgv --keyring <临时>/pubring.kbx SHASUMS256.txt.sig SHASUMS256.txt`：`Good signature from "Antoine du Hamel <antoine.duhamel@platformatic.dev>"`，`using EDDSA key 5BE8A3F6C8A5C01D106C0AD820B1A390B168D356`，签名时间 2026-11-12 00:42:28 CST。
- **要注意：** `gpgv --keyring … SHASUMS256.txt.asc` 也报 Good signature，但多一句 `WARNING: not a detached signature; file 'SHASUMS256.txt' was NOT verified!`：`.asc` 是明文签名（clearsign），验的是 `.asc` 里嵌的那份文本，不是旁边的 `SHASUMS256.txt`。`gpgv --output - SHASUMS256.txt.asc` 取出的文本和 `SHASUMS256.txt` 只差末尾一个空行。
- zip 布局（顶层目录 `node-v26.13.1-win-x64/`，2398 个文件，解开 112,902,128 字节）：`LICENSE` 159,309 字节、`node.exe` 100,089,160 字节、`node_modules/npm/bin/npm-cli.js`（56 字节，内容是 `require('../lib/cli.js')(process)`）、`npm`、`npm.cmd`、`npm.ps1`、`npx*`、`nodevars.bat`、`install_tools.bat`、`CHANGELOG.md`、`README.md`。runtimes.ts:110 的 Windows 分支拼 `join(dirname(execPath), "node_modules", "npm", "bin", "npm-cli.js")`，对得上。
- linux tar.xz（5828 项）：`bin/node`、`lib/node_modules/npm/bin/npm-cli.js`、`LICENSE`，和 runtimes.ts:110 的另一支 `join(base, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js")` 对得上。

**对 spec 的影响：** 3.2 第 2 步的 `pin-node.ts` 写明验签的做法：用 `gpgv --keyring <临时 keyring> SHASUMS256.txt.sig SHASUMS256.txt`（分离签名），或者 `gpgv --output - SHASUMS256.txt.asc` 后**从输出里**取哈希；不能只跑 `gpgv SHASUMS256.txt.asc` 再读旁边的 `SHASUMS256.txt`。keyring 从 release-keys 的 `gpg/pubring.kbx` 取（有 `gpg-only-active-keys/` 的话用它更好，未看）。组装时去掉压缩包的顶层目录。`node.json` 多记了一个 `signer` 字段，可留可删。

---

## F7：打包后的服务从外面接假模型走场景 1

**结论：能接，跑到了"派 Agent"。** 最省事的接法：Dot 的模型用 pi-ai 内置的 `openai/gpt-5`（它的 api 是 `openai-responses`），模型配置里的 `baseUrl` 指到 testkit 的 `FakeResponses`（`http://127.0.0.1:<端口>/v1`），服务的环境变量给 `OPENAI_API_KEY=sk-fake-…`（S/runtime/models.ts：模型和供应商都没填密钥名时，pi-ai 自己读供应商的环境变量）。不用改服务，不用 testkit 里没有的东西。再往下（检查点提交 → 交回）走不了：testkit 的 `fake-codex` 不是可执行文件。

**证据：** `node release/.stage/tools/f7-scenario1.mjs <打过补丁的目录> <仓库根>`：

1. 驱动脚本起 `FakeResponses`（直接 import `packages/testkit/src/fake-responses.ts`，它只用 Node 内置模块），按请求里 `function_call_output` 的个数依次回 `work_order_open` → `workspace_request` → `agent_spawn` → 一句话。
2. 起服务，经 `/pair?code=…` 拿会话 Cookie，`PATCH /settings {patch: {codex: {binary: <假 codex>}}}`，`POST /projects`（临时 git 仓库），`POST /dots {model: {provider: "openai", modelId: "gpt-5", baseUrl: <假服务>}, projectIds: [...]}`，`POST /dots/:id/messages {text: "帮我在仓库里加一份说明"}`。
3. 结果：假服务收到 5 个 `POST /v1/responses`（没有别的路径）；任务单"加说明"`working`；建了 worktree 工作区（`ready`）；Agent"写说明"先 `queued` 后 `failed`；假 codex 被调了 `--version`、`login status`（探测）和 `app-server`（派 Agent，经进程管理器）；日志 `[codex] 打开 Codex 会话失败 {error: "codex app-server 提前退出"}`（假 codex 退出码 3）。服务 SIGTERM 正常退出。
4. 在 `unshare -rn sh -c 'ip link set lo up && exec node …/f7-scenario1.mjs …'` 里重跑：结果一样（5 个模型请求，Agent 派出后失败），说明整个过程不需要外网。

**走不下去的原因：** m6-spec 11.2 第 7 步写"假 Codex（testkit 的 fake-codex，`settings.codex.binary` 指过去）"，但 `packages/testkit/src/fake-codex.ts` 是进程内的 `AgentDriver`（文件头第 2～3 行："场景测试里代替真实的 app-server"），经 `createOpenDots` 的 `createDrivers` 选项注入，打包后的服务从外面接不进去；testkit 里也没有说 app-server 协议的独立假程序。

**对 spec 的影响（11.2 第 7 步，三选一）：**

- (a) 只跑到"派 Agent"（本次的做法）：断言任务单、工作区、Agent 记录、假 codex 被以 `app-server` 起过。
- (b) testkit 加一个独立的假 `codex app-server`（stdio 上的 JSON-RPC，照 `packages/adapter-codex/test/fixtures/*.ndjson` 的帧回放，收到 `turn/start` 时改文件、调 `submit_report`），`settings.codex.binary` 指过去，就能走完"检查点提交 → 交回"。新工作，估计半天到一天。
- (c) 真 codex 加 FakeResponses、在断网命名空间里跑（m5-checks 的做法）。要跑真的 codex，按规矩先问你。

推荐 (b)；时间不够就 (a)，把 11.2 第 7 步的"接不进就只跑到派 Agent"改成默认做法，并删掉"fake-codex，`settings.codex.binary` 指过去"这句。

---

## F9：SEA

**结论：D-115 不变，不用 SEA。** 能跑起 `server.mjs`（`mainFormat: "module"`），但 `spawn(process.execPath, …)` 不管带什么参数都跑内嵌的主脚本，runner、`opendots-mcp`、npm 都要改；不带 VFS 时从真文件系统 `import()` 失败，runner 加载不了 SDK；体积和"官方 Node 加 .mjs"差不多（win-x64：109.4MB 对 100.1MB + 10.5MB）；官方签名失效。细节、命令、表格见 [m6-sea.md](./m6-sea.md)。

**对 spec 的影响：** 第 14 节第 15 题"已知的结论"补一条实测：不带 VFS 时 `import()` 加载不了文件系统上的模块（`ERR_UNKNOWN_BUILTIN_MODULE`），带 VFS 时 Worker 加载不了 VFS 里的文件；`--version`、`-e` 也照样跑内嵌的主脚本。

---

## F10：服务起的子进程拿不到继承来的管道

**结论：Linux 上成立；按源码，Windows 上对托盘传进来的三路标准句柄也成立。** Node 启动时调 `uv_disable_stdio_inheritance()`：Linux 上给 0～15 号和之后连续打开的描述符设 `FD_CLOEXEC`；Windows 上把三个标准句柄和 CRT 继承表（`STARTUPINFO.lpReserved2`）里的句柄都去掉 `HANDLE_FLAG_INHERIT`。W3 的人工核对照旧要做。

**Linux 上的证据：**

- `node release/.stage/tools/f10-fd.mjs <官方 node>`：外层以四路 `pipe`（0、1、2 和一路额外的 3）起一个 node 父进程，父进程再用新的三路 `pipe` 起一个 node 子进程和一个 `/bin/sleep`。父进程的 0～3 是 `socket:[400904689]`、`socket:[400904691]`、`socket:[400904693]`、`socket:[400904695]`（Node 在 Unix 上的 `pipe` 其实是 socketpair）；两个子进程的 `/proc/<pid>/fd` 只有自己的 0、1、2（新的 socket），`leaked: []`，fd 3 也没跟过去。
- 打包后的服务实测（F7 的脚本里加了一段）：服务自己的 0～2 是 `socket:[401211726]`、`socket:[401211728]`、`socket:[401211730]`；经进程管理器起的假 `codex app-server` 的 `/proc/$$/fd`：0～2 是新的 socket（`401209123`、`401209125`、`401209127`），3 是进程管理器自己的 `pipe:[401219990]`（S/process/linux.ts:136 的第四路），10 是 shell 脚本本身。没有服务的那三个。

**源码（都钉在 Node v26.13.1 自带的 libuv 1.52.1 上，`process.versions.uv` 是 `1.52.1`）：**

- Node 调用处：[src/node.cc#L889-L893](https://github.com/nodejs/node/blob/v26.13.1/src/node.cc#L889-L893)，在 `InitializeNodeWithArgsInternal()`（第 875 行起）里：

  ```cpp
  // Make inherited handles noninheritable.
  if (!(flags & ProcessInitializationFlags::kEnableStdioInheritance) &&
      !(flags & ProcessInitializationFlags::kNoStdioInitialization)) {
    uv_disable_stdio_inheritance();
  }
  ```

  `node` 可执行文件走 `StartInternal()`（[#L1664-L1672](https://github.com/nodejs/node/blob/v26.13.1/src/node.cc#L1664-L1672)），调 `InitializeOncePerProcessInternal(args)` 不带标志，默认是 `kNoFlags`（[#L1177-L1179](https://github.com/nodejs/node/blob/v26.13.1/src/node.cc#L1177-L1179)），所以一定会调。
- libuv Unix：[src/unix/core.c#L800-L809](https://github.com/libuv/libuv/blob/v1.52.1/src/unix/core.c#L800-L809)，"Set the CLOEXEC flag on all open descriptors. Unconditionally try the first 16 file descriptors. After that, bail out after the first error."
- libuv Windows：[src/win/process-stdio.c#L68-L95](https://github.com/libuv/libuv/blob/v1.52.1/src/win/process-stdio.c#L68-L95)，对 `GetStdHandle(STD_INPUT_HANDLE)`、`STD_OUTPUT_HANDLE`、`STD_ERROR_HANDLE` 调 `SetHandleInformation(handle, HANDLE_FLAG_INHERIT, 0)`，再对 `GetStartupInfoW` 的 `lpReserved2` 里的 CRT 句柄调 `uv__stdio_noinherit()`（[#L373-L383](https://github.com/libuv/libuv/blob/v1.52.1/src/win/process-stdio.c#L373-L383)）。注释自己说 "There is no guarantee that this function does a perfect job."
- libuv Windows 起子进程：[src/win/process.c#L1067-L1076](https://github.com/libuv/libuv/blob/v1.52.1/src/win/process.c#L1067-L1076) 的 `CreateProcessW(…, 1 /* bInheritHandles */, …)`：所有仍可继承的句柄都会进子进程，所以上一条是关键。

**Windows 上成立的条件：** 托盘把三路管道作为子进程的 `hStdInput`、`hStdOutput`、`hStdError` 传给 node（.NET `Process.Start` 加 `RedirectStandard*` 就是这样）。控制通道必须只用这三路：再加一个靠句柄继承传的第四个句柄（不是标准句柄也不在 CRT 表里），node 不会清它的继承标志，会漏给每个子进程。另外 `bInheritHandles=TRUE` 意味着 node 自己同时起两个子进程时，一个子进程可能拿到另一个的管道句柄（libuv 的已知局限），和托盘的管道无关。

**对 spec 的影响：** 5.3 写明"控制通道只用标准输入输出，不另开句柄"，附上面两处源码链接；15.2 W3 的"怎么验"不变。4.4 引的 libuv 行号（`process.c:1099-1115`，v1.x 分支）改成钉版本的 [v1.52.1 process.c#L1034-L1049](https://github.com/libuv/libuv/blob/v1.52.1/src/win/process.c#L1034-L1049)（`CREATE_NO_WINDOW` 那段），5.2 引的 Job 设置在 [v1.52.1 process.c#L77-L96](https://github.com/libuv/libuv/blob/v1.52.1/src/win/process.c#L77-L96)。

---

## F11：直接调 `node:child_process` 的地方

**结论：** 产品代码（不含测试、testkit）里没有 `stdio: "inherit"`；Windows 上会走到的直接调用都带 `windowsHide: true`，没有 win32 上的 `detached`。但有两处和 spec 写的不一样：**Codex 的探测不经进程管理器**；`S/git/test-helpers.ts` 在 `src/` 里、没带 `windowsHide`（只有测试用）。

**证据：** `grep -rnE 'from "node:child_process"' packages --include=*.ts`，去掉 `test/`、`*.test.ts`、`testkit/`，再逐个看调用：

| 位置 | 调用 | `windowsHide` | `detached` | stdio | 平台、生产里用不用 |
| --- | --- | --- | --- | --- | --- |
| S/process/windows.ts:89 | `execFile` | 有 | 没有 | 默认管道 | win32，生产 |
| S/process/windows.ts:155-163 | `spawnChild`（pgroup.ts:16 的包装） | 有（:162） | 没有 | 三路 pipe | win32，生产 |
| S/git/exec.ts:32-36 | `spawn` | 有 | 没有 | 三路 pipe | 全平台，生产里 git 经 `processes.runPlatform`（S/app.ts:474-480），这个是默认实现 |
| S/workspace/process.ts:68 | `spawn("taskkill", …)` | 有 | 没有 | `"ignore"` | win32；`localProcessManager` 只有 testkit/e2e/real-codex-slash-tmp-probe.ts 用 |
| S/workspace/process.ts:104-110 | `spawn` | 有 | `process.platform !== "win32"` | 三路 pipe | 同上，只有 e2e 用 |
| S/process/pgroup.ts:99-106 | `spawnChild` | **没有** | `true` | 三路 pipe | 只在 darwin 和其他 POSIX（S/process/manager.ts:75、:78）；win32 走 windows 后端（:72-73） |
| S/process/linux.ts:136 | `spawnChild` | 没有 | 没有 | 四路 pipe | linux |
| S/process/linux.ts:385 | `execFile(systemctl …)` | 没有 | 没有 | 默认 | linux |
| S/process/proctable.ts:89 | `execFile("/bin/ps", …)` | 没有 | 没有 | 默认 | darwin |
| S/git/test-helpers.ts:38 | `execFileSync("git", …)` | **没有** | 没有 | 三路 pipe | 在 `src/` 里，但只被 `*.test.ts` import（runtime/stale-locks、workspace/sandbox 等 5 个测试） |
| packages/claude-runner/src/install-info.ts:93 | `execFile(exe, ["--version"])` | 有 | 没有 | 默认 | 全平台，runner 里 |
| packages/adapter-codex/src/probe.ts:39-40 | `nodeSpawn`（`defaultProbeSpawn`） | 有 | 没有 | 三路 pipe | **生产里用的就是它**，见下 |
| packages/adapter-claude/src/probe.ts:40-41 | `nodeSpawn` | 有 | `process.platform !== "win32"` | 三路 pipe | 默认实现；生产传 `managedProbeSpawn`（S/app.ts:598） |
| packages/adapter-acp/src/probe.ts:44-45 | `nodeSpawn` | 有 | `process.platform !== "win32"` | 三路 pipe | 默认实现；生产传 `managedProbeSpawn`（S/app.ts:606）。:293、:341 的 `spawn` 是注入的变量（:253） |

**Codex 探测直接起子进程：** packages/adapter-codex/src/driver.ts:145-153 的 `probe()` 调 `probeCodex({…, ...deps.probe})`，probe.ts:169-175 的默认 `spawn` 是 `defaultProbeSpawn`（probe.ts:39-40，直接 `nodeSpawn`）；S/app.ts:549-560 建 Codex 驱动时没传 `probe`。所以 `codex --version`、`codex login status`、探测用的 `codex app-server` 都是服务直接起的，不登记、不进 odjob 的 Job（F7 的假 codex 日志里能看到这三次调用）。Windows 上托盘强杀 node 时，这个直接子进程在 libuv 的 Job 里会跟着死，但它的后代（比如 npm 装的 Codex 由 node 再起原生 `codex.exe`）因为 `SILENT_BREAKAWAY_OK` 不在 Job 里，会留下来，直到发现 stdin 断了。探测每步 20 秒超时，影响小，但和 5.2 的"生产里 Codex、Claude runner、检测……都经进程管理器"不符。

**对 spec 的影响：**

- 5.2 那句改准："检测"只指 Claude、ACP 的探测；Codex 的探测是直接起的。二选一：B 块在 S/app.ts:549 传 `probe: { spawn: managedProbeSpawn(…) }` 让它也经进程管理器（推荐，和 Claude、ACP 一致），或者在 5.2 照实写成例外。
- 4.4 的"现在都带了"补全：S/workspace/process.ts:68、:104，packages/claude-runner/src/install-info.ts:93 也带了。
- 4.4 的源码扫描单测：POSIX 白名单列 S/process/linux.ts、S/process/proctable.ts、S/process/pgroup.ts（pgroup.ts:105 是字面的 `detached: true`，只在 POSIX 用，按文件放行）；`S/git/test-helpers.ts` 要么改名进测试目录，要么按"只被测试 import"放行；注入的 `spawn` 变量照 spec 不算。

---

## F12：Claude Agent SDK 的特征串

**结论：** 用两条：`Query closed before response received` 和 `CLAUDE_AGENT_SDK_VERSION`。它们在钉住版本的 `sdk.mjs` 里，是代码（字符串字面量、标识符）不是注释，被重新打包也留得住；在我们四个产物和 `packages/**/*.ts` 里都没有。

**证据：**

- 版本：packages/adapter-claude/src/versions.ts:11 `CLAUDE_TESTED_SDK_VERSION = "0.3.326"`。
- 取包：`npm install` 到临时目录先直连超时（`ETIMEDOUT`）、再经 `HTTPS_PROXY` 指的本机代理被拒（`ECONNREFUSED`，那个代理端口没开）；改用 `npm pack @anthropic-ai/claude-agent-sdk@0.3.326 --pack-destination <工具链目录>/dl/claude-sdk-0.3.326 --cache <工具链目录>/home/.npm --userconfig <工具链目录>/home/.npmrc` 直连成功（只取这一个 tgz，不装依赖），解到同目录的 `x/`。`sdk.mjs` 1,460,163 字节，压缩过的，开头 `// (c) Anthropic PBC. All rights reserved. …`、`// Version: 0.3.326`。没打包、没提交它的任何文件。
- 候选串在三处的出现次数（`grep -c -F`）：

| 串 | `sdk.mjs` | 我们的四个产物 | `packages/**/*.ts` 的文件数 |
| --- | --- | --- | --- |
| `Query closed before response received` | 1（`function rI(){return Error("Query closed before response received")}`） | 0 | 0 |
| `CLAUDE_AGENT_SDK_VERSION` | 2（导出名，和 `process.env.CLAUDE_AGENT_SDK_VERSION="0.3.326"`） | 0 | 0 |
| `Claude Code executable not found at` | 1 | 0 | 0 |
| `CLAUDE_CODE_ENTRYPOINT` | 6 | 0 | 0 |
| `Anthropic PBC` | 1（注释） | 0 | 0 |
| `Claude Code process exited` | 1 | 0 | 1（不能用） |
| `pathToClaudeCodeExecutable` | 有 | 4（runner 的 options.ts） | testkit 有（不能用） |
| `claude-agent-sdk` | 2 | 8 | 18（不能用，m6-spec 9.2 已说明） |

- 不用注释里的串（`Anthropic PBC`、`Version: 0.3.326`）：SDK 被打进来时注释会被去掉（F3），查不到。
- 前两条在同包的 `core.mjs` 里也有（各 1 次），SDK 的其他入口被打进来也能查到。

**对 spec 的影响：** 9.2 第 2 条填上这两个串；补一句"特征串必须是代码里的字面量或标识符，不能取注释"。换 SDK 版本时（versions.ts）要重新确认这两个串还在。

---

## F13：`opendots-mcp.mjs` 经符号链接跑

**结论：** 打包后的 `opendots-mcp.mjs` 经目录符号链接跑能用（领令牌、桥接、调只读工具都通）；现在的 `mcp-shim.ts` 经符号链接跑什么都不做、以 0 退出，证明 3.2 第 3 步的改动有必要。另外发现：**照现在的源码打包，直接跑（不经链接）时同一件事做两遍**，B 块必须把 `mcp-shim.ts` 末尾的判断挪走。

**证据：** `/tmp/od-f13/install-link → 打过补丁的安装目录`，`/tmp/od-f13/src-link → packages/server/src`，都用官方 node 跑，不带参数（应该打印用法、退出码 2）：

| # | 跑的 | 输出 | 退出码 |
| --- | --- | --- | --- |
| 1 | 打包版，直接 `node app/opendots-mcp.mjs` | 用法**打印了两遍** | 2 |
| 2 | 打包版，经链接 `node /tmp/od-f13/install-link/app/opendots-mcp.mjs` | 用法一遍 | 2 |
| 3 | 源码，直接 `node packages/server/src/cli/mcp-shim.ts` | 用法一遍 | 2 |
| 4 | 源码，经链接 `node /tmp/od-f13/src-link/cli/mcp-shim.ts` | **什么都没有** | **0** |

- 第 4 行就是 spec 3.2 第 3 步说的问题：S/cli/mcp-shim.ts:462 `fileURLToPath(import.meta.url) === process.argv[1]`，`import.meta.url` 是解析过链接的真实路径，`argv[1]` 只 resolve 不解析链接。
- 第 1 行：临时入口无条件调 `runShim`，打进来的 `mcp-shim.ts` 自己的判断（产物 `opendots-mcp.mjs:394`）在直接跑时也成立，`runShim` 跑了两次。桥接模式下就是两个桥读同一个 stdin、往同一个 stdout 写，你终端里的 Claude、Codex 会收到乱的、重复的响应。
- 端到端（`node release/.stage/tools/f13-mcp.mjs <安装目录> /tmp/od-f13/install-link`）：网页会话建一个 `read` 档位的令牌，经链接跑 `opendots-mcp.mjs pair <码> --url …`，退出码 0，令牌文件写在临时 HOME 的 `.config/opendots/clients/`，打印的命令用的是真实路径（不是链接路径）；再经链接跑 `--token-file … --url …` 桥接：`initialize` 回 `serverInfo {name: "opendots", version: "1"}`，`tools/list` 回 7 个工具（`opendots_overview`、`opendots_dot_read`、`opendots_work_orders`、`opendots_agents`、`opendots_inbox`、`opendots_projects`、`opendots_wait`），调 `opendots_overview` 回"Dot：（还没有 Dot）……未读通知：1 条"，stderr 为空。

**对 spec 的影响（3.2 第 3 步）：** "`mcp-shim.ts` 照旧导出 `runShim` 给测试用，开发时照旧 `node mcp-shim.ts`"改成：`mcp-shim.ts` 末尾的"是不是主模块"判断（:462-466）删掉，`processIo()`（:447-460）导出；新的 `S/cli/mcp-shim-main.ts` 只做 `runShim(processIo())`；开发时跑 `node packages/server/src/cli/mcp-shim-main.ts`；S/cli/shim-location.ts:33 开发时的候选从 `./mcp-shim.ts` 改成 `./mcp-shim-main.ts`（网页、`pair` 打印的命令跟着变）。不改的话，构建时"入口文件里出现 `=== process.argv[1]`"的扫描会让构建失败（这条扫描规则是对的，留着）。临时入口 `scripts/package/entries/opendots-mcp.ts` 到时删掉，`tsdown.config.ts` 改指 `mcp-shim-main.ts`。

---

# 第二部分：工具链（F6、F8）

2026-11-21。照 D-319 在这台机器上装了 mono、wine、Inno。

**这一部分是集成者补写的。** 做这部分的子 agent 已经做完了编译、在 wine 下运行和打安装程序。它在交报告之前被平台按使用政策拒绝了（"refused this request under its usage policy. Do not retry"），所以没有交来报告，也没有重试。下面的结论是集成者读它留下的日志和产物、重跑几条只读的检查写成的。重跑的检查有：PE 头、`monodis`、TrayCore 测试、mcs 的 `-sdk` 对照、Inno 的签名和哈希。没调模型。

**装了什么、放在哪：**

| 项 | 值 |
| --- | --- |
| mono | apt 装的 `mono-devel` 6.8.0.105（Ubuntu 24.04 的包，装进 `/usr`，连带 154 个包） |
| wine | apt 装的 `wine`、`wine64` 9.0（只有 64 位，没装 `wine32:i386`）；另有 `xvfb` |
| Inno Setup | 6.7.4、7.1.1（x64 版安装程序），装进 wine 前缀 |
| 工具目录 | 单独的工具链目录（`<工具链目录>`），2.9 GB：`dl/` 是下载，`src/` 是样品源码，`out/` 是产物，`logs/`，`scripts/env.sh` 让 HOME、XDG_*、WINEPREFIX 都指到这个目录。m6-spec v1.0 起构建脚本不再假定工具链在哪：出 Windows 包必须给 `--toolchain-env <文件>` 或设 `OPENDOTS_TOOLCHAIN_ENV`，样例是 `scripts/package/windows/toolchain-env.example.sh`（m6-spec 3.3） |
| docker | Inno 6 的编译器是 32 位的，本机的 64 位 wine 跑不了。所以 agent 起过一个一次性容器 `opendots-f8-inno`：先拉 `amake/innosetup`，超时了；改用本地已有的 Debian 12 镜像，在里面装了 `wine32`（8.0），把工具目录挂成 `/tc`，wine 前缀用 `/tc/wine-docker`。容器已经删掉，Debian 12 镜像还在本机。spec 没写可以用 docker，这一步事先没问你 |

## F6：mono 编托盘和 odjob

**结论：能用，但必须加 `-sdk:4.8`。**

- **样品：** `src/tray/{Tray,TrayCore,TrayCoreTests,Echo}.cs`（托盘的最小样品，Echo 是假服务）、`src/odjob/odjob.cs`，产物在 `out/f6/`。
- **PE 头（集成者重读）：**
  - `OpenDots.exe`：PE32，子系统 2（WINDOWS_GUI），13.8 KB。
  - `odjob.exe`：PE32，子系统 3（WINDOWS_CUI），11.8 KB。
  - machine 都是 0x14c。CLR 程序是 AnyCPU，在 64 位 Windows 上按 64 位跑。
  - 和第 3.2 节第 7 步要求的子系统一致。
- **引用表（`monodis --assemblyref`）：**
  - 托盘只引用 mscorlib、System、System.Windows.Forms、System.Drawing（都是 4.0.0.0）。
  - odjob 只引用 mscorlib。
  - 没有带进 mono 自己的程序集。
- **TrayCore 测试：** `mono out/f6/TrayCoreTests.exe` 跑了 16 个用例、92 步，0 失败。覆盖的有：
  - 2 秒后重启，10 分钟内第 4 次崩溃就停下，边界是"差 1 毫秒"；
  - 手动重新启动后崩溃记录清零；
  - 退出码 0 时托盘跟着退，退出码 70 但你选了退出时不重启；
  - 30 秒强制结束；注销最多等 4 秒；
  - 等重启的 2 秒里你选了退出；启动失败后手动重试。
- **变异：** `out/f6/mut/` 里改了 `CrashLimit`、`RestartDelayMs` 的两份变体，用来看测试能不能抓住改动。日志里没有留下结果，这一条没核实。
- **wine 下实跑：** 托盘起 Echo 当子进程、重启一代（gen=2），收到 quit 后子进程以 0 退出，托盘以 0 退出（`out/f6/tray-wine*.log`）。
  - 带 `-bom` 的那一版故意用了带 BOM 的编码对象，子进程收到的第一个字符是 U+FEFF。
  - 不带 BOM 的那一版，第一个字符是 `{`。
  - 第 5.3 节的编码约束是对的。
- **新发现：mcs 默认编译对照的是 mono 自己的 4.5 程序集，比 .NET Framework 4.8 多出一些接口。** 下表是集成者重跑的对照：

| 样品 | 默认 | `-sdk:4.8` |
| --- | --- | --- |
| `p.StandardInputEncoding = …`（.NET Framework 4.8 没有，.NET Core 2.1 起才有） | **编得过** | CS1061，编不过 |
| `Environment.TickCount64` | CS0117 | CS0117 |
| C# 6 的插值字符串、`?.`、`nameof` | 编得过 | 编得过 |

  默认编出来的 exe 在 Windows 的 .NET Framework 4.8 上一跑到这一行就报 `MissingMethodException`，Linux 上的 mono 测试测不出来。偏偏第 5.3 节点名不能用的就是 `StandardInputEncoding`。所以构建脚本编两个 exe 都要带 `-sdk:4.8`，对照 `/usr/lib/mono/4.8-api` 的参考程序集，D 块的开发也一样。`out/sdktest/` 里有按 4.5、4.7.2、4.8、4.8-api 分别编的 odjob，都编得过。
- **可重复构建：** 同一份 odjob 源码编两次（`out/f6/det/`），哈希不一样：mcs 每次写新的 MVID 和时间戳。spec 没有要求可重复构建，记下来；要做的话 A 块得另想办法，比如编完把这两处清零。

**对 spec 的影响：** 第 3.2 节第 7 步、第 3.3 节的 mcs 命令加 `-sdk:4.8`，写明理由；第 15.1 节 F6 标成已核实。

## F8：wine 加 Inno 编安装程序

**结论：用 Inno 7.1.1（D-320 的首选）。** 它在本机只有 64 位的 wine 9.0 上就能编。6.7.4 的编译器是 32 位的，要 32 位 wine，只在 docker 里编成过。

- **样品：** `src/iss/opendots-test.iss`。用了 `PrivilegesRequired=lowest`、`CloseApplications=no`、`{autopf}`、`[Run]` 带 `--after-install` 和 `postinstall nowait`、`[Code]` 的 `PrepareToInstall` 和 `Log`；带 `/DX64` 时加上 `SetupArchitecture=x64`。
- **编译结果：**

| 编译器 | 在哪编的 | 结果 | 产物 |
| --- | --- | --- | --- |
| 7.1.1，32 位安装程序 | 本机 wine 9.0 | 成功（2.8 秒） | 2,163,478 字节 |
| 7.1.1，`/DX64`，64 位安装程序 | 本机 wine 9.0 | 成功（4.8 秒） | 2,908,823 字节，PE32+，machine 0x8664，子系统 2 |
| 7.1.1，32 位和 64 位 | docker（Debian 12 + wine 8.0 的 32 位） | 成功，大小和本机编的一样 | — |
| 6.7.4 | docker | 成功（3.3 秒） | 2,163,344 字节 |
| 6.7.4 | 本机 | 安装程序能在 wine 的实验性 WoW64 模式下跑，但没有在本机编成过 | — |

- **下载校验（集成者重做）：**
  - 6.7.4：`.issig` 用 `def02.ispublickey` 验过，ECDSA P-256，大小、哈希、签名都对。验签照 issrc 的 `ISSigFunc.pas` 实现在 `scripts/issig-verify.py`。哈希 `a5499293…0e8c` 和 GitHub release 接口给的 digest 一致。
  - 7.1.1-x64：只比对了 GitHub release 接口的 digest，一致（`8a5a6711…b3f0`）。它的 `.issig` 没下载，没验签。
  - 两份公钥（官网的和 GitHub 上的）一样。
- **没核实的：**
  - 编出来的安装程序在 wine 里装上以后，注册表写到了哪里（`f8-docker.sh` 有 `setup`、`query` 两步，看 HKCU 的 Uninstall 键在、HKLM 的不在），日志里没有留下结果。
  - Windows 上的 SmartScreen 和"智能应用控制"照旧要靠 W 系列实测。
  - 7.1.1 的 `.issig` 没验签。

**对 spec 的影响：**
- 第 3.3 节写明：7.1.1 在只有 64 位的 wine 上能编，6.7.4 要 32 位 wine（`wine32:i386`），所以用 7。
- `build-windows.ps1` 的退路不变。
- 构建机装 Inno 前，照 6.7.4 的做法用 `.issig` 验签，A 块把验签的做法写进构建说明。
- 第 15.1 节 F8 标成已核实，安装后的注册表那一条留到 W 系列。

---

## 要改 spec 的地方（汇总）

| 节 | 改什么 | 来自 |
| --- | --- | --- |
| 2.1 | 体积：四个 .mjs 共 10.5MB、`.map` 18.5MB（不是"10～15MB"）；网页约 1.1MB（不是 856KB） | F1、F4 |
| 3.2 第 2 步 | 验签用 `.sig` 对 `SHASUMS256.txt`，或从 `gpgv --output - .asc` 的输出里取哈希；组装时去掉压缩包顶层目录 | F5 |
| 3.2 第 3 步 | "留作外部的只有 `node:*`"改成"Node 内置模块（含不带前缀的 `fs`、`path`）"；"怎么配未核实"改成已核实（每入口一份配置 + `codeSplitting:false`），配置里用绝对路径 | F1 |
| 3.2 第 3 步 | `opendots-mcp` 的做法：删 `mcp-shim.ts:462-466` 的判断、导出 `processIo`、开发时跑 `mcp-shim-main.ts`、`shim-location.ts:33` 跟着改 | F13 |
| 3.2 第 3 步、第 13 节第 3 条 | 产物扫描的 `.ts"` 规则收窄到 `packages/` 来源的模块（或只查 `new URL("./….ts"`、`import("./….ts")`），pi-ai 的 `auth/oauth/load.js`、`bedrock-converse-stream.lazy.js` 列白名单 | F1 |
| 3.2 第 4、6 步 | `build.license` 用 JSON（`fileName: ".vite/license.json"`），读完挪走，`app/web/` 里不留 `.vite/` | F2、F4 |
| 4.1 | `migrationsDir` 一行注明"打包后碰巧对"；`claudeRunnerEntry` 一行改 claude-dot.ts:202，补 adapter-claude/src/index.ts:60-64 | F2 |
| 4.2 | 补实测后果：启动输出跑到 stderr、stdin 被当成 runner 的 JSON-RPC、关掉 stdin 服务以 0 退出不收尾 | F2 |
| 4.4 | "现在都带了"补 S/workspace/process.ts:68、:104，claude-runner/src/install-info.ts:93；扫描白名单补 pgroup.ts、`S/git/test-helpers.ts` 的处理；libuv 行号钉到 v1.52.1（`process.c#L1034-L1049`） | F10、F11 |
| 5.2 | "检测都经进程管理器"改准：Codex 探测是直接起的（adapter-codex/src/driver.ts:145-153、probe.ts:39-40，S/app.ts:549-560 没传 `probe`）；推荐 B 块接上 `managedProbeSpawn`；Job 的行号钉到 v1.52.1 `process.c#L77-L96` | F11、F10 |
| 5.3 | 写明控制通道只用标准输入输出，附 node.cc、process-stdio.c 的源码链接 | F10 |
| 9.1 | 注释：普通注释里的版权头会被去掉（举例），`THIRD_PARTY_NOTICES.txt` 是唯一来源；产物开头用 `banner` 写自己的 SPDX；`@hono/zod-openapi` 不会进清单 | F3、F1 |
| 9.2 第 2 条 | 特征串：`Query closed before response received`、`CLAUDE_AGENT_SDK_VERSION`；必须取代码里的串，不取注释 | F12 |
| 11.2 第 7 步 | 删掉"fake-codex，`settings.codex.binary` 指过去"（做不到）；写清接法（`openai/gpt-5` + `baseUrl` 指 FakeResponses + `OPENAI_API_KEY`）；三选一 (a)(b)(c)，推荐 (b) 新写一个独立的假 app-server | F7 |
| 第 14 节第 15 题 | "已知的结论"补：不带 VFS 时 `import()` 加载不了文件系统上的模块，带 VFS 时 Worker 加载不了 VFS 里的文件；`--version`、`-e` 也跑内嵌主脚本 | F9 |
| 3.2 第 7 步、3.3 | mcs 一律带 `-sdk:4.8`（默认对照 mono 自己的程序集，`StandardInputEncoding` 这种 .NET Framework 4.8 没有的接口也编得过，到 Windows 上才报 `MissingMethodException`） | F6 |
| 3.3 | 用 Inno 7.1.1：只有 64 位的 wine 9.0 能编；6.7.4 的编译器是 32 位，要 `wine32:i386`。装 Inno 前用 `.issig` 验签 | F8 |
| 15.1 | F1～F13 标"已核实，见 m6-checks"（F8 的安装后注册表留到 W 系列） | 全部 |

## 没做完的

- F7 只跑到"派 Agent"，"检查点提交 → 交回"没跑（缺独立的假 app-server，见 F7）。
- F9：交叉生成的 Windows SEA 没在 Windows 上跑；`useVfs` 下的网页静态服务、`useSnapshot`/`useCodeCache` 没试；签名失效只按文档写（这台机器没有 `osslsigncode`）。
- F10 的 Windows 部分只读了源码，W3 的实机核对照旧。
- F5：release-keys 有没有只含在任 key 的 keyring（`gpg-only-active-keys/`）没看，用的是全量 `gpg/pubring.kbx`。
- F12：只确认了 `sdk.mjs`、`core.mjs`；SDK 的平台包（`claude-agent-sdk-<平台>-<架构>`，带 `claude` 程序）没取，没挑它的特征（按模块清单那条已经能挡住）。
- 没有在 packaged 目录里跑 Claude runtime 的探测（要装 SDK、要配条目）；runner 只单独用假 SDK 试过。
- F6：两份变异体（`CrashLimit`、`RestartDelayMs`）测试抓不抓得住，没留下结果。
- F8：编出来的安装程序在 wine 里装上以后注册表写到哪，没留下结果，留到 W 系列；7.1.1 的 `.issig` 没验签。
- 第一部分留下的临时文件（`/tmp/od-sea-other-*.mjs` 300 个、工具链目录的 `src/claude-sdk-f12`）集成者已删。
