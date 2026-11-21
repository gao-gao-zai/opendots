# T3 Code 内部实现调研笔记（供 OpenDots 里程碑 1 细化设计参考）

**出处和许可：** 本文引用的源码、文档节选取自 T3 Code（https://github.com/pingdotgg/t3code ，commit
`f12527ecf0ee45b39a0e1a4464cb0fe8ae3ad843`），按 MIT 许可使用；版权行和许可全文照该 commit 根目录的 `LICENSE` 原样附在下面。
T3 Code 只作 OpenDots 的设计参考，见仓库根目录的 `THIRD_PARTY_NOTICES.md`。

```
MIT License

Copyright (c) 2026 T3 Tools Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

- 仓库：github.com/pingdotgg/t3code，浅克隆于 `/tmp/t3code-research`
- 版本：commit `f12527ecf0ee45b39a0e1a4464cb0fe8ae3ad843`（2026-11-14）
- 只读；未安装依赖、未运行任何脚本。
- 下文路径均相对仓库根目录。

> 先说结论性的“体感”：T3 Code 的 V2 编排是一套**非常重**的工程。`apps/server/src/orchestration-v2/` 生产代码约 10.6 万行、测试约 17.3 万行；`Orchestrator.ts` 单文件 16310 行，`ClaudeAdapterV2.ts` 14206 行，`CodexAdapterV2.ts` 8759 行。它的“骨架”（适配器契约、统一事件、单事务提交 + outbox、回执去重、Replay 测试）非常值得抄；但它的“血肉”（执行图、多 provider 切换、fork/rollback、远程环境、协议兼容）大部分是 OpenDots 不需要的。

---

## 0. 总体分层（文档 + 源码印证）

`docs/orchestration-v2/README.md` 的分层图：

```text
Native provider protocol
  -> Rotating raw provider diagnostics      （原始帧只进轮转日志，不进 DB）
  -> Provider adapter / normalizer          （packages/provider-core + orchestration-v2/Adapters）
  -> V2 orchestration event store           （EventStore / EventSink）
  -> Runtime execution graph                （Run / RunAttempt / ExecutionNode / ProviderTurn ...）
  -> Conversation projection                （ProjectionStore -> orchestration_v2_projection_* 表）
  -> UI / API views                         （WebSocket Effect RPC + HttpApi）
```

`docs/internals/overview.md` 的“Durable intent and side effects”一节是整个设计的纲：

> Orchestration state is decided as events, and projections are the source of truth once they apply them. The v2 orchestrator serializes commands and decides events without performing provider or filesystem work. EventSink commits events, persisted projections, the accepted command receipt, and outbox effects in one database transaction. Subscribers receive events after that commit. ... The effect worker performs side effects after intent has been recorded, then feeds results back into orchestration. A command acknowledgement therefore means the intent committed, not that the provider ... finished.

数据流（我根据源码整理）：

```text
客户端 dispatchCommand(command{commandId,...})
  └─ Orchestrator.dispatchWithReceipt  （按 threadId 加锁串行）
       ├─ 查回执：已存在 -> replayCommandReceipt（直接返回原 sequence）
       ├─ dispatchOnce(command)：读投影（锁内）-> 产出 events[] + effects[]   ← “决策器”
       └─ EventSink.commitCommand（一个 SQLite 事务）
             insertIfAbsent(receipt, resultSequence=0)
             eventStore.append(events)          -> orchestration_events
             projectionStore.apply(event)...    -> orchestration_v2_projection_*
             effectOutbox.enqueue(effects)      -> orchestration_v2_effect_outbox
             commandReceipts.upsert(receipt, resultSequence=最后事件 seq)
          事务提交后：notify outbox worker；PubSub 发布事件给订阅者
EffectWorker（“执行器/反应器”）
  claimNext -> 执行（调用 adapter.startTurn / interruptTurn / respondToRuntimeRequest ...）
  -> succeed / retry / fail
Adapter 事件流（ProviderAdapterV2Event）
  -> ProviderEventIngestor.normalize -> DomainEvent[]
  -> EventSink.write / withProviderBatch（事务：append + apply）-> 发布
```

---

## 1. Provider/Agent 适配器接口

### 1.1 位置

- 契约：`packages/provider-core/src/server/ProviderAdapter.ts`（816 行，全是类型/Schema/错误）
- 驱动注册：`packages/provider-core/src/server/adapterDriver.ts`（`ProviderAdapterDriver<Config>{ driverKind, configSchema, defaultConfig, create }`）
- 实现：`apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts`、`ClaudeAdapterV2.ts`，以及 `packages/provider-*`（ACP、OpenCode、Pi、Cursor、Grok、Kiro…）
- 文档：`docs/internals/providers.md`、`docs/internals/adding-a-provider.md`、`docs/orchestration-v2/provider-capability-system.md`

### 1.2 两层结构：Adapter（按实例）→ SessionRuntime（按会话）

```ts
// packages/provider-core/src/server/ProviderAdapter.ts:800
export class ProviderAdapterV2 extends Context.Service<ProviderAdapterV2, {
  readonly instanceId: ProviderInstanceId;      // 一个配置/账号实例；同 driver 可多实例
  readonly driver: ProviderDriverKind;          // "codex" | "claudeAgent" | ...
  readonly getCapabilities: () => Effect.Effect<OrchestrationV2ProviderCapabilities, ProviderAdapterV2Error>;
  readonly planSelectionTransition: (input) => Effect.Effect<ProviderSelectionTransitionPlan, ProviderAdapterV2Error>;
  readonly openSession: (input: ProviderAdapterV2OpenSessionInput)
    => Effect.Effect<ProviderAdapterV2SessionRuntime, ProviderAdapterV2Error, Scope.Scope>;  // Scope 关闭即释放进程
}>()("@t3tools/provider-core/server/ProviderAdapter/ProviderAdapterV2") {}
```

```ts
// :516
export interface ProviderAdapterV2OpenSessionInput {
  readonly threadId: ThreadId;
  readonly providerSessionId: ProviderSessionId;
  readonly modelSelection: ModelSelection;
  readonly runtimePolicy: ProviderAdapterV2RuntimePolicy; // runtimeMode/interactionMode/cwd/approvalPolicy/sandboxPolicy/maxRuntimeMode
  readonly promptSuggestions?: Effect.Effect<boolean>;
  readonly resumeFromSession?: OrchestrationV2ProviderSession;
  readonly initialNativeThreadId?: string;
  readonly initialProviderItemIdentityVersion?: 2;
}
```

会话运行时（真正的方法集合；`?` 为可选能力，需配合 capabilities 判断）：

```ts
// :692  ProviderAdapterV2SessionRuntime（节选，保留全部方法签名）
export interface ProviderAdapterV2SessionRuntime {
  readonly instanceId; readonly driver; readonly providerSessionId; readonly providerSession;
  readonly canResumeAfterRestart?: boolean;
  readonly events: Stream.Stream<ProviderAdapterV2Event, ProviderAdapterV2Error>;   // 统一事件流
  readonly subscribeEvents?: Effect.Effect<ProviderAdapterV2EventSubscription>;
  readonly hasPendingBackgroundWork?: Effect.Effect<boolean>;

  // —— 会话/线程（“启动/恢复会话”）——
  readonly ensureThread: (input: ProviderAdapterV2EnsureThreadInput) => Effect<OrchestrationV2ProviderThread, E>;
  readonly resumeThread: (input: { providerThread; threadId?; modelSelection?; runtimePolicy? }) => Effect<OrchestrationV2ProviderThread, E>;
  readonly injectHistory?: (input: { messages; context; providerThread }) => Effect<boolean, E>;

  // —— 回合（“发消息”）——
  readonly startTurn: (input: ProviderAdapterV2TurnInput) => Effect<void, E>;     // 注意：返回 void，结果全部走 events
  readonly resumeTurn?: (input: ProviderAdapterV2ResumeTurnInput) => Effect<void, E>;
  readonly compactThread?: (input: ProviderAdapterV2TurnInput) => Effect<void, E>;

  // —— 插话 / 中断 / 停止 ——
  readonly steerTurn: (input: ProviderAdapterV2SteerInput) => Effect<void, E>;       // 不支持时抛 ProviderAdapterSteerRunUnsupportedError
  readonly interruptTurn: (input: { providerThread; providerTurnId; requestRuntimeRestart? }) => Effect<void, E>;
  readonly stopTask?: (input: { providerThread; taskId }) => Effect<void, E>;
  readonly stopSubagent?: (input: { providerThread; nativeTaskId; requestedAt? }) => Effect<void | SubagentOutcome, E>;
  readonly unloadThread?: (input: { providerThread; archive? }) => Effect<void, E>;
  readonly applyModelSelection?: (input: { providerThread; modelSelection }) => Effect<void, E>;

  // —— 审批/提问回复 ——
  readonly respondToRuntimeRequest: (input: {
    readonly requestId: RuntimeRequestId;
    readonly decision?: ProviderApprovalDecision;   // accept / acceptForSession / acceptAlways / decline ...
    readonly feedback?: string;
    readonly answers?: ProviderUserInputAnswers;
  }) => Effect<void, E>;

