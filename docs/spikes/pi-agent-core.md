# Spike：pi-agent-core 作为 Dot 的 Agent 循环

> 2026-11-15 补注：本文"对设计的影响"一节的建议，已经据此修订进 design.md（D-117 到 D-123；之后的设计审查又有 D-136、D-138、D-141 到 D-143 相关的修订）。文中引用的 design.md 行号以写作时为准，现在已经变了。

本文记录一次性技术验证的结果：把 pi 官方的 `@earendil-works/pi-agent-core` 和 `@earendil-works/pi-ai` 当库嵌进 Node 程序，作为"直接调模型 API 的 Dot"的 Agent 循环，看插话、"派完就走"、合并送入、前缀不改写这几件事在 pi 里实际怎么表现。

只记录实际跑出来的结果。没有跑的写明原因。

## 1. 适用条件

| 项 | 值 |
| --- | --- |
| 日期 | 2026-11-15 |
| 包版本 | `@earendil-works/pi-agent-core` 1.5.2、`@earendil-works/pi-ai` 1.5.2、`@earendil-works/pi-coding-agent` 1.5.2（均 MIT；仓库 github.com/earendil-works/pi，源码分别在 `packages/agent`、`packages/ai`、`packages/coding-agent`） |
| 运行环境 | Linux，Node v26.13.1（直接运行 `.ts`，用 Node 自带的类型剥离） |
| 模型 | **没有真实模型。** 第 1～4a、5 项用 pi-ai 自带的假模型 `fauxProvider()`（`pi-ai/dist/providers/faux.js`），每次响应由脚本给出，延迟由脚本控制。第 4b 项用 pi-ai 真实的 Anthropic provider 代码，但 `baseUrl` 指向本机一个假 Anthropic 服务器（按脚本回 SSE，并记录请求体），不连外网。 |
| 代码 | `spikes/pi-agent-core/`，每项一个脚本，运行输出存在 `spikes/pi-agent-core/output/` |

下文引用的 pi 源码路径都是 npm 包里编译后的文件，相对于 `spikes/pi-agent-core/node_modules/@earendil-works/`；对应的 TS 源文件在仓库同名路径的 `src/` 下（如 `pi-agent-core/dist/agent-loop.js` 对应 `packages/agent/src/agent-loop.ts`）。

## 2. 验证目标与结论一览

| # | 目标 | 结论 |
| --- | --- | --- |
| 1 | 插话要等当前这一批工具调用全部结束才进入上下文，不打断正在执行的工具；位置在工具结果之后、下一次模型请求之前 | **通过** |
| 2 | "派完就走"的 `agent_spawn` + 汇报送入：Dot 运行中走 steer；Dot 空闲时怎么开始新一轮 | **通过，但有两个坑**：空闲时 `steer()` 不会唤醒 Dot；`agent_end` 收尾期间到达的消息会滞留在队列里。需要 OpenDots 自己包一层投递逻辑（已验证一种写法可行） |
| 3 | `steeringMode: "all"` 让多条消息在下一个空档一次性进入；对比默认模式；followUp 队列 | **通过**。注意 "all" 是把 N 条消息作为 N 条连续的 user 消息送入，不是拼成一条 |
| 4 | 连续几次模型请求，之前的消息原样保留、只在末尾追加 | **部分通过**。agent-core 层完全满足；provider 层，对不支持"中途 system 消息"的模型，中途追加 system 消息或改工具集会改写请求开头的 `system`/`tools`，前缀缓存失效 |
| 5a | 压缩函数能否不依赖 TUI/会话管理单独使用 | **部分可以**：`compact`、`generateSummary`、`findCutPoint`、`shouldCompact`、`estimateTokens` 从包根导出且能用假模型跑通；但 `prepareCompaction` 不导出，深路径 import 被 `exports` 挡住，且包根 import 会把整个 CLI/TUI 一起加载（约 3.2 秒） |
| 5b | Windows 平台限制 | 只看了代码和文档，没有在 Windows 上运行。pi-agent-core、pi-ai 没有发现平台相关代码或原生依赖 |

## 3. 各项结论与证据

