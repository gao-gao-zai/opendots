# Spike：Codex App Server 的插话、生成类型、压缩与用量

> 2026-11-15 补注：本文"对设计的影响"一节的建议，已经据此修订进 design.md（D-117 到 D-123；之后的设计审查又有 D-136、D-138、D-141 到 D-143 相关的修订）。文中引用的 design.md 行号以写作时为准，现在已经变了。

2026-11-15。一次性技术验证，对应 design.md 的 4.2、4.6、5.1、5.2、15 节和 16 节"Codex 插话的实际时机"。代码与原始日志在 `spikes/codex-app-server/`。

**适用条件：** Codex CLI 0.169.0（`codex app-server`，stdio），ChatGPT 账号登录，模型 `gpt-6-luna`，思考强度 `low`，`approvalPolicy: "never"`，`sandbox: "workspace-write"`，工作目录为 `/tmp` 下新建的临时目录，`CODEX_HOME` 为默认的 `/root/.codex`。下面的结论只在这些条件下成立；换版本、换模型都要重测。

---

## 1. 验证目标

1. **插话时机：** 一轮正在执行长时间工具调用（`sleep 20 && echo done`）时，用 `turn/steer` 送入消息，它是等工具结束才进上下文，还是立刻打断工具；对比 `turn/interrupt`。顺带确认：没有进行中的轮次时插话会怎样；连续插两条会不会合并。
2. **生成的 TS 类型能否直接用：** `codex app-server generate-ts`（含 `--experimental`）生成的类型，能否在 strict 下直接写客户端。
3. **压缩和用量上报：** `thread/compact/start` 能否主动触发、能否附加自定义要求、完成时收到什么事件；`thread/tokenUsage/updated` 何时上报、字段是什么、压缩后是不是估计值、`thread/resume` 后还报不报。

## 2. 环境

| 项 | 值 |
| --- | --- |
| 系统 | Linux 6.14，root |
| Node | v26.13.1（直接运行 .ts，类型擦除） |
| TypeScript | 7.0.2（npm 装在 spike 目录） |
| Codex | codex-cli 0.169.0，`userAgent` 为 `opendots-spike/0.169.0` |
| 模型 | `model/list` 返回 10 个模型，其中 `gpt-6-luna` 的描述是"Fast and affordable model for easier tasks"，选它；它支持的最低思考强度是 `low` |
| 上下文窗口 | 用量通知里的 `modelContextWindow` 为 258400 |

客户端只用 stable 协议（`initialize` 时 `experimentalApi: false`），所有请求都没有触发审批请求。

---

## 3. 结论与证据

### 3.1 插话时机：不通过（和 design.md 的假定不一致）

**结论：**

- `turn/steer` 送入的消息**立刻**进入上下文（确认后约 20 ms 出现 `userMessage` 项），不等正在执行的命令结束。
- 但它**不会杀掉**正在执行的命令。在 0.169.0 + `gpt-6-luna` 下，shell 命令是通过 code mode 的 `exec` 工具（一段 JS，内部调用 `tools.exec_command`）运行的。插话到达时，这个 `exec` 调用提前返回 `"Script running with cell ID 1"`，命令转到后台继续跑；模型带着插话立即再采样一次，之后调用 `wait` 等命令跑完。命令完整跑满 20 秒，退出码 0。
- 插话到达时如果正好有一次采样在进行，这次采样会被放弃（输出不写进历史，但 token 照样计费），然后带上新插话重新采样。
- 连续插两条**不会合并**：产生两个独立的 `userMessage` 项，每条各触发一次采样（其中一次被下一条放弃）。
- 没有进行中的轮次时插话：返回 JSON-RPC 错误 `{"code":-32600,"message":"no active turn to steer"}`，不论 `expectedTurnId` 是上一轮的 id 还是随便写的 id。
- 压缩轮次中插话：返回 `{"code":-32600,"message":"cannot steer a compact turn","data":{"codexErrorInfo":{"activeTurnNotSteerable":{"turnKind":"compact"}}}}`。
- 关掉 `code_mode_interrupt` 特性（`--disable code_mode_interrupt`）后，行为完全一样。关掉 `code_mode_host` 后，模型手里只剩 `exec`/`wait` 两个工具，`exec` 返回 `"code-mode host is disabled"`，命令根本跑不起来。所以在这个版本下，"不走 code mode 的插话行为"测不了。
- 两次运行中，模型都没有执行插话里的要求（在回复末尾加 BANANA、CHERRY），最终都只回复了 `done`。这是模型（luna / low）没有遵循指令，不是协议问题；但它说明"插话已送进上下文"不等于"模型会照做"。