  // —— 快照 / 回滚 / 分叉 ——
  readonly readThreadSnapshot: (input: { providerThread }) => Effect<ProviderAdapterV2ThreadSnapshot, E>;
  readonly rollbackThread: (input) => Effect<ProviderAdapterV2ThreadSnapshot, E>;
  readonly forkThread: (input) => Effect<OrchestrationV2ProviderThread, E>;
  readonly mcpApps?: ProviderAdapterV2McpApps;
  readonly uploadFeedback?: ...;
}
```

回合输入（注意：所有 ID 都是 **App 侧分配好**再传给适配器）：

```ts
// :538
export interface ProviderAdapterV2TurnInput {
  readonly appThread: OrchestrationV2AppThread;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly runOrdinal: number;
  readonly nativeThreadHasTurns?: boolean;
  readonly providerTurnOrdinal: number;
  readonly restartContinuationOfRunId?: RunId;
  readonly resume?: true;
  readonly attemptId: RunAttemptId;
  readonly rootNodeId: NodeId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly message: ProviderAdapterV2TurnMessage;   // { messageId, text, attachments, createdBy, creationSource, ... }
  readonly inlineContextLength?: number;
  readonly modelSelection: ModelSelection;
  readonly runtimePolicy: ProviderAdapterV2RuntimePolicy;
  readonly appContext?: ReadonlyArray<{ readonly key: string; readonly text: string }>;
}

export interface ProviderAdapterV2SteerInput {
  readonly threadId: ThreadId; readonly runId: RunId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly providerTurnId: ProviderTurnId;
  readonly message: ProviderAdapterV2TurnMessage;
  readonly modelSelection?: ModelSelection;
}
```

### 1.3 错误也是契约的一部分（Schema.TaggedError 联合）

`ProviderAdapterV2Error`（:492）包含：`CapabilitiesError / OpenSessionError(requiresSignIn?) / CloseSessionError / ResumeThreadError / ThreadInUseError / EnsureThreadError / ReadThreadSnapshotError / RollbackThreadError / ForkThreadError / TurnStartError / ProviderResumeUnsupportedError / SteerRunUnsupportedError / SteerRunError / SteerDeclinedError / InterruptError / InterruptTimeoutError / RuntimeRequestResponseError / EventStreamError / ProtocolError(reason: "previous_turn_active"|"attachment_unreadable") / SessionStoppedError`。编排层按 `_tag` 做降级（例如 steer 不支持 → interrupt+restart）。

### 1.4 能力声明（capabilities）

定义：`packages/contracts/src/orchestrationV2.ts:273-414`。是**分组的布尔/枚举结构体**，而不是字符串列表：

```ts
export const OrchestrationV2ProviderCapabilities = Schema.Struct({
  sessions:  { supportsMultipleProviderThreadsPerSession, supportsModelSwitchInSession,
               supportsProviderSwitchingViaHandoff, supportsRuntimeModeSwitchInSession,
               pendingRequestsSurviveRestart },
  threads:   { canCreateEmptyThread, canReadThreadSnapshot, canRollbackThread, canForkThread,
               canForkFromTurn, canForkFromSubagentThread, exposesNativeThreadId },
  turns:     { supportsNativeGoals?, exposesNativeTurnId, emitsTurnStarted, emitsTurnCompleted,
               supportsInterrupt, supportsActiveSteering, activeSteeringInterruptsTools?,
               activeSteeringAcceptsAttachments?, activeSteeringDuringCompaction?,
               supportsSteeringByInterruptRestart, supportsQueuedMessages,
               terminalStatusQuality: "strong" | "weak" | "none" },
  streaming: { streamsAssistantText, streamsReasoning, streamsToolOutput, streamsPlanText, emitsMessageCompleted },
  tools:     { exposesToolItemIds, emitsToolStarted, emitsToolCompleted, emitsToolOutput,
               supportsMcpTools, supportsDynamicToolCallbacks },
  approvals: { supportsCommandApproval, supportsFileReadApproval, supportsFileChangeApproval,
               supportsApplyPatchApproval, approvalsHaveNativeRequestIds,
               approvalCallbacksAreLiveOnly, approvalsCanOriginateFromSubagents },
  planning:  { emitsPlanUpdated, emitsTodoList, emitsProposedPlan, supportsStructuredQuestions, planDeltasHaveItemIds },
  subagents: { supportsSubagents, exposesSubagentThreadIds, emitsSubagentLifecycle,
               canWaitForSubagents, canCloseSubagents, canForkSubagentThread },
  context:   { acceptsSystemContext, acceptsDeveloperContext, acceptsSyntheticUserContext,
               canGenerateSummaries, canConsumeHandoffSummaries, supportsDeltaHandoff,
               supportsFullThreadHandoff, maxRecommendedHandoffChars: PositiveInt | null },
  checkpointing: { appCanCheckpointFilesystem, supportsNestedCheckpointScopes,
               providerCanRollbackConversation, providerRollbackReturnsSnapshot, providerCanReadConversationSnapshot },
  identity:  { nativeThreadIds, nativeTurnIds, nativeItemIds, nativeRequestIds },   // "strong" | "weak" | "none"
  runtimePolicy: { enforcement: "native" | "client-boundary" },   // withDecodingDefault 兼容旧事件
});
```

- 能力随 `ProviderSession` 一起持久化（`OrchestrationV2ProviderSession.capabilities`），所以投影里能看到会话当时的能力。
- Codex 静态声明：`CodexAdapterV2.ts:259 CodexProviderCapabilitiesV2 = {...} satisfies OrchestrationV2ProviderCapabilities`（几乎全 true，`pendingRequestsSurviveRestart:false`，`approvalCallbacksAreLiveOnly:true`，identity 全 `strong`）。
- Claude：`ClaudeAdapterV2.ts:507`（`supportsMultipleProviderThreadsPerSession:false`、`canReadThreadSnapshot:false`、`exposesNativeTurnId:false`、`activeSteeringInterruptsTools:true`、`streamsToolOutput:false`…）。
- 降级策略写在 `docs/orchestration-v2/provider-capability-system.md` “Degradation Policies”：如 active steering 不支持 → interrupt 当前 attempt 并在同一 run 下起替代 attempt；rollback 不支持 → 先拒绝，不动文件系统。命令侧的判定在 `apps/server/src/orchestration-v2/CommandPolicy.ts`（`decideSteeringExecution`→`"active_steering" | "interrupt_restart"`，`decideForkExecution`→`"native_fork" | "portable_context"`）。

### 1.5 Codex / Claude 适配器要点（源码）

**Codex**（`Adapters/CodexAdapterV2.ts`，底层 JSON-RPC 客户端在 `packages/effect-codex-app-server/`）：
- 子进程 `codex app-server`，JSON-RPC over stdio；`CodexAppServerClientFactory.open(...)` 在 `Scope` 内打开（:1414）。
- 通知用 `client.handleServerNotification("item/agentMessage/delta", ...)`（:4766）；审批是**服务端发来的 JSON-RPC request**：`client.handleServerRequest("item/commandExecution/requestApproval", ...)`（:5776）、`item/fileChange/requestApproval`、`item/permissions/requestApproval`、`item/tool/requestUserInput`（:6196）。
- 审批处理套路（非常值得抄）：适配器内建 `Deferred`，登记到内存 `pendingRuntimeRequests` Map，先 emit `node.updated` + `turn_item.updated(approval_request)` + `runtime_request.updated(pending)`，然后 `Deferred.await(decision)`，拿到决定后返回给 Codex。`respondToRuntimeRequest` 只是去 complete 这个 Deferred。

```ts
// CodexAdapterV2.ts:5800 附近（节选）
const decision = yield* Deferred.make<ProviderApprovalDecision, never>();
yield* Ref.update(pendingRuntimeRequests, (m) => new Map(m).set(String(artifacts.request.id),
  { type: "approval", requestKind: "command", decision }));
yield* emitProviderEvent({ type: "node.updated", driver: CODEX_PROVIDER, node: artifacts.node });
yield* emitProviderEvent({ type: "turn_item.updated", driver: CODEX_PROVIDER, turnItem: artifacts.turnItem });
yield* emitProviderEvent({ type: "runtime_request.updated", driver: CODEX_PROVIDER,
  threadId: artifacts.node.threadId, runtimeRequest: artifacts.request });