时间线格式：`相对时间  事件  内容摘要`。`LLM_REQUEST #n` 是假模型收到第 n 次请求的时刻，下面缩进的 `[i]` 是这次请求 messages 数组的末尾几条。`>>>` 开头的是脚本的外部动作。

### 3.1 插话时机（`01-steer-timing.ts`）：通过

场景 A：模型一次返回 3 个工具调用（`fast_a` 200ms、`slow_tool` 3000ms、`fast_b` 300ms，默认 parallel 执行），在 `slow_tool` 执行到一半时调用 `agent.steer()`。

```
   116ms  message_end            assistant: call:fast_a({}) | call:slow_tool({}) | call:fast_b({})
   123ms    tool.execute begin   slow_tool (3000ms)
   325ms  tool_exec_end          fast_a isError=false
   424ms  tool_exec_end          fast_b isError=false
  1209ms  >>> steer()            pendingToolCalls=1
  3126ms    tool.execute done    slow_tool aborted=false
  3126ms  tool_exec_end          slow_tool isError=false
  3127ms  message_end            toolResult(fast_a) / toolResult(slow_tool) / toolResult(fast_b)
  3127ms  turn_end               toolResults=3
  3127ms  turn_start
  3127ms  message_end            user: 【插话】用户：顺便把结果写进状态板
  3128ms  LLM_REQUEST            #2 (7 msgs)
                                    [2] assistant: call:fast_a | call:slow_tool | call:fast_b
                                    [3] toolResult(fast_a)  [4] toolResult(slow_tool)  [5] toolResult(fast_b)
                                    [6] user: 【插话】用户：顺便把结果写进状态板
```

- steer 时 `slow_tool` 正在执行（`pendingToolCalls=1`）；它照常跑完，`signal.aborted=false`，结果正常。
- 插话在三个工具全部结束、`turn_end` 之后才进入上下文，是第 2 次请求的最后一条，排在三个 toolResult 之后。
- 场景 B：模型正在输出纯文字（无工具调用）时 steer，插话在这次回答结束后进入，循环自动多跑一轮（共 2 次请求）。
- 场景 C：`toolExecution: "sequential"`，在第一个工具执行时 steer，插话也不会插到两个工具之间，第二个工具照常执行。

机制（`pi-agent-core/dist/agent-loop.js` 的 `runLoop`）：steering 队列只在两个地方被取出——run 开始时一次，以及每个 turn 的 `turn_end` 之后（此时这一批工具结果已经写进 context）。工具执行期间不读队列，也不会因 steer 触发 abort。

### 3.2 "派完就走" + 汇报送入（`02-spawn-and-report.ts`）：通过，有两个坑

`agent_spawn` 工具立刻返回编号 `A-1`，并用 `setTimeout` 在 N 毫秒后把汇报作为 user 消息送进来。

**A. 汇报到达时 Dot 正在运行 → steer 排队，正常：**

```
    19ms    agent_spawn          派出 A-1（修 bug），1000ms 后汇报
    19ms  tool_exec_end          agent_spawn isError=false
    20ms  LLM_REQUEST            #2 (4 msgs)          ← 模型这次要 3 秒
  1020ms  >>> report arrives     A-1 isStreaming=true -> steer
  3024ms  message_end            assistant: 已派出 A-1，等汇报。
  3024ms  turn_end
  3024ms  message_end            user: 【汇报 A-1】任务"修 bug"完成：改了 3 个文件
  3024ms  LLM_REQUEST            #3 (6 msgs)          ← 汇报是最后一条
```

**B. 汇报到达时 Dot 已空闲：**

| 做法 | 实测结果 |
| --- | --- |
| B1 空闲时 `agent.steer(msg)` | **不会触发新一轮**。1.5 秒内没有新请求；消息没丢，留在 steering 队列（`hasQueuedMessages()===true`），但没人处理。随后调用 `agent.continue()`：因为 transcript 末尾是 assistant，`continue()` 取出队列里的 steering 作为输入开新一轮，汇报进入第 2 次请求。 |
| B2 空闲时 `agent.prompt(msg)` | 直接开新一轮，正常。运行中调用 `prompt()` 会抛错：`Agent is already processing a prompt. Use steer() or followUp() to queue messages, or wait for completion.` |
| B3 队列里已有 steer 的消息，再调用 `prompt(新消息)` | 两条进入同一次请求，顺序是 prompt 的消息在前、先排队的 steering 在后（`["用户的新消息","【早到的汇报 A-3】"]`），即**不按到达顺序**。 |