**证据：** `logs/steer.jsonl`（毫秒为相对于 app-server 启动的时间）：

```
   6271  in   item/started   commandExecution  status=inProgress cmd=/bin/bash -lc 'sleep 20 && echo done'
   9276  out  turn/steer     "Also end your reply with the word BANANA."
   9279  in   <result>       {"turnId":"01a1db29-65a3-..."}
   9295  in   thread/tokenUsage/updated   last.input=14112 output=38      ← 产生工具调用的那次采样
   9301  in   item/started   userMessage "Also end your reply with the word BANANA."
  10280  out  turn/steer     "Also end your reply with the word CHERRY."
  10684  in   thread/tokenUsage/updated   last.input=14192 output=21      ← 带 BANANA 的采样，被 CHERRY 放弃
  10692  in   item/started   userMessage "Also end your reply with the word CHERRY."
  26241  in   item/completed commandExecution status=completed exit=0 out="done\n"   ← 命令跑满 20 秒
  26259  in   thread/tokenUsage/updated   last.input=14282 output=30      ← 带 CHERRY 的采样（输出是 wait 调用）
  27101  in   item/completed agentMessage "done"
  27173  in   turn/completed status=completed
  27175  in   <error>  {"code":-32600,"message":"no active turn to steer"}
```

同一线程 rollout（`~/.codex/sessions/2026/11/15/rollout-...-00dc6acf-ac02-7000-8000-000000000002.jsonl`）里的顺序：

```
17:44:51.029 custom_tool_call exec  "const r = await tools.exec_command({cmd:\"sleep 20 && echo done\",yield_time_ms:30000}); ..."
17:44:54.543 custom_tool_call_output "Script running with cell ID 1\nWall time 3.4 seconds\nOutput:\n"   ← 插话到达时提前返回
17:44:54.559 message(user) "Also end your reply with the word BANANA."
17:44:55.949 message(user) "Also end your reply with the word CHERRY."
17:44:58.677 function_call wait {"cell_id":"1","yield_time_ms":20000}
17:45:11.508 function_call_output "Script completed\nWall time 12.8 seconds\nOutput:\n" "done\n"
```

关掉 `code_mode_interrupt` 的重跑（`logs/steer-no-cmi.jsonl`）：插话 7834 ms，`userMessage` 7884 ms；被放弃的那次采样输出 1 个 token；命令 24764 ms 才完成，退出码 0。

**对比 `turn/interrupt`（`logs/interrupt.jsonl`）：** 轮次立刻结束，但命令**也不会被杀**：

```
   4868  in   item/started   commandExecution status=inProgress
   7989  out  turn/interrupt
   8094  in   <result> {}
   8095  in   turn/completed status=interrupted
  10193  mark 2s after completed  alive=1      ← 每 2 秒 pgrep 一次 sleep 进程
  ...
  22798  mark 14s after completed alive=1
  24797  in   item/completed commandExecution status=completed exit=0 out="done\n"   ← 在 turn/completed 之后 16.7 秒
  24888  mark 16s after completed alive=0
```

也就是说：`turn/interrupt` 之后，这个命令的 `item/completed` 晚于本轮的 `turn/completed` 到达。

### 3.2 生成的 TS 类型：部分通过

**结论：** 能直接 import 使用，在 `strict`、`noUncheckedIndexedAccess`、`exactOptionalPropertyTypes`、`verbatimModuleSyntax`、`erasableSyntaxOnly`、`skipLibCheck: false` 下全部通过 `tsc --noEmit`。不用手改生成文件，但有下面这些需要处理的地方：