const resolved = yield* Deferred.await(decision).pipe(Effect.ensuring(/* 从 Map 删除 */));
return { decision: resolved === "acceptAlways" ? "acceptForSession" : resolved };
```

- Codex 异步提问是通知而非 request，“用新的用户消息回答”：持久化为 `user_input_request` turn item + `responseCapability: { type: "message" }`（`docs/internals/providers.md` “Protocol traps”）。
- 文字增量经 `Adapters/ProviderTextDeltaCoalescer.ts` 合并（`flushIntervalMs`，Claude 用 50ms），以“累积全文”的 `turn_item.updated`/`message.updated` 发出，不是 token 级 delta 事件。

**Claude**（`Adapters/ClaudeAdapterV2.ts`，基于 `@anthropic-ai/claude-agent-sdk` 的 `query()`）：
- `makeClaudeQueryOptions`（:2080）：首轮用 `sessionId: nativeThreadId`（**App 预先分配 UUID 作为 Claude 会话 ID**），之后用 `resume: nativeThreadId`；`includePartialMessages: true`；`canUseTool` 回调做审批（:11826/:12091）；`resumeSessionAt` 用于回滚。
- 插话：`ClaudeAgentSdkQueryRunner.open`（:1400）把一个 `Queue<SDKUserMessage>` 转成 `AsyncIterable` 作为 `prompt` 的流式输入，steer 就是往队列里 offer。
- 中断：`queryRuntime.interrupt()`（:1810）。
- 压缩：识别 `system` 消息 `subtype === "compact_boundary"`（:10649）→ `compaction` turn item。

---

## 2. 统一的运行时事件

### 2.1 适配器 → 编排：`ProviderAdapterV2Event`

`packages/provider-core/src/server/ProviderAdapter.ts:83`。**关键设计：几乎所有事件都是“实体快照 upsert”（`xxx.updated` 携带完整实体）**，而非细粒度动词事件：

| type | 关键字段 | 说明 |
|---|---|---|
| `app_thread.created` | appThread, createOnly? | 适配器发现新线程（如原生子代理） |
| `provider_session.updated` | providerSession | 含 status、capabilities |
| `provider_thread.updated` | providerThread, pendingBackgroundWork?, sessionScoped?, retainedNativeTurnIds? | |
| `provider_turn.updated` | threadId?, providerTurn | “开始一轮”= status running 的 providerTurn；含 tokenUsage/turnTokenUsage/model（**用量在这里**） |
| `node.updated` | node (ExecutionNode) | 执行图节点 |
| `subagent.updated` | subagent | |
| `message.updated` | message (ConversationMessage, streaming:boolean) | 助手文本（累积全文） |
| `turn_item.updated` | turnItem, sessionScoped? | **UI 时间线条目**：assistant_message/reasoning/command_execution/file_change/approval_request/user_input_request/compaction/error… |
| `steer.updated` | threadId, runId, messageId, status: pending/completed/cancelled | 插话是否被模型读到 |
| `background_work.updated` | providerTurnId, pending | |
| `command_output.delta` | threadId, itemId, chunk | **不持久化**，只推给正在看的客户端 |
| `prompt_suggestion.updated` | threadId, runId, text | 不持久化 |
| `runtime_request.updated` | threadId?, runtimeRequest | **审批/提问请求** |
| `plan.updated` | plan | todo/proposed plan |
| `turn.terminal`（成功变体） | providerThreadId, providerTurnId, runOrdinal, status: completed/interrupted/cancelled, failure:null, reason?, threadDisposition: reusable/broken | **本轮结束（权威）** |
| `turn.terminal`（失败变体） | ... status:"failed", failure, failureItemOrdinal, retry?, retryStartedAt?, childTurnsContinue? | |

文档强调：`turn/completed` 才是权威终止信号，`thread/status idle` 不可信（`docs/orchestration-v2/README.md` Probe-Derived Requirements）。

### 2.2 时间线条目 `OrchestrationV2TurnItem`

`packages/contracts/src/orchestrationV2.ts:1703`，判别字段 `type`。公共字段（:1601 `OrchestrationV2TurnItemBaseFields`）就是“编号”的承载者：

```ts
{
  id: TurnItemId,
  threadId: ThreadId,                 // 会话
  runId: RunId | null,                // 用户可见的一轮
  nodeId: NodeId | null,              // 执行图节点
  providerThreadId: ProviderThreadId | null,
  providerTurnId: ProviderTurnId | null,   // provider 原生一轮
  nativeItemRef: { driver?, nativeId, strength: "strong"|"weak"|"none" } | null,
  parentItemId: TurnItemId | null,
  ordinal: NonNegativeInt,            // 线程内单调位置（由 turn_item_positions 表分配）
  status: "idle"|"pending"|"running"|"waiting"|"completed"|"failed"|"cancelled"|"interrupted",
  title, startedAt, completedAt, updatedAt, toolSurface?, toolIcon?, toolSource? ...
}
```

条目类型（全量）：`notification / user_message / assistant_message(phase?, messageId, text, streaming) / reasoning(text, streaming) / proposed_plan / todo_list(steps) / user_input_request(requestId, questions[], responseMode?) / file_change(fileName, additions, deletions, diffStr...) / command_execution(input, output?, exitCode?, monitor?) / file_search / web_search / approval_request(requestId, requestKind, prompt?, reason?, options?) / checkpoint / run_interrupt_request / run_interrupt_result / system_notice / error(failure, retry?) / compaction(driver, summary?, beforeTokenCount?, afterTokenCount?) / handoff / fork / thread_created / secret_request / link_request / subagent(subagentId, origin, childThreadId, prompt, result) / dynamic_tool(toolName, input, output?)`。

提问的问题结构（:1429）：

```ts
OrchestrationV2UserInputQuestion = { id, header, question,
  options: [{ label, description, value?, preview? }],
  multiSelect?, allowCustomAnswer?, initialAnswer?, required? }
```

### 2.3 审批/提问请求实体 `OrchestrationV2RuntimeRequest`（:1275）——强烈建议照抄

```ts
export const OrchestrationV2RuntimeRequest = Schema.Struct({
  id: RuntimeRequestId,
  nodeId: NodeId,
  providerTurnId: Schema.NullOr(ProviderTurnId),
  nativeRequestRef: Schema.NullOr(OrchestrationV2ProviderRef),
  kind: Schema.Union([ProviderRequestKind /* command|file-read|file-change|... */,
                      Schema.Literals(["dynamic_tool_call", "user_input", "auth_refresh"])]),
  status: Schema.Literals(["pending", "resolved", "expired", "cancelled"]),
  responseCapability: Schema.Union([
    Schema.Struct({ type: Schema.Literal("live"), providerSessionId: ProviderSessionId, supportsFeedback: Schema.optional(Schema.Boolean) }),
    Schema.Struct({ type: Schema.Literal("message") }),                    // 用新的用户消息回答
    Schema.Struct({ type: Schema.Literal("not_resumable"), reason: Schema.String }),
  ]),
  createdAt, resolvedAt, decision?, feedback?, answers?,
});
```

`responseCapability` 是处理“悬空审批/提问”的核心抽象（见第 5 节）。

### 2.4 编号体系与确定性 ID

- ID 家族：`docs/orchestration-v2/entity-ids-and-correlation.md`。原则：“Provider ids are evidence. App ids are identity.”
- 实现：`packages/provider-core/src/server/IdAllocator.ts`。两类：`allocate.*`（随机 UUID，走 `effect/Random`，测试可确定）和 `derive.*`（**由上下文确定性推导**）：

```ts
// IdAllocator.ts derive（节选）
run:           ({threadId, ordinal}) => `run:thread:<threadId>:ordinal:<n>`
runAttempt:    ({runId, attemptOrdinal}) => `run-attempt:run:<runId>:attempt:<n>`
rootNode:      ({runId}) => `node:run:<runId>:root`
userTurnItem:  ({messageId}) => `turn-item:message:<messageId>`
providerTurn:  ({driver, nativeTurnId}) => `provider-turn:provider:<driver>:native-turn:<id>`
nodeFromProviderItem / messageFromProviderItem / turnItemFromProviderItem:
               ({driver, nativeItemId}) => `node|message|turn-item:provider:<driver>:native-item:<id>`