**C. 竞态（坑）：** 汇报恰好在 `agent_end` 监听器执行期间到达。

```
  5038ms  agent_end              newMessages=2
  5038ms    agent_end listener   开始做 500ms 的落盘工作
  5237ms  >>> report arrives     isStreaming=true -> 按 '运行中就 steer' 规则 steer
  5539ms    agent_end listener   结束
          （之后 1 秒内没有新请求；汇报滞留在 steering 队列）
```

原因（`pi-agent-core/dist/agent.js`）：`state.isStreaming` 要等 `agent_end` 的所有监听器跑完、`finishRun()` 之后才变成 false；而循环在 `agent_end` 之前就最后一次读过队列了。所以用 "`isStreaming` 为 true 就 steer，否则 prompt" 这条规则，会有一个窗口期内的消息滞留，Dot 不醒。这时调用 `prompt()` 也会抛 "already processing"。

**D. 已验证可行的投递写法：** 消息一律 `steer()` 入队，然后"抽水"：没有正在进行的抽水就 `await agent.waitForIdle()`，再 `while (agent.hasQueuedMessages()) await agent.continue()`。三种到达时机（运行中、`agent_end` 收尾期间、完全空闲）的汇报 D-1/D-2/D-3 都进入了模型请求（第 2/3/4 次），最终队列为空：

```
  7351ms  agent_end              newMessages=4
  7448ms  >>> deliver            【汇报 D-2】收尾期间到达 isStreaming=true
  7651ms  agent_start                                  ← 等监听器结束后 continue()
  7652ms  message_end            user: 【汇报 D-2】收尾期间到达
  9450ms  >>> deliver            【汇报 D-3】空闲时到达 isStreaming=false
  9450ms  agent_start
```

`continue()` 的规则（`agent.js`）：末尾是 assistant 时，先取一批 steering，没有再取一批 followUp，都没有就抛错 `Cannot continue from message role: assistant`；末尾是 user/toolResult 时直接从现有上下文续跑。批大小受各自的 mode 控制。

### 3.3 `steeringMode: "all"` 与 followUp（`03-steering-mode.ts`）：通过

`slow_tool`（2 秒）执行期间每隔 300ms steer 一条，共 S1、S2、S3。

- `"all"`：共 2 次请求。工具结束后三条一起进入，第 2 次请求末尾是 `user S1, user S2, user S3`（按到达顺序）。
- 默认 `"one-at-a-time"`：共 4 次请求。S1、S2、S3 分别出现在第 2、3、4 次请求，每条单独多跑一轮。

```
"all":
  2083ms  turn_end               toolResults=1
  2083ms  message_end            user: 【S1】消息 1
  2083ms  message_end            user: 【S2】消息 2
  2084ms  message_end            user: 【S3】消息 3
  2084ms  LLM_REQUEST            #2 (7 msgs)
"one-at-a-time":
  4090ms  LLM_REQUEST #2 ... [4] user: 【S1】
  4092ms  LLM_REQUEST #3 ... [5] assistant: 回答 2  [6] user: 【S2】
  4093ms  LLM_REQUEST #4 ... [7] assistant: 回答 3  [8] user: 【S3】
```

followUp：运行期间 followUp 三条 F1～F3，另 steer 一条 S1（`steeringMode: "all"`）。

- steering 优先：第 2 次请求只带 S1，没有 F。
- followUp 只在"Agent 本来要停下"时才取（没有工具调用、steering 队列也空）。`followUpMode: "one-at-a-time"` 时 F1、F2、F3 分别进入第 3、4、5 次请求；`"all"` 时三条在第 3 次请求一起进入。
- 两个队列互相独立，各有各的 mode（`agent.js` 的 `PendingMessageQueue`），可以运行时改 `agent.steeringMode` / `agent.followUpMode`。

注意：`"all"` 送入的是 N 条连续的 user 消息，不是拼成一条。这些连续 user 消息到 Anthropic 等 provider 线上请求里是什么样子，本次**没有验证**。