1. **模块解析：** 生成文件里的相对 import 不带扩展名（`from "./FileChange"`）。在 `module/moduleResolution: nodenext` 下报 1765 个 TS2835 错误；改成 `module: preserve` + `moduleResolution: bundler` 后为 0 个。生成文件里全是 `import type`/`export type`，运行时会被擦除，所以 Node 直接运行 .ts 不受影响。
2. **没有"方法 → 响应类型"的映射：** `ClientRequest` 是 `{ method, id, params }` 的联合类型，参数类型可以用 `Extract<ClientRequest, { method: M }>["params"]` 推出来；响应类型只有零散的 `XxxResponse`，映射表要自己写（见 `src/client.ts` 的 `ResponseMap`）。服务端请求（审批之类）的回复类型同样要自己对应。
3. **通知可以直接用：** `Extract<ServerNotification, { method: M }>` 收窄后，`n.params.item.type === "commandExecution"` 这类判断有完整的类型提示。
4. **类型偏宽：** `CodexErrorInfo` 的联合里含有 `string | { [key: string]: unknown }`，任何字符串都合法，字面量成员起不到穷尽检查的作用；`ReasoningEffort` 就是 `string`，合法值只能运行时从 `model/list` 取。
5. **命名空间分两层：** `ReasoningEffort` 在根目录，不在 `v2/` 里；v2 类型要从 `v2/index.ts` 导入，部分基础类型要从根 `index.ts` 导入。
6. **字段风格混用：** `UserInput` 的文本变体必须带 snake_case 的 `text_elements: []`，其他字段是 camelCase。
7. **信封：** 生成类型和实际报文都没有 `"jsonrpc": "2.0"` 字段，日志里 0 处出现。
8. **`--experimental`：** stable 输出 784 个文件、112 个客户端方法；experimental 输出 951 个文件、187 个客户端方法，同样能在 strict 下通过。本 spike 关心的类型里，`ThreadCompactStartParams`、`TurnInterruptParams`、`ThreadTokenUsage`、`TokenUsageBreakdown` 两者相同；`TurnSteerParams` 在 experimental 下多了 `additionalContext` 和 `responsesapiClientMetadata`（及 `...Patch`）。experimental 另外有 `thread/queue/*`（add/list/update/delete/reorder/start）和 `thread/queue/changed` 通知，本次没有测。

`src/type-probes.ts` 用编译期断言记录了第 4、6 条和"压缩请求没有自定义要求字段"。

### 3.3 压缩：部分通过；用量上报：通过

**`thread/compact/start` 的结论：**

- 能主动触发。请求立即返回 `{}`，随后服务端开一个压缩轮次。
- 完成时收到的事件顺序是：`turn/started` → `item/started`（`type: "contextCompaction"`）→ `thread/tokenUsage/updated` → `item/completed`（`contextCompaction`）→ `turn/completed`。stable 协议里**没有**单独的"压缩完成"通知；`thread/compacted`（`ContextCompactedNotification`）已标为弃用，本次也没有收到。
- **不能附加自定义要求：** 参数只有 `threadId`。参数里多加一个字段（`instructions`）不会报错，会被静默接受，所以"没报错"不能当作"生效了"。另外试了在 `thread/resume` 的 `config` 里覆盖 `compact_prompt`（要求摘要以 `ZEBRA-42` 开头），没有观察到效果。这次走的是远端压缩，rollout 里的 `compacted.message` 是空字符串，摘要在 `encrypted_content` 里，看不到原文。所以"没生效"的唯一证据是事后问模型上下文里有没有 `ZEBRA-42` 或 `OKAPI-7`，它回答 `NONE`。这是弱证据。
- 压缩轮次中插话会被拒绝（见 3.1）。

**`thread/tokenUsage/updated` 的结论：**