approvalNode / approvalTurnItem: ({requestId}) => `node|turn-item:runtime-request:<requestId>`
providerSession: ({providerInstanceId}) => `provider-session:provider-instance:<id>:shared`
delegatedTaskThread: ({commandId}) => `thread:delegated-task:<commandId>`
```

  好处：同一个原生 item 反复到来（增量、重放、恢复后重读）总映射到同一个 App ID，投影是幂等 upsert；`encodeURIComponent` + `:` 拼接避免歧义；子代理线程 ID 过长时用 sha256 截 16 位。
- 事件信封（`orchestrationV2.ts:1967 OrchestrationV2EventBase`）：`{ id: EventId, threadId, runId?, nodeId?, driver?, providerInstanceId?, rawEventId?, occurredAt }`，存储后包装为 `OrchestrationV2StoredEvent = { sequence, commandId | null, event }`。
- `turn_item.ordinal` 由专门的表 `orchestration_v2_turn_item_positions(thread_id, turn_item_id, ordinal, PK(thread_id,turn_item_id), UNIQUE(thread_id, ordinal))` 在写事务里分配（`EventSink.normalizeEvents` → `TurnItemPositionStore.normalize`）。

### 2.5 适配器事件 → 领域事件

`apps/server/src/orchestration-v2/ProviderEventIngestor.ts`：`normalize(input) -> DomainEvent[]`，基本是 1:1 映射（`turn_item.updated → turn-item.updated` 等），`command_output.delta / prompt_suggestion.updated` 返回 `[]`（不入库），`turn.terminal` 会额外生成 `error` turn item（失败时）并取消原生未答问题。输入：

```ts
export interface ProviderEventIngestInput {
  readonly providerSessionId; readonly providerInstanceId;
  readonly commandId?: CommandId; readonly threadId: ThreadId;
  readonly runId?: RunId; readonly nodeId?: NodeId; readonly rawEventId?: RawEventId;
  readonly event: ProviderAdapter.ProviderAdapterV2Event;
}
```

还有带乐观并发条件的写：`ingestNormalized({ writeIfRunCurrent: { runId, activeAttemptId, expectedStatus } })`——迟到的旧 attempt 事件不会覆盖新 attempt。

---

## 3. 编排层的事件溯源

### 3.1 命令（Command）

定义：`packages/contracts/src/orchestrationV2.ts:3074 OrchestrationV2Command`（客户端可发）+ `:3582 OrchestrationV2InternalCommand`（仅服务端内部发）。命名规则：`<实体>.<动作>`，kebab-case，点分；**每条命令都带客户端生成的 `commandId`**。

与对话相关的核心命令：

```ts
{ type: "message.dispatch", commandId, threadId, messageId, text, attachments, context?,
  modelSelection?, freshContext?, deliveryIntent?: "auto"|"steer"|"restart",
  dispatchMode:
    | { type: "defer_start", workspaceStrategy? }
    | { type: "steer_active", targetRunId }      // 插话
    | { type: "restart_active", targetRunId }
    | { type: "queue_after_active" }             // 排队
    | { type: "start_immediately" } }
{ type: "run.interrupt", commandId, threadId, runId, reason?, holdQueue? }
{ type: "thread.stop", commandId, threadId, reason?, stopDelegatedTasks? }
{ type: "runtime-request.respond", commandId, threadId, requestId, decision?, feedback?, answers?, attachmentsByQuestionId? }
{ type: "thread.user-input.dismiss", commandId, threadId, requestId }
{ type: "queued-run.start|reorder|cancel|edit", ... }   { type: "queue.resume", ... }
{ type: "subagent.stop", ... }  { type: "delegated_task.request", ... }
{ type: "thread.create" | "thread.archive" | "thread.fork" | "checkpoint.rollback" | "provider.switch" | ... }
```

内部命令例：`runtime-request.delivery.fail`、`thread.interrupt.unresponsive`、`thread.background-work.settle`、`checkpoint.rollback.fail`、`delegated_task.remote.*`。

### 3.2 领域事件（Domain Event）

`orchestrationV2.ts:1978 OrchestrationV2DomainEvent`。命名：`<实体>.<过去式/updated>`。**事件 payload 几乎都是“该实体的完整新状态”**：

```text
thread.created / thread.archived / thread.settled / thread.pinned / ... (payload: AppThread 全量)
run.created / run.updated                       (payload: Run)
run-attempt.created / run-attempt.updated       (payload: RunAttempt)
node.updated / subagent.updated
provider-session.attached / .updated / .detached
provider-thread.updated / provider-turn.updated
runtime-request.updated / message.updated / turn-item.updated / plan.updated
checkpoint-scope.created / checkpoint.captured / checkpoint.rollback-requested
context-handoff.updated / context-transfer.created / .updated
```

这是一种“**状态快照型事件溯源**”（state-carried events）：投影 apply 只是 `upsertById`（见 `ProjectionStore.ts:886 applyToProjection`），读模型简单、幂等；代价是事件体积大、领域语义（“为什么变”）弱，需要靠 `status` 字段和 turn item 补充。

### 3.3 决策器 / 投影 / 反应器的分工

- **决策器（decider）**：`Orchestrator.ts` 的 `dispatchOnce`（:14815）是一个巨大的 `switch (command.type)`，每个 case 调 `dispatchXxx(command, eventsRef, effectsRef)`；处理函数在**线程锁内读投影**（`projectionStore.getThread / getThreadRecords`），往 `Ref<Array<DomainEvent>>` 和 `Ref<Array<PendingEffect>>` 里推。返回 `{ events, effects, cancelUnsettledEffects?, ... }`。**不做任何 I/O 副作用**（provider/文件系统），只读 DB。
  - 少数子域有真正的纯函数决策器：`GuestShareDecider.ts`（`decideGuestShareCommand({thread, command, now}) -> Result<AppThread, Failure>`）、`CommandPolicy.ts`（`decideSteeringExecution / decideForkExecution / resolveMessageDispatchIntent`）、`ThreadDeletion.ts planThreadDeletion`、`RestartContinuation.ts restartContinuationRun`。
  - 产生 0 个事件默认视为错误（`"Command produced no domain events."`），白名单除外（:15318）。
- **投影（projection）**：`ProjectionStore.ts`（9140 行）。`apply(event)` 在写事务内把事件 upsert 到 `orchestration_v2_projection_*` 表（每表：若干索引列 + `payload_json` 全量 JSON）。同时有纯函数版 `applyToProjection(projection, event)` 用于内存/客户端。写完后更新 `orchestration_v2_projection_metadata(projection_name, schema_version, last_sequence, updated_at)` 高水位。
- **反应器/执行器（reactor/effect worker）**：
  - `EffectOutbox.ts` + `EffectWorker.ts`：持久化 outbox，worker `claimNext → execute → succeed/retry/fail`。执行器按 `effect.request.type` switch 到服务：`provider-turn.start → ProviderTurnStartService.start`、`provider-turn.interrupt/steer/restart → ProviderTurnControlService`、`runtime-request.respond → RuntimeRequestService.respond`、`checkpoint.capture`、`thread-title.generate`、`delegated-tasks.stop` 等。
  - 少量“订阅式反应器”：`PullRequestSyncReactor.ts`、`DelegatedTaskQuestionReactor.ts`、`Orchestrator.ts` 末尾的 `eventSink.stream({ eventType: "run.updated" })` 处理 run 终止后的父子任务收尾（:15675 起）。它们先重放已持久化事件再跟随实时事件，所以重启后也会执行。
  - 执行结果回流方式：要么 adapter 事件经 Ingestor 写入，要么执行器再 `dispatch` 一条内部命令，且**命令 ID 由原 commandId 派生**保证幂等：`CommandId.make(\`${effect.commandId}:delivery-failed\`)`（`EffectWorker.ts:450`）。

Outbox 效果类型（`EffectOutbox.ts:34`）：

```ts
"provider-runtime.continue" | "provider-session.detach" | "provider-session.apply-model-selection"
| "provider-turn.start"(runId) | "provider-turn.interrupt" | "provider-turn.steer" | "provider-turn.restart"
| "runtime-request.respond"(providerSessionId, requestId, decision?, feedback?, answers?)
| "provider-thread.rollback" | "checkpoint.capture" | "scheduled-tasks.cleanup" | "terminal.cleanup"
| "preview.cleanup" | "attachment.cleanup" | "thread-title.generate" | "delegated-tasks.stop"
```

并且分成两类（重启处理用，见第 5 节）：

```ts
export const REPLAY_SAFE_EFFECT_TYPES_AFTER_PROCESS_LOSS = ["provider-runtime.continue","provider-session.detach",
  "provider-thread.rollback","checkpoint.capture","scheduled-tasks.cleanup","terminal.cleanup","preview.cleanup",
  "attachment.cleanup","thread-title.generate","delegated-tasks.stop"] as const;
export const PROCESS_BOUND_EFFECT_TYPES = ["provider-session.apply-model-selection","provider-turn.start",
  "provider-turn.interrupt","provider-turn.steer","provider-turn.restart","runtime-request.respond"] as const;
```

一个完整例子：回复审批

```text
runtime-request.respond 命令
 -> dispatchRuntimeRequestRespond：校验 request 存在且 pending，产出
      runtime-request.updated(status=resolved, decision, answers)
      node.updated / turn-item.updated(completed)
    + effect runtime-request.respond(providerSessionId, requestId, decision...)
 -> commitCommand 单事务落库
 -> EffectWorker -> RuntimeRequestService.respond：
      再读投影，要求 status==="resolved" 且 responseCapability.type==="live" 且 providerSessionId 匹配
      -> ProviderSessionManager -> adapter.respondToRuntimeRequest -> complete Deferred
 -> 失败且不再重试：dispatch 内部命令 runtime-request.delivery.fail（commandId 派生）
```

（`RuntimeRequestService.ts`、`EffectWorker.ts:432`）

### 3.4 去重键：`commandId` + 命令回执（clientRequestId 只在 MCP 工具层）

- 编排核心的幂等键是 **`commandId`**（客户端生成），不是 clientRequestId。回执表：`orchestration_command_receipts`（见第 4 节）。
- 流程（`Orchestrator.ts:15290 dispatchWithReceiptEffect`）：
  1. 锁外/锁内先 `commandReceipts.getByCommandId`，有就 `replayCommandReceipt`（返回原 `resultSequence` 与该命令产生的事件，`replayed: true`），**不再执行副作用**。
  2. 否则 `dispatchOnce` 决策；失败时写 `status:"rejected"` 回执（`commitRejectedCommand`），之后同 ID 重试返回 `OrchestratorCommandPreviouslyRejectedError`。例外：由用户可调整的模式上限引起的拒绝**不记**拒绝回执，以便用户改设置后重试。
  3. `commitCommand` 事务内再 `insertIfAbsent`（并发双提交的第二道防线），冲突则返回已存在结果。
  4. 同一 commandId 被用于另一个线程 → `OrchestratorCommandIdConflictError`。
- `clientRequestId` 出现在 MCP 工具（如 `delegate_task`）输入里（`docs/orchestration-v2/orchestrator-mcp-server.md` “Policy And Idempotency”），由它**派生稳定的 commandId / threadId / messageId**（`apps/server/src/mcp/OrchestratorMcpService.ts:704`）：

```ts
function stableCommandId(input: { scope: McpInvocationScope; requestKey: string; operation: string; index?: number }) {
  return CommandId.make(["command","mcp", stablePart(input.scope.requestNamespace),
    stablePart(input.operation), stablePart(input.requestKey),
    ...(input.index === undefined ? [] : [String(input.index)])].join(":"));
}
// requestKey = clientRequestId ?? random.uuidV4()   (:1596)
```

  即：clientRequestId 只是“外部调用者的幂等键”，在入口处被映射成内部 commandId；没有单独的 clientRequestId 表。

### 3.5 “事件、读模型、待执行动作同一事务”——具体实现

`apps/server/src/orchestration-v2/EventSink.ts:766 commitCommandEffect`（核心代码，几乎可原样翻译）：

```ts
const result = yield* commitThenPublish(
  Effect.gen(function* () {
    const reserved = yield* commandReceipts.insertIfAbsent({
      commandId, threadId, commandType, acceptedAt, resultSequence: 0, status: "accepted", error: null });
    if (!reserved) {                                   // 并发重复：返回已有结果
      const existing = yield* existingCommandResult(commandId);
      return { ...existing, committed: false, cancelledEffectIds: [] };
    }
    const normalized  = yield* normalizeEvents(events);           // 分配 turn item ordinal 等
    const storedEvents = yield* eventStore.append({ commandId, events: normalized });
    const sequence = storedEvents.at(-1)?.sequence ?? (effects.length === 0 ? undefined : yield* eventStore.latestSequence({ threadId }));
    if (sequence === undefined) return yield* Effect.die(new Error(`Command ${commandId} produced no orchestration events.`));
    const outcomes = yield* applyStoredEvents(storedEvents);      // 投影 apply + projection_metadata 高水位
    yield* effectOutbox.enqueue(effects);                         // outbox 行，同一事务
    const receipt = { commandId, threadId, commandType, acceptedAt, resultSequence: sequence, status: "accepted", error: null };
    yield* commandReceipts.upsert(receipt);
    const cancelledEffectIds = cancelUnsettledEffects === undefined ? [] :
      yield* effectOutbox.cancelUnsettled({ threadId, ...cancelUnsettledEffects });   // 例如 stop 时取消排队中的 turn.start
    return { receipt, storedEvents, outcomes, committed: true, cancelledEffectIds };
  }),
  // 事务提交之后：
  (result) => Effect.gen(function* () {
    yield* effectOutbox.signalCancellations(result.cancelledEffectIds);
    if (result.committed && effects.length > 0) yield* effectOutbox.notifyAvailable(effects.length);
    if (result.committed) yield* publishStoredEvents(result.storedEvents, result.outcomes);  // PubSub
  }),
);
```

`commitThenPublishNow`（:316）：`Effect.uninterruptibleMask` + `sql.withTransaction(...)` + 一个 `publishLane = Semaphore(1)`——**提交与发布串行化**，保证订阅者按 sequence 顺序收到事件（注释：“reordered publication makes clients drop earlier sequences”）；一旦提交，必须发布完才允许写者退出。

其它写入口（都在同一 EventSink 内、都是事务）：
- `write({ events, commandId? })`、`writeWithEffects({ events, effects })`（无回执，如恢复流程）
- 条件写（乐观并发）：`writeIfRunCurrent({ runId, activeAttemptId, expectedStatus })`、`writeIfProviderThreadOwner(...)`、`writeIfProviderThreadUnchanged({ expected })`、`writeIfTurnItemUnchanged`、`writeIfSubagentUnchanged`——用 `SELECT payload_json ... ` 比对后再写。
- `withProviderBatch / consumeProviderEvents`：把一组 provider 事件合并到一个事务（`ProviderCommitBatch.ts`，每个快照一个 savepoint），降低高频流式写的事务开销；`LockTimeoutError` 在事务体开始前可重试 2 次。
- 写事务里还有业务守卫：`guardUserInputCancellations`——用户可能在终止归一化读取之后回答了问题，事务内重检，避免陈旧的“取消”覆盖答案。

**有 outbox 表**：`orchestration_v2_effect_outbox`（第 4 节）。认领逻辑（`EffectOutbox.ts claimableCandidatePredicate`）用 SQL 保证**同一 thread 的效果严格按 rowid 顺序、同时只有一个 running**（标题生成单独一条通道），“Retry backoff must block later effects so turns cannot race a pending rollback”。

---

## 4. SQLite 表结构、数据库库与迁移

### 4.1 数据库库

- 驱动：**Node 内置 `node:sqlite`**，自研 Effect 适配层 `packages/shared/src/nodeSqliteClient.ts`（实现 `effect/sql/SqlClient`，支持 reader worker / writer worker 线程、WAL checkpoint 离开事件循环）。
- 查询：`effect/sql` 的 tagged template（`sql\`SELECT ... ${x}\``，`sql.in(...)`，`sql.withTransaction`）。**没有 ORM**。
- 打开与迁移：`apps/server/src/persistence/Sqlite.ts`（WAL 上限 128MB、损坏库识别 `SQLITE_CORRUPT/NOTADB`、迁移需持有服务器所有权锁，防止 CLI 在服务运行时改 schema）。
- Node 版本要求 `26.12.1`（`package.json engines`）。

### 4.2 迁移方式

- `effect/sql/Migrator.fromRecord`，迁移是按序号命名的 TS 模块：`apps/server/src/persistence/Migrations/NNN_Name.ts`，每个 `export default Effect.gen(function* () { const sql = yield* SqlClient.SqlClient; yield* sql\`CREATE TABLE ...\` })`。
- 注册表：`apps/server/src/persistence/Migrations.ts` 的 `migrationEntries = [[1,"OrchestrationEvents",M1], ..., [91,"AuthConnectDevices",M91]]`；注释“Preserve this migration's schema. Future V2 schema changes need new migrations.”
- 第 55 号 `055_OrchestrationV2.ts` 是 V2 的“大迁移”，内部又组合了 `Migrations/OrchestrationV2/*.ts`（Foundation、Subagents、ProviderSessionBindings、EffectCancellation、ApplicationEventSource…）。
- SQLite 改 CHECK 约束用“建新表-拷贝-删旧表-改名”（`EffectCancellation.ts` 建 `orchestration_v2_effect_outbox_next`）。
- 加列 + 用 `json_extract(payload_json, '$.x')` 回填（`Foundation.ts`）。

### 4.3 事件表（当前实际使用的是统一的 `orchestration_events`）

V2 最初建了 `orchestration_v2_events`（055），后来 `ApplicationEventSource.ts` 把 V2 事件迁入 V1 的统一应用事件表，并加 `application_event_version` 列区分（V2=2）。当前写入路径 `persistence/OrchestrationEventStore.ts:445 appendAgentEvents` 写的是 `orchestration_events`：

```sql
-- Migrations/001_OrchestrationEvents.ts (+ ApplicationEventSource 加列)
CREATE TABLE orchestration_events (
  sequence            INTEGER PRIMARY KEY AUTOINCREMENT,  -- 全局单调游标
  event_id            TEXT NOT NULL UNIQUE,
  aggregate_kind      TEXT NOT NULL,      -- 'thread' | 'project'
  stream_id           TEXT NOT NULL,      -- threadId / projectId
  stream_version      INTEGER NOT NULL,   -- 流内版本：COALESCE(MAX(stream_version)+1, 0)
  event_type          TEXT NOT NULL,
  occurred_at         TEXT NOT NULL,
  command_id          TEXT,
  causation_event_id  TEXT,
  correlation_id      TEXT,               -- V2 写入 commandId
  actor_kind          TEXT NOT NULL,      -- 'provider'（有 rawEventId）| 'server'
  payload_json        TEXT NOT NULL,
  metadata_json       TEXT NOT NULL,      -- {applicationEventVersion:2, runId?, nodeId?, driver?, providerInstanceId?, rawEventId?}
  application_event_version INTEGER NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX idx_orch_events_stream_version ON orchestration_events(aggregate_kind, stream_id, stream_version);
CREATE INDEX idx_orchestration_events_application_sequence ON orchestration_events(application_event_version, sequence);
```

（原 `orchestration_v2_events` 结构见 055：`sequence PK AUTOINCREMENT, event_id UNIQUE, command_id, thread_id, run_id, node_id, provider, raw_event_id, event_type, occurred_at, payload_json` + 按 command/thread/run/node 的 sequence 索引——这个更“扁平”，对 OpenDots 更合适。）

一个小优化：子代理进度事件里重复的长 prompt 用“锚点行”去重（`json_set(payload, '$.prompt', '', '$.promptSequence', <hint>)`）。

### 4.4 去重表（命令回执）

```sql
-- Migrations/002_OrchestrationCommandReceipts.ts (+ ApplicationEventSource 加 command_type)
CREATE TABLE orchestration_command_receipts (
  command_id      TEXT PRIMARY KEY,
  aggregate_kind  TEXT NOT NULL,   -- 'thread' | 'project'
  aggregate_id    TEXT NOT NULL,
  accepted_at     TEXT NOT NULL,
  result_sequence INTEGER NOT NULL,   -- 该命令最后一个事件的 sequence（客户端恢复游标）
  status          TEXT NOT NULL,      -- 'accepted' | 'rejected'
  error           TEXT,
  command_type    TEXT NOT NULL DEFAULT 'legacy'
);
-- 055 中的 V2 版本（后迁入上表）：
CREATE TABLE orchestration_v2_command_receipts (
  command_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, command_type TEXT NOT NULL,
  accepted_at TEXT NOT NULL, result_sequence INTEGER NOT NULL, status TEXT NOT NULL, error TEXT);
```

回执永久保留（事件裁剪后，旧命令重试仍被去重，只是重放结果里缺失被裁的事件）。

### 4.5 Outbox 表

```sql
-- Migrations/OrchestrationV2/EffectCancellation.ts（最终版）
CREATE TABLE orchestration_v2_effect_outbox (
  effect_id        TEXT PRIMARY KEY,    -- 常为确定性 ID，如 'effect:restart-continuation:<runId>'
  command_id       TEXT NOT NULL,
  thread_id        TEXT NOT NULL,
  effect_type      TEXT NOT NULL,
  payload_json     TEXT NOT NULL,       -- OrchestrationEffectRequestV2 JSON
  status           TEXT NOT NULL CHECK (status IN ('pending','running','succeeded','failed','cancelled')),
  attempt_count    INTEGER NOT NULL DEFAULT 0,
  available_at     TEXT NOT NULL,       -- 退避重试
  lease_owner      TEXT,                -- workerId = 'orchestration-v2:<pid>'
  lease_expires_at TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, completed_at TEXT, last_error TEXT
);
```

- 默认 `maxAttempts = 5`（`EffectWorker.ts:736`）；settled 行保留 7 天（`SETTLED_EFFECT_RETENTION`）。
- 注释提到“its lease is never reclaimed in-process”——租约只在进程重启时由 `reconcileAfterProcessLoss` 回收（单进程假设），所以长时间挂起的效果要自带超时（`delegated-tasks.stop` 30s）。

### 4.6 投影表（全部是“索引列 + payload_json”模式）

`055_OrchestrationV2.ts` 等：

```sql
orchestration_v2_projection_threads        (thread_id PK, project_id, title, default_provider, runtime_mode, interaction_mode,
                                            active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json, provider_instance_id)
orchestration_v2_projection_runs           (run_id PK, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at, payload_json, provider_instance_id)
                                            UNIQUE(thread_id, ordinal)
orchestration_v2_projection_run_attempts   (attempt_id PK, thread_id, run_id, attempt_ordinal, root_node_id, provider, provider_thread_id, provider_turn_id, status, payload_json)
                                            UNIQUE(run_id, attempt_ordinal)
orchestration_v2_projection_nodes          (node_id PK, thread_id, run_id, parent_node_id, root_node_id, kind, status, provider_thread_id,
                                            provider_turn_id, runtime_request_id, checkpoint_scope_id, started_at, completed_at, payload_json)
orchestration_v2_projection_provider_sessions (provider_session_id PK, thread_id, provider, status, model, updated_at, payload_json, driver, provider_instance_id)
orchestration_v2_projection_provider_session_bindings (provider_session_id, thread_id, PK(两者))
orchestration_v2_projection_provider_threads (provider_thread_id PK, thread_id, owner_node_id, provider, provider_session_id, status,
                                            first_run_ordinal, last_run_ordinal, updated_at, payload_json, driver, provider_instance_id)
orchestration_v2_projection_provider_turns (provider_turn_id PK, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal, status,
                                            started_at, completed_at, payload_json)  UNIQUE(provider_thread_id, ordinal)
orchestration_v2_projection_runtime_requests (runtime_request_id PK, thread_id, node_id, provider_turn_id, kind, status, created_at, resolved_at, payload_json)
orchestration_v2_projection_messages       (message_id PK, thread_id, run_id, node_id, role, streaming INTEGER, created_at, updated_at, payload_json)
orchestration_v2_projection_plans          (plan_id PK, thread_id, run_id, node_id, kind, status, payload_json)
orchestration_v2_projection_turn_items     (turn_item_id PK, thread_id, run_id, node_id, provider_thread_id, provider_turn_id, parent_item_id,
                                            ordinal, type, status, updated_at, payload_json)
orchestration_v2_projection_subagents      (subagent_id PK, thread_id, run_id, parent_node_id, provider, provider_thread_id, child_thread_id, origin, status, ...)
orchestration_v2_projection_checkpoint_scopes / _checkpoints / _context_handoffs / _context_transfers
orchestration_v2_turn_item_positions       (thread_id, turn_item_id, ordinal, PK(thread_id, turn_item_id), UNIQUE(thread_id, ordinal))
orchestration_v2_projection_metadata       (projection_name PK, schema_version, last_sequence, updated_at)
```

Upsert 写法（`ProjectionStore.ts:2790`）：`INSERT ... VALUES (...) ON CONFLICT(runtime_request_id) DO UPDATE SET ...`。

### 4.7 事件裁剪（重要的“反面”设计）

`ProjectionMaintenance.ts:42 RETAINED_EVENT_HISTORY = Duration.days(1)`：投影已覆盖的旧事件约一天后删除，**投影因此不能从日志重建**（文档明说）。保留每流最新事件、`thread.created`、所有 `running` 的 run 更新等。客户端游标低于裁剪线就改走快照。

---

## 5. 重启恢复

入口：`apps/server/src/serverRuntimeStartup.ts:553` → `ProviderRuntimeRecoveryService.recover = reconcile("startup")`（`orchestration-v2/ProviderRuntimeRecoveryService.ts`）。另有 `prepareForShutdown`（优雅关闭前为可继续线程预先写 continuation effect）。

**核心事实：T3 不会“重新接上”正在运行的 provider 进程。** provider 是服务端子进程，服务重启即死。恢复策略是“**终结 + 按需续跑**”：

1. 对每个有未终结工作的线程（读 `getRuntimeRecoveryProjection`）：
   - 非终态 run（`preparing/starting/running/waiting`）→ `run.updated(status:"cancelled", completedAt=now)`；其 attempt、node、providerTurn、streaming message、running turn item 一并置 `cancelled`/`streaming:false`。消息文本：“Cancelled because the server restarted before the provider work completed.”（:279）
   - 从未开始的 run 中，用户亲手发的消息 → 恢复为 `queued` + `queueHeld: true`（用户消息不丢，留在被暂停的队列里等用户 resume）。
   - 被切断的后台任务/原生子代理记录到 `run.background-work-cancelled`，供续跑提示。
   - 一次恢复的所有事件用一个确定性的 commandId：`command:runtime-reconcile:<trigger>:<threadId>:<isoNow>`。
2. **悬空审批与提问**（:241-:270、:510-:530）：
   - `user_input` 且 `responseCapability.live` 且有完整问题文本的 → **保留 pending**，转为可“用新消息回答”（`messageRequestNodeIds`，节点不取消）。原因：“The lost provider callback cannot resume; persisted questions can be answered by a new user message in threads that accept messages.”
   - 其余 pending 请求（审批等 live 回调）→ `status: "expired"`（startup）/`"cancelled"`（shutdown），`responseCapability: { type: "not_resumable", reason: "The server restarted before this runtime request was resolved." }`。
   - `responseCapability: "message"` 的（Codex 异步提问）原样保留——“requests remain pending after a turn finishes, a provider exits, or the server restarts”（`docs/internals/providers.md`）。
3. **Outbox**：`EffectOutbox.reconcileAfterProcessLoss`（:516）：
   - `PROCESS_BOUND_EFFECT_TYPES` 中 pending/running 的 → `cancelled`（"Cancelled because the server process ended before the effect completed."）
   - `REPLAY_SAFE_...` 中 running 的 → 重新 `pending`（"Requeued after the previous server process ended."）
4. **续跑（可选，设置 `continueThreadsAfterServerUpdate`）**：`RestartContinuation.ts restartContinuationRun` 选出被切断的 run，写 outbox `provider-runtime.continue`（`effect_id = effect:restart-continuation:<runId>` 确定性去重），worker 用原生会话 ID resume（Codex `thread/resume`，Claude `resume: sessionId`）并发送固定提示：

```ts
const CONTINUE_PROMPT = "Continue where you left off. Your last turn was cut short, so a command or other action it started may have finished or may still be running. Before you repeat one that changes state, confirm it did not take effect and is not still running; if you cannot tell, say so instead of repeating it.";
const MAX_CONTINUATION_CHAIN = 3;                 // 防止连环重启无限续跑
const CONTINUATION_LOOP_WINDOW_MS = 5 * 60 * 1_000;
```

5. 委派子任务：`Orchestrator.recoverDelegatedTasks`（父子任务的完成投递靠“重放已持久化事件 + 跟随实时事件”，`subagent_result` context transfer 存在即视为已完成，幂等）。
6. 适配器级：`SessionRuntime.canResumeAfterRestart?`、capability `sessions.pendingRequestsSurviveRestart`（Codex/Claude 都是 false）。

---

## 6. 对外 API

### 6.1 框架

- 全部基于 **Effect 4（`effect@4.1.3`）自带的 `effect/http`、`effect/http-api`、`effect/rpc`**，Node 侧 `@effect/platform-node`。
- **WebSocket RPC**：契约在 `packages/contracts/src/rpc.ts`（`Rpc.make(name, { payload, success, error, stream?: true })` + `RpcGroup`），服务端 `apps/server/src/ws.ts:3593`：`RpcServer.makeProtocolWithHttpEffectWebsocket` + `RpcServer.make(ServerWsRpcGroup, ...)` + `RpcSerialization.layerJson`，挂在 `HttpRouter.add(...)` 上。方法名常量 `ORCHESTRATION_V2_WS_METHODS`（`orchestrationV2.ts:3817`）：`orchestration.dispatchCommand / subscribeThread / subscribeShell / subscribeCommandOutput / getThreadProjection / getTurnItem / launchThread / forceStopThread ...`。
- **HTTP**：`packages/contracts/src/environmentHttp.ts` 用 `HttpApiGroup.make(...).add(HttpApiEndpoint.get("threadSnapshot", "/api/orchestration/threads/:threadId", {...}))` 定义；服务端 `apps/server/src/orchestration-v2/http.ts` 用 `HttpApiBuilder.group(EnvironmentHttpApi, "orchestration", handlers)` 实现（快照、bounded 快照、history 分页、transcript）。
- 传输处理器规则（`docs/internals/effect-services.md`）：handler 只做“解码 → 调一个 service 方法 → 映射错误”，同一能力同时暴露给 WS、HTTP、MCP、CLI、定时任务。
- **Schema / OpenAPI**：契约即 Effect Schema（单一来源，客户端服务端共享 `@t3tools/contracts` 包）。仓库 catalog 里有 `@effect/openapi-generator`，`HttpApi` 天然可导出 OpenAPI，但我**没有找到**服务端暴露 OpenAPI 文档的路由（只在 `contracts/src/relay.ts` 出现 `OpenApi.` 注解）。结论：不以 OpenAPI 为对外契约，主契约是共享 TS/Effect Schema 包。
- 鉴权：每个 RPC 组有 `RpcAuthorization` 中间件（`apps/server/src/auth/RpcAuthorization.ts`），WS 通过 `/api/auth/websocket-ticket` 换票。

### 6.2 事件推送：WebSocket 流式 RPC（不是 SSE），快照 + 游标续传

`subscribeThread` 输入（`orchestrationV2.ts:4052`）：

```ts
OrchestrationV2SubscribeThreadInput = { threadId, afterSequence?, requestCompletionMarker?,
  acceptBoundedSnapshot?, acceptDeferredWork?, acceptCompactTurnItems?, acceptDedupedBodies?, acceptCompactIds? }
```

输出流元素（`:4163 OrchestrationV2ThreadStreamItem`）：

```ts
| { kind: "snapshot", snapshotSequence, projection, historyCursor?, hasMoreHistory?, ... }
| { kind: "event", sequence, event: OrchestrationV2DomainEvent }
| { kind: "synchronized" }        // 追平标记：此后都是实时
| UnknownThreadStreamEvent        // 前向兼容：旧客户端跳过未知事件
```

续传逻辑：
- 客户端记住最后 `sequence`，重连时带 `afterSequence`（`packages/client-runtime/src/state/threads.ts:1096`）。
- 服务端 `ThreadStream.ts decideThreadResume`：若 `afterSequence > highWater`，或待重放事件 > 128 条，或编码后 > 1MiB → 改发一次 `snapshot`；否则 `replay(afterSequence..highWater)` 后接实时。

```ts
export const THREAD_RESUME_MAX_REPLAY_EVENTS = 128;
export const THREAD_RESUME_MAX_REPLAY_ENCODED_BYTES = 1_048_576;
export function decideThreadResume(input) {
  if (input.afterSequence > input.highWater || input.replayEventCount > 128 || input.replayEncodedBytes > 1_048_576)
    return { mode: "snapshot" };
  return { mode: "replay", afterSequence: input.afterSequence, throughSequence: input.highWater };
}
```

- “先订阅再读高水位”避免漏事件（`EventSink.stream`，:960）：`subscription = PubSub.subscribe(...)`；`highWater = latestSequence()`；`concat(replay(≤highWater), live.filter(seq > max(highWater, afterSequence)))`。RPC 订阅用 bounded 缓冲（`LiveStreamBudget.ts`），内部 worker 用无界。
- 实时层合并：`ThreadLiveEventCoalescer.ts`（50ms 窗口合并同一 streaming message 的多次 updated）。
- 命令应答 `dispatchCommand → { sequence }`（`OrchestrationV2DispatchCommandResult`），客户端可据此判断“我的命令的效果是否已在流里”。
- 非持久化的高频输出（命令 stdout）走独立订阅 `subscribeCommandOutput`（`CommandOutputHub.ts`），帧 `{ kind: "replace"|"append", text, truncated, running }`。

---

## 7. 工程结构

- **Monorepo**：`pnpm@12.14.0` workspace（`pnpm-workspace.yaml`：`apps/*`, `packages/*`, `infra/*`, `evals`, `scripts`, `oxlint-plugin-t3code`），版本统一用 pnpm `catalog:`。任务/构建/测试/lint 用 **Vite+（`vite-plus`，命令 `vp`）**，不是 turbo；`vp test run`、`vp pack`；有远程任务缓存（`infra/task-cache`）。lint 是 oxlint + 自研规则插件（如禁止测试中 sleep/轮询：`t3code/no-wall-clock-in-tests`）。类型检查 `effect-tsgo`。
- **包划分**：
  - `apps/server`（核心：编排、持久化、provider、ws/http/mcp）、`apps/web`、`apps/desktop`（Electron）、`apps/mobile`（RN/Expo）、`apps/marketing`
  - `packages/contracts`（所有 Schema：命令/事件/实体/RPC/HTTP 契约，前后端共享）
  - `packages/provider-core`（适配器契约、IdAllocator、驱动接口）
  - `packages/provider-*`（acp、opencode、pi、cursor、grok、kiro、muse、fx…）、`packages/effect-codex-app-server`、`packages/effect-acp`
  - `packages/provider-testing`（`replayTranscript.ts`、`replayGate.ts`、`fakeCli.ts`、`TestProviderHost.ts`）
  - `packages/client-runtime`（web/mobile 共享的连接与状态逻辑：重连、游标）
  - `packages/shared`（`nodeSqliteClient`、`DrainableWorker` 等）
- **Effect 的使用**（`effect@4.1.3`，即 effect-smol / v4）：**全栈、所有层**。
  - 服务：`Context.Service` + `Layer`（依赖注入），每个模块“错误/Schema → Service tag → make → layer”（`docs/internals/effect-services.md`）。
  - Schema：契约、DB 行解码、事件前向兼容（`ForwardCompatibleUnionArray`、`withDecodingDefault`）。
  - 错误：`Schema.TaggedError` 联合类型，类型系统里可见。
  - 并发：`Semaphore`（线程锁、发布通道）、`Deferred`（审批回调）、`Queue`/`PubSub`/`Stream`（事件流、Claude 流式输入）、`Scope`（进程生命周期）、`Effect.uninterruptibleMask`（提交后必须发布）。
  - SQL：`effect/sql`；HTTP/RPC：`effect/http`、`effect/rpc`；可观测：`Effect.fn("Name")` 自动 span、OTLP。
  - 测试：`@effect/vitest`（`it.effect` 跑在 `TestClock`），`effect/Random` 可控 → 确定性 ID。
  - **好处**：类型化错误与依赖、可中断/资源安全（provider 进程随 Scope 释放）、测试时钟与随机数可替换（Replay 确定性）、天然 tracing、契约一份 Schema 多处用。
  - **代价**：Effect 4 仍较新（文件里大量 patch/override：`patches/@effect__vitest@4.1.2.patch`，OpenCode 依赖锁死 effect 版本需 override）；学习曲线陡、代码冗长（每个服务方法 `Effect.fn` + `mapError` 包装）；对 AI 辅助编码与新人不友好；运行时开销与栈追踪复杂；与生态（Promise 库）交界处要写桥接。
- **测试框架**：Vitest（经 vite-plus）+ `@effect/vitest`；浏览器测试 `*.browser.test.tsx`。规则见 `docs/internals/testing.md`：只在真实边界替身；等待异步用 `OrchestrationEffectWorkerV2.drain` 或等待具体持久化事件/`Deferred`，禁止 sleep/轮询/超时重试。
- **Replay 测试组织**（`docs/orchestration-v2/testing-strategy.md` + `apps/server/src/orchestration-v2/testkit/`）：
  - 原则：只替换 provider 传输层（进程/网络），adapter、normalizer、Orchestrator、EventSink、投影、checkpoint 策略全部跑真代码，用真实（临时/内存）SQLite。
  - 转录格式（`orchestrationV2.ts:4570`）：

```ts
ProviderReplayEntry =
  | { type: "expect_outbound", label?, frame: unknown }        // 断言我们发给 provider 的帧
  | { type: "emit_inbound",  label?, frame: unknown, afterMs? }  // 回放 provider 发来的帧
  | { type: "runtime_exit", status: "success"|"error"|"cancelled", error? };
ProviderReplayTranscript = { provider, protocol, version, scenario, metadata?, entries[] }
```

    NDJSON 第一行 `transcript_start` 头，例：`testkit/fixtures/codex_model_reroute/codex_transcript.ndjson`（Codex JSON-RPC 帧）；Claude 转录是 `query()` 的 options + 逐条 `SDKMessage`。
  - 每个场景目录：`fixtures/<scenario>/{<provider>_transcript.ndjson, input.ts, output.ts}`；`input.ts` 是步骤脚本（`{type:"message"}`, `{type:"await_run_status", targetRunIndex, status}`, `{type:"release_replay_gate", label}`…），`output.ts` 是对最终投影的断言（run 数、状态、providerTurn 用量…）。共 103 个 fixture。
  - 驱动：`testkit/OrchestratorScenario.ts`（`runOrchestratorV2Scenario`）、`ProviderReplayHarness.ts`、`ProviderReplayFixtures.ts`、`DeterministicRuntime.ts`；按 provider 的集成测试 `CodexReplayFixtures.integration.test.ts`、`ClaudeReplayFixtures.integration.test.ts`…；`replayGate` 用标签控制回放节奏以构造竞态。
  - 录制脚本：`apps/server/package.json` 的 `record:codex-replay` / `record:claude-replay` …（用真实 provider 录制，保留原始帧顺序，脱敏但保留 ID 与关联结构）。
  - 重启测试：拆掉并重建最外层 orchestrator/server layer、对同一持久化库再起（`OrchestratorReplayRecovery.integration.test.ts`），不给 adapter 加“仅测试用”的重启方法。
  - 文档列出的“首批 10 个集成测试”：simple、multi_turn、message_steering、turn_interrupt、steering_restart_fallback、subagent、subagent_checkpoint、thread_rollback、approval_request、provider_switch_return。

---

## 8. 对 OpenDots 的建议

OpenDots 特点：单用户、本地；Dot 是长期存在的**单一连续对话**；Dot 派 Agent “派完就走”（异步委派、不等待、完成后回报）。

### 8.1 最值得照抄的 5 处

1. **适配器契约的形状**（`ProviderAdapter.ts`）：`openSession()` 返回一个 SessionRuntime = `events` 统一事件流 + 一组“只发不等结果”的控制方法（`startTurn/steerTurn/interruptTurn/respondToRuntimeRequest/resumeThread/readThreadSnapshot`，返回 `void`，结果全部从事件流回来）+ 可选方法 + **分组的 capabilities 结构体** + **类型化错误联合**（尤其 `SteerUnsupported`、`InterruptTimeout`、`SessionStopped`、`ThreadInUse`）。所有 ID 由 App 先分配再传入。审批用“适配器内 Deferred + 先发 pending 事件再 await”的模式（Codex `handleServerRequest`、Claude `canUseTool` 都能套上）。Claude 首轮用 `sessionId` 预分配会话 ID、之后 `resume`，这一招对“长期存在的 Dot”尤其重要。
2. **确定性的 App ID + 原生 ID 只作 ref**（`IdAllocator.derive`、`OrchestrationV2ProviderRef{nativeId, strength}`）：`turn-item:provider:<driver>:native-item:<id>`、`run:thread:<id>:ordinal:<n>`、`node|turn-item:runtime-request:<requestId>`、`effect:restart-continuation:<runId>`、派生命令 ID `${commandId}:delivery-failed`。配合“实体快照型 `xxx.updated` 事件 + 投影 upsert”，流式增量、重放、恢复全都天然幂等。
3. **单事务 `commitCommand` + outbox + 提交后有序发布**（`EventSink.ts:766`、`EffectOutbox.ts`、`EffectWorker.ts`）：`insertIfAbsent(receipt)` → append events → apply projections → enqueue effects → upsert receipt；提交后再 notify worker、PubSub 发布，发布串行（Semaphore）。worker 的 claim SQL 保证“同一会话的效果严格按序、同时只一个 running”。把效果分成 `PROCESS_BOUND`（重启即取消）与 `REPLAY_SAFE`（重启重新排队）两类。commandId 回执去重（含拒绝回执）也一起抄；对外的 clientRequestId（如 Dot 调“派 Agent”工具）在入口映射为确定性 commandId/taskId/messageId。
4. **RuntimeRequest 的 `responseCapability`（live / message / not_resumable）+ 重启对账**（`ProviderRuntimeRecoveryService.ts`）：重启时非终态 run 统一 `cancelled`，live 审批 → `expired + not_resumable`，有完整文本的提问 → 保留并改为“用下一条消息回答”，用户未被接收的消息 → 回到暂停的队列；可选的 `provider-runtime.continue` + 固定续跑提示 + 链长上限 3。对“长期存在的 Dot”来说，这比“尝试重新接上进程”简单可靠得多。
5. **Replay 测试体系**（`testing-strategy.md`、`testkit/`、`provider-testing`）：`expect_outbound / emit_inbound / runtime_exit` 三种条目的 NDJSON 转录，只替换传输层，其余全真；`input.ts` 步骤脚本 + `output.ts` 投影断言；用录制脚本从真实 Codex/Claude 生成；测试中禁止 sleep，等待 worker drain 或具体事件。外加 `afterSequence` 游标 + “先订阅后取高水位” + 超阈值退化为快照 + `synchronized` 标记的续传协议（`ThreadStream.ts`、`EventSink.stream`）。

（第 6 名候选：`turn.terminal` 作为唯一权威的“本轮结束”，`threadDisposition: reusable|broken`；以及 `withProviderBatch` 把高频流式事件合并进一个事务、文本 50ms 合并后以累积全文写入。）

### 8.2 最不该照搬的 3 处

1. **完整的执行图与多 provider 编排模型**：AppThread / Run / RunAttempt / ExecutionNode / ProviderSession / ProviderThread / ProviderTurn / CheckpointScope / Checkpoint / ContextHandoff / ContextTransfer / Fork / MergeBack / Subagent，外加 git 隐藏 ref checkpoint、回滚、provider 中途切换、guest share、PR 结算……这是 16k 行 `Orchestrator.ts` 的根源。OpenDots 的 Dot 是单一连续对话、Agent 派完就走，建议最小实体集：`Dot(会话) / Turn(=Run，可选 attempt) / Item / RuntimeRequest / AgentTask(委派)`，ProviderSession 作为 Dot 的运行时附属。T3 的 `delegate_task` 有 `wait` 模式、完成投递 cohort、唤醒策略、子任务提问转发父线程等复杂机制，OpenDots 只需 async 委派 + 完成时向 Dot 投递一条通知消息（可借鉴其“子任务终止事件 → 幂等收尾，重启后重放也会执行”的思路）。另外 T3 的“决策器”并不是纯函数（锁内读 DB、往 Ref 里推），OpenDots 可以更干净：`decide(state, cmd) -> {events, effects}` 纯函数 + 薄的加载/提交壳。
2. **事件日志 1 天后裁剪、投影不可重建 + 大量线上兼容包袱**：`ProjectionMaintenance` 删除旧事件使投影成为唯一真相；为多版本客户端/服务器共存做的前向兼容联合、`withDecodingDefault`、wire 去重体（`*Omitted`）、ID 表压缩、bounded snapshot、history cursor、遗留 V1 导入器、事件表迁来迁去（`orchestration_v2_events` → `orchestration_events`）。单用户本地场景下数据量小，应当**永久保留事件（或归档）、保持可重建**，事件结构保持扁平（055 原始 `orchestration_v2_events` 那种列更合适），先不做 wire 优化。
3. **Effect 4 全家桶 + 自定义 WS RPC 协议**：Effect 带来的类型化错误/资源安全/测试时钟确实有价值，但对 OpenDots 这种规模，全面采用 Effect 4（还需 patch 测试框架、锁版本）会让代码量和门槛成倍增长。建议用普通 TS（Promise + 少量工具：zod/valibot 做 Schema、better-sqlite3 或 node:sqlite 同步事务、一个简单的 per-session 互斥锁），保留“错误类型化（判别联合）”和“时钟/随机数可注入”两条纪律即可。对外 API 也不必照搬“Effect RPC over WebSocket + 能力协商参数（acceptCompactIds 等）+ 多环境鉴权/票据”：本地单用户用 HTTP（命令 POST，带 commandId）+ SSE（`Last-Event-ID` = sequence，超阈值发快照）就够，契约可用共享 Schema 包或生成 OpenAPI。

### 8.3 给里程碑 1 的最小落地清单（据上整理）

- 表：`events(sequence PK AUTOINCREMENT, event_id UNIQUE, stream_id(dotId), stream_version, type, command_id, turn_id, item_id, occurred_at, payload_json)`；`command_receipts(command_id PK, stream_id, command_type, accepted_at, result_sequence, status, error)`；`outbox(effect_id PK, command_id, stream_id, effect_type, payload_json, status CHECK(...), attempt_count, available_at, lease_owner, created_at, updated_at, completed_at, last_error)`；投影表若干（索引列 + payload_json）；`item_positions(stream_id, item_id, ordinal)`；`projection_meta(name, schema_version, last_sequence)`。
- 适配器接口：`getCapabilities / openSession -> { events, ensureThread, resumeThread, startTurn, steerTurn?, interruptTurn, respondToRequest, readSnapshot? , close }`。
- 统一事件：`session.updated / turn.updated(含 usage) / item.updated(assistant_message|reasoning|tool_call|file_change|approval_request|user_input_request|compaction|error) / request.updated / turn.terminal`（+ 非持久化 `output.delta`）。
- 恢复：启动时对账（取消非终态 turn、live 审批 expired、提问改 message 回答、outbox 分类处理），可选续跑。
- 测试：先搭 Replay 转录 + 场景脚本，再写生产代码（T3 文档推荐的顺序）。

---

## 附：关键文件索引

| 主题 | 文件 |
|---|---|
| 架构总览 | `docs/internals/overview.md`, `docs/orchestration-v2/README.md` |
| 适配器契约 | `packages/provider-core/src/server/ProviderAdapter.ts`, `adapterDriver.ts`, `IdAllocator.ts` |
| 能力/实体/命令/事件 Schema | `packages/contracts/src/orchestrationV2.ts`（273-414 能力；724 Run；795 Node；1275 RuntimeRequest；1703 TurnItem；1978 DomainEvent；3074 Command；3817 WS 方法；4052 订阅；4163 流元素；4570 Replay） |
| RPC/HTTP 契约 | `packages/contracts/src/rpc.ts`, `packages/contracts/src/environmentHttp.ts` |
| 决策/分发 | `apps/server/src/orchestration-v2/Orchestrator.ts`（14815 dispatchOnce；15290 dispatchWithReceiptEffect；15557 dispatchWithReceipt 锁） |
| 纯决策器 | `GuestShareDecider.ts`, `CommandPolicy.ts`, `ThreadDeletion.ts`, `RestartContinuation.ts` |
| 事务提交/发布 | `EventSink.ts`（82 接口；316 commitThenPublishNow；766 commitCommand） |
| 事件存储 | `EventStore.ts`, `apps/server/src/persistence/OrchestrationEventStore.ts` |
| 投影 | `ProjectionStore.ts`（886 applyToProjection；2790 upsert 示例）, `ProjectionMaintenance.ts` |
| Outbox/Worker | `EffectOutbox.ts`, `EffectWorker.ts` |
| Provider 事件入库 | `ProviderEventIngestor.ts`, `RunExecutionService.ts`, `ProviderSessionManager.ts`, `Adapters/ProviderTextDeltaCoalescer.ts`, `ThreadLiveEventCoalescer.ts` |
| 审批/提问 | `RuntimeRequestService.ts`, `Adapters/CodexAdapterV2.ts:5776`, `Adapters/ClaudeAdapterV2.ts:11826` |
| 重启恢复 | `ProviderRuntimeRecoveryService.ts`, `RestartContinuation.ts`, `RestartBackgroundNote.ts`, `apps/server/src/serverRuntimeStartup.ts` |
| 订阅/续传 | `ThreadStream.ts`, `apps/server/src/ws.ts:895`, `LiveStreamBudget.ts`, `packages/client-runtime/src/state/threads.ts` |
| 迁移 | `apps/server/src/persistence/Migrations.ts`, `Migrations/001_*.ts`, `002_*.ts`, `055_OrchestrationV2.ts`, `Migrations/OrchestrationV2/*.ts`, `persistence/Sqlite.ts`, `packages/shared/src/nodeSqliteClient.ts` |
| MCP 委派/clientRequestId | `docs/orchestration-v2/orchestrator-mcp-server.md`, `apps/server/src/mcp/OrchestratorMcpService.ts:704` |
| 测试 | `docs/orchestration-v2/testing-strategy.md`, `docs/internals/testing.md`, `apps/server/src/orchestration-v2/testkit/*`, `packages/provider-testing/src/*` |
| Effect 规范 | `docs/internals/effect-services.md` |