### 3.4 前缀不被改写（`04a-prefix-agent-core.ts`、`04b-prefix-anthropic-wire.ts`）：部分通过

**agent-core 层（04a，假模型）：通过。** 一个会话里依次做：工具调用、steer、followUp、新一轮 prompt、中途追加一条 system"变更通知"、中途给 `state.tools` 加一个工具、一轮模型报错、重试。共 9 次请求，逐对深比较：

```
  #1 -> #2: 前 2 条原样保留；新增 3 条：assistant: call:read_board || toolResult(read_board) || user: 【插话】
  #2 -> #3: 前 5 条原样保留；新增 2 条：assistant || user: 【followUp】巡检结果
  #4 -> #5: 前 9 条原样保留；新增 3 条：assistant || system: 【变更通知】用户档案已更新 || user: 继续
  #5 -> #6: 前 12 条原样保留；新增 3 条：assistant || system:  +tools[memory_read] || user: 第四轮
  #8 -> #9: 前 19 条原样保留；新增 2 条：assistant(stopReason=error) || user: 第六轮：重试
```

- 每次请求都以上一次请求的全部消息原样开头，只在末尾追加。
- 改 `state.tools` 后，循环在下一次请求前自动在末尾追加一条带 `toolsAdded` 的 system 消息（`agent-loop.js` 的 `declareToolChanges`），不改开头。
- 报错的 assistant 消息留在 transcript 里。
- 请求前的钩子：`transformContext`（可选，默认没有）→ `convertToLlm`（默认只过滤掉 system/user/assistant/toolResult 以外的自定义消息，`agent.js` 的 `defaultConvertToLlm`）→ `normalizeContext`（`pi-ai/dist/utils/transcript.js`，只在 context 带 `systemPrompt`/`tools` 字段时补一条开头 system，Agent 不这样传）。另有 `prepareRequest`（每次请求前可以整体替换 context）和 `prepareNextTurn`。这几个钩子默认都不改历史；OpenDots 只要不用它们改写历史，agent-core 层就是只追加的。

**provider 线上请求层（04b，真实 Anthropic provider + 本机假服务器）：部分通过。** 同一场景（第 1 轮普通对话 → 追加 system 变更通知 → 加一个工具），比较服务器收到的请求体：

| 模型 | `compat.supportsMidConvoSystemMessages` | `system` 字段 | `tools` 字段 | `messages` 数组 |
| --- | --- | --- | --- | --- |
| `claude-sonnet-4-6` | 未设置（默认 false） | **#1→#2 变了**：变更通知被拼进顶部 system（`"你是 Dot。 【变更通知】用户档案已更新。"`） | **#2→#3 变了**：`[read_board]` → `[read_board,memory_read]` | 只在末尾追加 |
| `claude-opus-4-8` | true | 不变 | 不变（`[read_board,__pi_deferred_placeholder__]`），新工具以 `tool_addition` 块放在中途 system 消息里 | 只在末尾追加，变更通知作为中途 `role: "system"` 消息 |

原因：provider 对不支持中途 system 消息的模型调用 `collapseSystemMessages`，把所有 system 消息重放合并成开头一条，再删掉中途的（`pi-ai/dist/utils/transcript.js` 的 `resolveTranscript`/`collapseSystemMessages`，`pi-ai/dist/api/anthropic-messages.js` 第 556 行）；工具列表取 `getCurrentTools(全部 messages)` 的结果。OpenAI Responses、Codex、Azure、Mistral、OpenAI Completions 走同一个 `resolveTranscript`；Google、Vertex、Bedrock 无条件 `collapseSystemMessages`（只看了代码，没跑）。哪些模型 `supportsMidConvoSystemMessages: true` 由 `pi-ai/dist/providers/data/*.json` 的模型目录决定，例如 Anthropic 目录里 `claude-opus-4-8`、`claude-opus-5`、`claude-sonnet-5-5` 等为 true，`claude-sonnet-4-6`、`claude-opus-4-7`、`claude-sonnet-5` 等没有设置；OpenAI 目录里 `gpt-5.4`、`gpt-5.5` 等为 true，`gpt-5`、`gpt-5.2` 等没有设置。

其他观察（04b 实测）：