- 字段：`{ threadId, turnId, tokenUsage: { total, last, modelContextWindow } }`，其中 `total`、`last` 都是 `{ totalTokens, inputTokens, cachedInputTokens, cacheWriteInputTokens, outputTokens, reasoningOutputTokens }`。`total` 是线程累计的计费量；`last` 是最近一次采样的用量，最接近当前上下文占用。没有"是否为估计值"的标志字段。
- 上报时机：每次采样结束后报一次，包括被放弃的采样。紧接着通常还有一条 `account/rateLimits/updated`。
- **压缩后报的是估计值：** `last` 只有 `totalTokens: 18577`，其余五项全是 0；`total` 保持不变。压缩后第一次真实采样的输入是 15670，所以这个估计偏高。只能靠"`inputTokens` 和 `outputTokens` 都是 0、`totalTokens` 大于 0"这个形态来识别估计值。
- 压缩这次请求本身的用量（rollout 里记的是输入 14362、输出 103）**没有计入** `total`：压缩前后 `total` 都是 57017；下一轮之后变成 72692，正好等于 57017 加上下一轮的 15675。
- 这次对话很短，主要是约 14k 的系统提示，所以压缩基本没有减少上下文。
- **`thread/resume` 后会报：** 两次恢复都在 resume 响应之后约 1 ms 内主动推送一条，内容是 rollout 里存的上一次读数，`turnId` 是旧轮次的 id。0.169.0 没有"恢复后不报用量"的问题。"压缩后紧接着恢复、中间没有新轮次"时推送的是估计值还是别的，本次没测。

**证据：** `logs/compact-compact.jsonl`：

```
    794  in   thread/tokenUsage/updated  total=57017  last={total 14342, in 14337, out 5}   ← resume 后主动推送
   3795  out  thread/compact/start  {"threadId":"...","instructions":"... OKAPI-7."}
   3798  in   <result> {}
   3896  in   turn/started  turn=01a1db32-2203-...
   3903  in   <error> "cannot steer a compact turn" activeTurnNotSteerable{turnKind:"compact"}
   5004  in   item/started    contextCompaction
   9416  in   thread/tokenUsage/updated  total=57017  last={"totalTokens":18577,"inputTokens":0,"cachedInputTokens":0,"cacheWriteInputTokens":0,"outputTokens":0,"reasoningOutputTokens":0}
   9486  in   item/completed  contextCompaction
   9506  in   turn/completed  status=completed
  13606  in   thread/tokenUsage/updated  total=72692  last={total 15675, in 15670, out 5}   ← 压缩后第一轮真实读数
```

`logs/compact-resume.jsonl`（新开 app-server 进程，普通 `thread/resume`）：

```
    800  in   <result>  thread/resume
    801  in   thread/tokenUsage/updated  turn=01a1db32-440e-...(旧轮次)  total=72692  last={total 15675, ...}
   7805  in   item/completed agentMessage "NONE"
```

---

## 4. 对设计的影响

以下是建议，design.md 本身没有改。