- `cache_control` 断点每次放在最后一条 user/system 消息上，并放在 system 和最后一个工具上；上一次带断点的消息在下一次请求里去掉了断点。另外，内容是字符串的 user 消息，在带断点时发成 `[{"type":"text",...}]`，不带断点时发成字符串（`"继续"`）。文字内容相同；这两种写法对 Anthropic 缓存命中是否等价，本次没法验证（没有真实 API）。
- 支持中途 system 的模型上，transcript 里"system 在前、user 在后"的变更通知，线上会被挪到那条 user 消息之后、下一条 assistant 之前（`anthropic-messages.js` `convertMessages` 的注释也写明了这一点）。
- provider 层发送前会跳过 `stopReason` 为 error/aborted 的 assistant 消息（`pi-ai/dist/api/transform-messages.js`）。因为每次都跳过，不会造成前后请求不一致；但 transcript 和线上内容并不完全相同。

### 3.5 顺带调查

**压缩函数单独使用（`05-compaction-import.ts`）：部分可以。**

- 从包根 `@earendil-works/pi-coding-agent` 能拿到 `compact`、`generateSummary`、`generateSummaryWithUsage`、`findCutPoint`、`findTurnStartIndex`、`shouldCompact`、`estimateTokens`、`calculateContextTokens`、`serializeConversation`、`DEFAULT_COMPACTION_SETTINGS`（`{"enabled":true,"reserveTokens":16384,"keepRecentTokens":20000}`）。
- `prepareCompaction` **不从包根导出**；`package.json` 的 `exports` 只有 `.` 和 `./rpc-entry`，深路径 `.../dist/core/compaction/index.js` 报 `ERR_PACKAGE_PATH_NOT_EXPORTED`。
- `findCutPoint` 用的是会话树条目 `SessionEntry[]`（`{type:"message", id, parentId, timestamp, message}`）。手工拼这样的数组就能用，不需要 SessionManager 实例和会话文件。用 `findCutPoint` 的结果手工组装 `CompactionPreparation`，再把假模型的 `streamFn` 传给 `compact()`，跑通了：80 条消息里切出前 52 条摘要、保留 28 条，返回了摘要文字。没有在 `~/.pi` 下产生文件。
- 代价：包根 `index.js` 同时导出 `main`、`InteractiveMode` 和 TUI 组件，import 一次要约 3.2 秒（两次实测 3221ms、3202ms）；只 import pi-agent-core + pi-ai 约 0.2 秒。
- pi 的摘要请求是把对话**序列化成文字**，放进一条新的 user 消息里（`<conversation>…</conversation>` 加摘要指令），系统提示词换成 "You are a context summarization assistant…"（`pi-coding-agent/dist/core/compaction/compaction.js` 的 `generateSummaryWithUsage`）。pi 的文档 `pi-coding-agent/docs/compaction.md` 还写明摘要请求会关闭缓存写入。所以 pi 的压缩请求用不上 Dot 对话已有的前缀缓存。

**Windows（只看代码和文档，没有运行）：**

- pi-agent-core、pi-ai：`package.json` 没有 `os`/`cpu` 限制，`engines.node >=22.19.0`；依赖里没有原生模块；`dist` 里唯一和平台有关的是 User-Agent 里拼了 `process.platform`（`pi-ai/dist/utils/identity.js`）。没有发现明显的 Windows 限制。
- pi-coding-agent：有大量 `win32` 分支（bash 解析走 Git Bash，另有 `powershell` 工具，`dist/utils/shell.js`、`dist/core/tools/powershell.js`），官方文档 `docs/windows.md` 支持原生 Windows 和 WSL。依赖的 pi-tui 带有各平台预编译的 `.node` 原生模块（含 `win32-x64`、`win32-arm64`）。OpenDots 如果只用压缩函数，这些都用不到，但从包根 import 时会一起加载。

## 4. API 用法要点（给写实现的人）

1. **建 Agent：** `new Agent({ initialState: { systemPrompt, model, tools }, streamFn: models.streamSimple.bind(models), steeringMode: "all", followUpMode: "all", sessionId })`。`streamFn` 必须传。系统提示词和工具声明存在 transcript 开头的 system 消息里（`agent.state.messages[0]`），`state.systemPrompt` 是只读的重放结果。
2. **测试用假模型：** `fauxProvider()` + `createModels().setProvider(faux.provider)`；`faux.setResponses([...])` 的每一项可以是 `fauxAssistantMessage(...)`，也可以是 `async (context, options, state, model) => AssistantMessage` 的工厂函数。工厂函数能拿到这次请求的 context，也能 `await` 延迟，适合做回放测试（设计第 13 节）。`fauxToolCall(name, args)` 造工具调用；工具调用响应要写 `stopReason: "toolUse"`。
3. **三个入口：** 
   - `prompt(msg | msg[])`：空闲时开新一轮；运行中会抛错。
   - `steer(msg)`：入 steering 队列，下一个 `turn_end` 之后取出；空闲时**只入队，不启动**。
   - `followUp(msg)`：入 followUp 队列，只在 Agent 本来要停下时取出；空闲时同样只入队。
   - `continue()`：空闲时用。末尾是 assistant 就先取 steering、再取 followUp；都空就抛错。
4. **投递包装（必须自己写）：** OpenDots 的"消息到达"不要按 `isStreaming` 选 steer 还是 prompt，而是一律 `steer()`，再执行"`waitForIdle()` 后 `while (hasQueuedMessages()) continue()`"的抽水逻辑，并保证同时只有一个抽水在跑（见 `02-spawn-and-report.ts` 的 D 场景）。这样可以同时覆盖运行中、`agent_end` 收尾、完全空闲三种情况，消息也按到达顺序进入。
5. **工具：** `execute(toolCallId, params, signal, onUpdate)` 返回 `{ content, details }`；出错直接 throw，会变成 `isError: true` 的工具结果。默认 parallel 执行，结果按模型给出的顺序写进 transcript。`execute` 收到的 `signal` 只在 `agent.abort()` 时触发，steer 不会触发它。
6. **状态和事件：** `subscribe(listener)` 的监听器会被逐个 await，监听器慢会拖住循环（包括 `agent_end`，这正是 3.2 C 的窗口期来源）。`state.messages` 在 `message_end` 时追加。
7. **动态改工具：** 直接赋值 `agent.state.tools = [...]`，下一次请求前循环会自动追加一条 toolsAdded/toolsRemoved 的 system 消息。对不支持中途 system 的模型，这会改写线上请求的 `tools` 字段（见 3.4）。
8. **中途 system 消息：** 用 `prompt([{ role: "system", content | sections, timestamp }, userMsg])`。要不要用 system 角色，由 OpenDots 按 `model.compat?.supportsMidConvoSystemMessages` 决定（见第 5 节）。

## 5. 对设计的影响

以下是建议，design.md 本身没有改。

1. **4.2 第 74 行**："你的消息到达时有两种情况：Dot 空闲，就直接开始新的一轮；Dot 正在运行，就作为插话排队……"
   - 问题：pi 的 `steer()` 在空闲时不会启动新一轮；而"是否空闲"（`isStreaming`）在 `agent_end` 收尾期间不可靠，按它来分支会让消息滞留（3.2 B1、C）。
   - 建议改成："消息到达时一律放进 Dot 的插话队列。Dot 正在运行，就等当前这一批工具调用结束后读进上下文；Dot 空闲（包括刚结束一轮、还在收尾的时候），OpenDots 等它收尾完成后立刻开始新的一轮，把队列里的消息送进去。直接调 API 的 Dot 用 pi 的 `steer()` 入队，空闲时用 `continue()` 开始新一轮。"
   - 后半句"pi 是这样处理插话的：插话要等当前一批工具调用全部结束才进入上下文，不会打断正在执行的工具"已被证实（3.1），可以保留，建议注明"pi 1.5.2 实测"。

2. **4.2 第 76 行（D-97）**："直接调 API 的 Dot 用 pi 的 `steeringMode: "all"`。"
   - 证实可行（3.3），建议补充：同时设 `followUpMode: "all"`；`"all"` 送入的是多条连续消息而不是一条，每条自己带来源和任务单编号即可，不需要 OpenDots 拼接。
   - 如果 OpenDots 自己的消息不走 followUp，可以只写 steering。另外，"连续多条 user 消息在各 provider 线上的样子"本次没验证，建议写进第 16 节待确认。