1. **4.2 节第 6 段（D-24）"跑在外部智能体上的 Dot 也按'等当前工具结束再插入'来处理……Codex 用它的插话接口。"** 对 Codex 0.169.0 不成立。建议改为："Codex 用 `turn/steer`。实测（0.169.0）插话会立刻进入上下文并触发一次新的采样，但不会杀掉正在执行的命令，命令转到后台继续跑，模型可以选择继续等。效果上等于'不打断工具，但模型马上能看到插话'。"同时在 4.2 第 4 段里，把"pi 是这样处理插话的"这类表述限定在直接调 API 的 Dot。
2. **4.2 节第 5 段（D-97）"跑在外部智能体上的 Dot，由 OpenDots 把它们拼成一条消息再发送。"** 保留，并补上理由：Codex 对连续插话不会合并，每条都单独触发一次采样，正在进行的采样会被放弃、但照样计费。所以适配器必须先攒、再一次发送。
3. **5.1 节第 2 段"对方不支持插话，就排队到这一轮结束再发"。** 建议补一句 Codex 的兜底："`turn/steer` 返回 `no active turn to steer`（轮次刚结束的竞态）时改用 `turn/start`；返回 `activeTurnNotSteerable`（压缩或审查轮次）时，排队到 `turn/completed` 之后再发。"
4. **6.2 节 `agent_send` 一行"插话（等当前工具结束）"。** 对 Codex 不准确。建议改成"插话（尽快送进上下文，不打断正在执行的工具）"，各家实际时机写在适配器的能力说明里。
5. **4.6 节"跑在外部智能体上的 Dot"第 3 条"收到压缩完成的事件"。** 建议写明 Codex 的判定方式："以 `item/completed`（`type: contextCompaction`）或随后这一轮的 `turn/completed` 为准；`thread/compacted` 已弃用，不能依赖。"
6. **4.6 节规则 3"比如 Codex 压缩后只报估计值，或者某些版本恢复会话后完全不报用量"。** 前半句已证实，建议补上识别方法："`last` 里只有 `totalTokens`、其余字段为 0，就是估计值。"后半句在 0.169.0 下不成立：resume 后会立刻推送上次的读数。建议改成"某些版本恢复会话后不报用量（0.169.0 会报，推送的是恢复前最后一次读数）"。再补一句："上下文占用用 `last`，不用 `total`；`total` 是累计计费量，而且不含压缩请求本身的用量。"
7. **4.6 节规则 4"Codex 的压缩请求不能附加自定义要求，所以对 Codex 必须在触发压缩前先存好记忆。"** 证实，保留。建议补一句："多余字段会被静默接受；通过 `config.compact_prompt` 覆盖在远端压缩下也没有观察到效果（弱证据）。"
8. **16 节"Codex 插话的实际时机"** 可以关闭，结论见本文 3.1。原文后半句"如果会打断，就在适配器里排队，等工具结束后再发"不需要：插话本身不会打断工具。
9. **15 节"Codex App Server 各版本行为不一"** 建议补充两条风险：
   - 这个版本下 shell 命令依赖 code mode（关掉 `code_mode_host` 后命令跑不起来），插话的行为也依赖它。
   - `turn/interrupt` 只结束轮次，不杀已经在跑的命令：命令会继续跑完，它的 `item/completed` 会在 `turn/completed(interrupted)` 之后才到。这影响 `agent_stop`、预算超限后的停止，以及 8.2 节重启后的状态判定。真要停掉命令，需要另找手段（本次没有验证）。
10. **5.2 节 Codex 一行"用官方的 `codex app-server generate-ts` 生成 TS 类型"。** 可行。建议补一句："生成代码的 import 不带扩展名，需要 `moduleResolution: bundler`（或单独一个 tsconfig）；方法到响应类型的映射需要手写。"

---

## 5. 怎么复现

```bash
cd spikes/codex-app-server
npm i                            # 要经代理时加 --proxy、--https-proxy 指向本机代理
npm run gen                      # 重新生成 gen/stable 和 gen/experimental
npm run typecheck                # strict，应通过
npm run typecheck:experimental   # experimental 类型，应通过
npm run typecheck:nodenext       # 预期失败：约 1765 个 TS2835
npm run models                   # model/list，不花额度
npm run steer                    # 1 轮：sleep 20 期间插话两次，再在空闲时插话
npm run steer:no-cmi             # 同上，关掉 code_mode_interrupt
npm run interrupt                # 1 轮：sleep 20 期间 turn/interrupt，之后每 2 秒查一次进程
npm run compact                  # 恢复 steer 的线程，主动压缩，再跑 1 个短轮次
npm run resume                   # 新进程恢复同一线程，再跑 1 个探测轮次
npm run timeline -- logs/steer.jsonl   # 把原始日志压缩成时间线
```

- `compact`、`resume` 用的是 `logs/steer.thread` 里记的线程，所以要先跑 `steer`。
- 临时工作目录在实验结束后已经删掉；重跑 `steer` 会建新目录。
- 线程 rollout 写在默认的 `~/.codex/sessions/` 下。

**真实模型验证：** 验证了 steer、中断、压缩和短轮次。大部分请求命中缓存。