3. **4.3 第 84 行**："模型支持中途追加系统消息的……就用系统消息；不支持的，用普通消息。"
   - 问题：pi 不会替你降级成普通消息。对不支持的模型，pi 会把中途 system 消息合并进请求开头的 system 字段，正好改写了前缀（3.4）。所以这条规则必须由 OpenDots 自己执行：按 `model.compat?.supportsMidConvoSystemMessages` 选 `role: "system"` 还是 `role: "user"`。
   - 建议在这句后面补一句："是否支持，以 pi-ai 模型目录的 `compat.supportsMidConvoSystemMessages` 为准，由 OpenDots 自己选择消息角色；pi 对不支持的模型会把中途 system 消息合并进开头，破坏前缀缓存。"

4. **4.3 应新增一条**："两次压缩之间，Dot 的工具集不变。"
   - 理由：在 pi 里改 `state.tools`，对不支持中途 system 的模型会改写请求的 `tools` 字段（3.4）。只有支持中途 system + 中途工具变更的模型（如 `claude-opus-4-8`）才用 `tool_addition` 追加。
   - 如果确实要中途改工具，只能在支持的模型上做，或者等到压缩时再改。

5. **4.6 第 121 行**："Dot 空闲、而且前缀缓存快过期时提前压缩，好处是压缩这一步还能用上缓存。"
   - 问题：照搬 pi 的压缩算法达不到这个好处。pi 的摘要请求把对话序列化成文字、换了系统提示词，并且关闭缓存写入（3.5）。
   - 建议改成："……好处是压缩这一步还能用上缓存。为此摘要请求要沿用 Dot 现有的前缀：在原对话末尾追加一条'请生成摘要'的消息，而不是像 pi 那样把对话序列化成新提示词。"或者删掉这个可选项的理由，只保留"提前压缩"本身。

6. **4.6 第 122 行和第 11 节第 574 行**："压缩算法照 pi-coding-agent 的思路，在 OpenDots 里自己实现"/"照抄 pi-coding-agent 的实现"。
   - 本次结果支持"照抄"而不是"依赖"：包根 import 会把 CLI/TUI 一起加载（约 3.2 秒，还带 pi-tui 的原生模块），`prepareCompaction` 不导出，切分函数绑定 pi 的 `SessionEntry` 结构。
   - 不需要改，可以补一句理由。照抄时要改的地方：把 `SessionEntry[]` 换成 OpenDots 自己的记录，以及上面第 5 点的摘要请求形式。

7. **第 13 节（测试）**：可以补一句"直接调 API 的 Dot 的回放测试用 pi-ai 自带的 `fauxProvider()`，它的响应工厂能拿到每次请求的 context，并能控制延迟"。本次 spike 就是这样做的。

## 6. 怎么复现

```bash
cd spikes/pi-agent-core
npm install                        # 版本已在 package.json 锁为 1.5.2；要经代理时加 --proxy、--https-proxy 指向本机代理
node 01-steer-timing.ts            # 3.1 插话时机（parallel / 纯文字 / sequential）
node 02-spawn-and-report.ts        # 3.2 派完就走 + 汇报送入，含空闲坑、收尾竞态、投递包装
node 03-steering-mode.ts           # 3.3 steeringMode / followUpMode 两种模式对比
node 04a-prefix-agent-core.ts      # 3.4 agent-core 层前缀检查（假模型）
node 04b-prefix-anthropic-wire.ts  # 3.4 Anthropic 线上请求体检查（本机假服务器，不连外网）
node 05-compaction-import.ts       # 3.5 单独 import 压缩函数
```

- 每个脚本打印事件时间线，最后打印 `[PASS]/[FAIL]` 检查和 `ALL CHECKS PASSED`；有失败时退出码为 1。
- 本次全部 6 个脚本都通过，原始输出在 `output/*.txt`。
- 公共代码在 `lib.ts`：假模型、时间线日志、可控延迟的工具。
- 时间线里的毫秒数每次运行会略有不同。
- 04b 会把 `ANTHROPIC_API_KEY` 设成假值，并设置 `NO_PROXY=127.0.0.1`，请求只发到本机随机端口。
