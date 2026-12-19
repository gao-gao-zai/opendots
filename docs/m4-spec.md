# OpenDots 里程碑 4 细化设计

草案 v0.2，2026-11-18（v0.1 经一轮对抗审查后修订）。在 [m1-spec.md](./m1-spec.md) v0.4、[m2-spec.md](./m2-spec.md) v0.2、[m3-spec.md](./m3-spec.md) v0.1 和已经写完的里程碑 3 代码（main `334143e2397b`）之上，只写增量。最后一节列了要你拍板的问题，每题附推荐，已经按推荐记为 D-256 起的决定（decisions.md 第二十九节）；修订或补充已有决定的，标"待你确认"。

[design.md](./design.md) 讲"做什么、为什么"，前三份 spec 讲前三个里程碑怎么做，本文讲第 4 步"接入更多智能体"在它们上面加什么。冲突时以 design.md 为准。技术验证的结论在 [spikes/acp.md](./spikes/acp.md) 和 [spikes/claude-agent-sdk.md](./spikes/claude-agent-sdk.md)；本文引用时写"（acp 验证）""（claude 验证）"。

开发流程照 handoff.md 5.1（D-255）：第 14 节给每一块标风险等级、列文件归属，第 15 节是整体审查用的不变量清单。

---

## 1. 范围

### 1.1 里程碑 4 要做的

照 design.md 第 14 节第 4 步：

1. **外部智能体条目**（第 2 节）：每个能派 Agent 的外部智能体是一个条目，有名字、种类、启用开关、认证、默认模型、版本状态。内置三条：Codex、Claude、DeepSeek Harness；其他 ACP 智能体从官方注册表添加，或者填一条本地命令（D-36、D-111）。每个条目一个账号，额度受限按条目算。
2. **通用 ACP 适配器** `packages/adapter-acp`（第 4 节）：用官方的 `@agentclientprotocol/sdk`，只用稳定的 v1 接口。DeepSeek Harness 走它。
3. **Claude 独立进程** `packages/claude-runner`（MIT，第 5 节）和核心这边的适配器 `packages/adapter-claude`：独立进程在里面引入官方 Claude Agent SDK，通过标准输入输出上的 JSON-RPC 和核心通信，协议就是 OpenDots 的 Agent 接入接口（D-39、D-108）。SDK 不随仓库、不随安装包，第一次启用时由你点一下，装到数据目录（D-115）。
4. **统一权限映射**（第 3 节）：D-46 的四档加上"只读"，定出各家的映射和"降到更严一档"的规则，Dot 的权限上限、派活的预设、审批卡片都改用统一档位（D-141 留到这一步的部分）。
5. **能力兜底真正生效**（第 6 节）：编排层按适配器声明的能力处理插话、恢复会话、汇报方式、用量上报。现在这些都照 Codex 写死，能力声明从来没被读过。
6. **版本检测**（第 7 节）：每个条目检测版本，低于或高于测试过的版本给出提示（D-53、D-142），网页上集中显示，可以手动重新检测。
7. **Dot 这边**（第 8 节）：`agent_spawn` 加一个参数选外部智能体；`capabilities` 列出所有条目的状态、模型、支持的档位和能力差异；工具集第 4 版。
8. 对应的 API 和网页（第 11 节）、命令、事件和表（第 13 节），场景测试从 90 号起（第 12 节）。

### 1.2 不做的，以及临时怎么处理

| 不做的功能 | 属于哪一步 | 里程碑 4 里怎么处理 |
| --- | --- | --- |
| Dot 跑在 Codex 或 Claude 上（design 4.1 第二种大脑，含 4.6 规则 4、5 的两层兜底） | 5 | 不做。Dot 仍然只直接调模型 API。Claude 独立进程的协议按"以后也能承载 Dot"来定（会话预分配编号、恢复、主动压缩），但本里程碑只给 Agent 用 |
| ACP 智能体承载 Dot | 永远不做 | D-19：ACP v1 不支持中途插话 |
| 外部智能体自动升级 | 第一版之后 | D-53：只检测、只提示 |
| 代你登录 Claude 订阅 | 永远不做 | D-149：OpenDots 从不代办登录，也不保存 claude.ai 的凭据。用订阅时，你自己在一个专用配置目录里登录（第 5.6 节） |
| ACP v2 草案接口 | 等它稳定 | 只用 v1。SDK 的 v2 接口不碰（design 15） |
| 同一个 Agent 中途换外部智能体 | 不做 | T3 Code 有，OpenDots 用不到：换智能体就新派一个 Agent |
| 预算、花费上限 | 5 | Claude 的结果消息带花费，本里程碑只记录、显示，不设上限 |
| 每个 Dot 只能用哪些外部智能体 | 待定 | 不做限制：所有启用的条目所有 Dot 都能用，权限上限照旧限制（第 16 节第 12 题） |
| Windows、macOS 实机验证新接入的智能体 | 实机验证 | 进程树、沙箱的 Windows 部分沿用 Codex 的做法；Claude 和 dsh 在 Windows 上的行为只在 Linux 上测过，网页和文档注明 |

---

## 2. 外部智能体条目

### 2.1 为什么要一个新实体

现在整个后台只有一个 Codex 适配器：`app.ts` 建一个 `AgentDriver` 交给 `AgentSupervisor`；`Agent.driver`、`Account.driver` 是字面量 `"codex"`；系统状态里只有 `system.codex` 一块；Dot 看到的模型列表只有 Codex 的。里程碑 4 要同时接几家，而且同一家可能接几次（比如两个 Claude 账号，或者两条不同参数的 ACP 命令）。所以把"一家外部智能体 + 一套认证"做成一个条目，Agent 记下自己用的是哪个条目。

T3 Code 的"provider instance"是同一个意思。账号和条目一对一：一个条目就是一个账号，额度受限、用量快照按条目记，不再有全局唯一的 `acc:codex:default`（它变成 Codex 条目的账号，编号不变）。

### 2.2 实体 `AgentRuntime`

| 字段 | 说明 |
| --- | --- |
| `id` | 内置的用确定性编号：`rt:codex`、`rt:claude`、`rt:acp:deepseek-harness`；你加的用 `rt_<uuidv7>` |
| `kind` | `codex` / `claude` / `acp` |
| `name` | 显示名，也是 Dot 在 `agent_spawn` 里填的名字。全局唯一，只能用字母、数字、`-`、中文（第 8.1 节） |
| `source` | `builtin` / `registry` / `local` |
| `enabled` | 关掉以后 Dot 看不到、派不了新的。已经派出的 Agent 不受影响：照常跑完、能收消息，需要时照样开会话、恢复会话（第 2.5 节） |
| `accountId` | 由 contracts 里的 `accountIdFor(条目编号)` 算：`rt:codex` → `acc:codex:default`（不变）；其他 `rt:<其余>` → `acc:<其余>`，比如 `rt:claude` → `acc:claude`；你加的 `rt_<uuidv7>` → `acc:rt_<uuidv7>` |
| `defaultModel` | 为空用这家自己的默认 |
| `launch` | 只有 `acp` 有：`command`、`args`、`env`（不含密钥的环境变量）、`secretEnv`（环境变量名 → 密钥库里的密钥名）。注册表来的另记 `registryId`、`registryVersion`。另有 `levels`：按档位填的模式编号、额外环境变量、额外参数（第 3.7 节）；内置 dsh 的由平台按第 3.2 节生成 |
| `modelApi` | `claude` 和 `acp` 有：`upstreamUrl`（上游模型接口地址）、`secretName`（密钥库里的密钥名）、`useProxy`（默认开，第 9.2 节）。订阅登录的 Claude 条目没有 |
| `claude` | 只有 `claude` 有：认证方式（第 5.6 节）、`configDir`、`executable`（`claude` 程序的路径，为空在 PATH 里找。V 验收修复，m6-spec v1.0：Windows 上 PATH 里只认 `claude.exe`，变量名不分大小写；为空、SDK 自带的 `claude` 也没装上、PATH 里只有 npm 装的 `claude.cmd` 或 `.bat` 时，检测报错，说明请在这里填 `claude.exe` 的路径或重新安装 SDK，不再报笼统的"找不到 claude 程序"，和 D-329 对 `codex.cmd` 的做法一样）。认证方式只能在没有未归档的 Agent 用这个条目时改，因为它决定 Agent 的配置目录（第 5.3 节） |
| `status` | 最近一次检测的结果（第 7 节）：`state`（`ready` / `not_installed` / `needs_auth` / `error` / `unknown`）、`version`、`versionMessage`、`models`、`efforts`（可选的思考强度）、`supportedLevels`、`capabilities`（第 6.1 节）、`message`、`probedAt` |
| `createdAt`、`updatedAt` | |

Codex 条目的配置仍然存在 `settings.codex`（可执行文件、`CODEX_HOME`、默认模型、Windows 沙箱），不搬，免得动现有的设置和迁移；`rt:codex` 这个条目只记启用开关、名字和检测结果，配置从设置里读。

### 2.3 内置条目和你加的条目

- **Codex**：一直存在，可以停用，不能删。
- **Claude**：一直存在，默认停用。第一次启用要先装 SDK（第 5.5 节）、选认证方式。可以再加几个 Claude 条目，用不同的密钥或配置目录（多账号，D-39 第 3 点）。
- **DeepSeek Harness**：内置一条 ACP 条目，命令和参数按验证结果预填（acp 验证），默认停用。启用前要选它用的 DeepSeek 密钥（第 9 节）。
- **从注册表添加**：网页上拉取 ACP 官方注册表，列出智能体，你选一个，平台按注册表里的发布方式预填命令（第 4.7 节）。拉取注册表是一次普通的网络请求，不调模型。
- **填本地命令**：命令、参数、环境变量、密钥环境变量。

你加的条目可以删，但只有在没有任何 Agent 用它时才能删，已归档的也算：已归档的 Agent 能重新打开（`agent.reopen`），重新打开后要找得到它的条目。有 Agent 用就只能停用。

### 2.4 Agent 和账号的变化

- `Agent` 加 `runtimeId`；`driver` 从字面量改成枚举 `codex | claude | acp`，派生自条目的种类，记在 Agent 上，方便按种类查询。旧事件里没有 `runtimeId` 的，投影时补 `rt:codex`。
- `Account.driver` 同样改成枚举，加 `runtimeId`。
- 额度受限（`limit.reached`）、用量快照（`account.updated`）按 Agent 所在条目的账号记。排队原因 `account_limited` 只挡同一个条目的 Agent。
- 并发名额 `maxConcurrentAgents` 仍然是全局的，不按条目分（第 16 节第 11 题）。
- 现在写死默认账号的地方都要改成按 Agent 的条目取账号：`core/src/handlers/agent.ts` 的 `newAgentRecord`、`helpers.ts` 的 `ensureAccount`、`ingest.ts` 处理 `limit.reached` 和 `account.updated` 的地方、`lifecycle.ts` 的 `enterLimited`、`schedule.ts` 的排队判断。漏掉一处，Claude 的额度错误就会把所有 Codex Agent 也挡住。

### 2.5 适配器注册表

`app.ts` 不再只建一个驱动，改成一个按条目取驱动的注册表：

```ts
interface DriverRegistry {
  /** 按条目取驱动。条目停用时照样给：停用只挡新派的 Agent，已经派出的要开会话、恢复会话时不能失败。条目不存在时抛错，由执行器按"配置不可用"处理（第 2.3 节保证有 Agent 用的条目删不掉）。 */
  driverFor(runtimeId: string): AgentDriver;
  /** 条目的配置变了（启用、改命令、换密钥）时重建这个条目的驱动；已经打开的会话不受影响，下次开会话时用新的。 */
  reload(runtime: AgentRuntime): void;
}
```

`AgentSupervisor` 打开会话时按 Agent 的 `runtimeId` 取驱动。测试用的 `createDriver` 注入点改成按种类注入（`createDrivers: { codex?, claude?, acp? }`），testkit 的 `Scenario` 跟着改（第 12.1 节）。

`AgentDriver.kind` 从 `"codex"` 改成 `"codex" | "claude" | "acp"`。条目编号和统一事件里的编号前缀一起改：`itm:<kind>:<agentId>:<原生编号>`、`req:<kind>:<agentId>:<代次>:<原生编号>`，Codex 的不变。 ACP 的原生编号只在一个会话里唯一，分片没有 `messageId` 时还是适配器自己编的，所以 ACP 的条目编号带上会话编号的前 8 位：`itm:acp:<agentId>:<会话>:<原生编号>`。第 6.2 节开新会话接续以后，不会和以前的条目撞号。

---

## 3. 统一权限

### 3.1 四档加联网开关

| 档位 | 编号 | 不经任何人批准，Agent 能做的 |
| --- | --- | --- |
| 只读 | `read_only` | 读文件，跑不改东西的命令 |
| 每步审批 | `ask` | 和只读一样；写文件、跑会改东西的命令，每一步都进你的收件箱 |
| 工作区可写 | `workspace_write` | 在工作区和自己的临时目录里写文件、跑命令；越出这个范围的进你的收件箱 |
| 完全访问 | `full_access` | 什么都不问 |

从严到宽就是表里的顺序，比较的是"不经批准能做到什么"。D-46 原来的四档是每步审批、自动接受编辑、自动、完全访问，D-141 指出四档在 Codex 上排不出先后。现在的改法（第 16 节第 1 题）：

- "自动接受编辑"和"自动"并成"工作区可写"。
- Claude 的 `auto` 模式不提供。它靠 Anthropic 的分类器判断，离线时直接拒绝，真模型下也没测过（claude 验证 4.2）。
- 加上 D-141 已经有的"只读"。

"联网"仍然是单独的开关（D-141）。

编号沿用现在的三个预设，只新加 `ask`，所以老事件、老会话里的取值意思不变（第 3.6 节）。

### 3.2 各家怎么对应

| 档位 | Codex | Claude | DeepSeek Harness（dsh） |
| --- | --- | --- | --- |
| 只读 | 不变：只读的权限配置，审批策略 `never` | `default` 模式，`disallowedTools` 加 Edit、Write、NotebookEdit；canUseTool 自动拒绝 Bash，工作区外的读按 3.3 处理 | `DSH_PERMISSION_MODE=read-only`，配置里审批策略 `never` |
| 每步审批 | 不支持，降为只读 | `default` 模式，canUseTool 收到的都进收件箱（读除外，见 3.3） | 不支持，降为只读：dsh 的文件写、MCP、网页工具从不请求权限（acp 验证 4.4） |
| 工作区可写 | 不变：权限配置 `opendots`，审批策略 `on-request` | `acceptEdits` 模式，`additionalDirectories` 加上私有临时目录。CLI 只自动执行工作区里的编辑和文件类命令（`mkdir`、`rm`、`sed -i`、重定向）；`npm test`、`python3` 这类命令都要批准，所以跑命令时接近每步审批（claude 验证 4.2） | `workspace-write`，审批策略 `ask` |
| 完全访问 | 不变：`danger-full-access` | `bypassPermissions` 加 `allowDangerouslySkipPermissions`；平台以 root 运行时另设 `IS_SANDBOX=1`，不然 CLI 拒绝启动（claude 验证 4.2） | `danger-full-access` |
| 联网开关关着 | 沙箱断网 | `disallowedTools` 加 WebFetch、WebSearch；命令联网挡不住 | 挡不住 |

Claude 的 `plan`、`dontAsk`、`auto` 都不用。`plan` 下宿主允许的写会真的写下去；`dontAsk` 连 AskUserQuestion 也拒绝（claude 验证 4.2）。

Claude 的工作区可写跑命令时接近每步审批。嫌卡片太多，可以用"本会话都允许"（第 5.7 节），或者派完全访问。

**同一档在不同家的约束强度不一样。** 第 8.2 节的 `capabilities` 和网页上，都要按下表写明：

| 种类 | 写的范围 | 断网 | 拒绝读取 |
| --- | --- | --- | --- |
| Codex 只读、工作区可写 | 系统沙箱 | 系统沙箱 | 能（D-162） |
| Codex 完全访问 | 不限 | 不限 | 不能 |
| Claude 只读、每步审批、工作区可写 | 靠 Claude 自己的权限规则，没有系统隔离：一条命令一旦被允许，就能写任何地方、能联网（claude 验证 7.4） | 不能：只挡得住网页工具 | 不能：只拦得住经过 canUseTool 的 Read（第 3.3 节）；CLI 认定为"工作区内只读"的命令（`cat`、`grep -r`）不经过 canUseTool，仓库里的符号链接能指到工作区外 |
| Claude 完全访问 | 不限 | 不限 | 不能 |
| dsh 只读、工作区可写 | 系统沙箱（bwrap，没有时 Landlock） | 不能 | 不能（acp 验证 4.4） |
| dsh 完全访问 | 不限 | 不限 | 不能 |
| 其他 ACP | 第 3.7 节 | 第 3.7 节 | 不能 |

### 3.3 Claude 的 canUseTool 怎么答

canUseTool 的自动应答只用来实现档位本身，不替你批准越档的操作（第 15 节第 7 条）：

- **读：** CLI 里只有 Read，没有 Glob、Grep 工具（claude 验证 4.1）。Read 的路径先解析成真实路径，再处理：
  - 在拒绝读取清单（第 9.4 节）里的，自动拒绝。Agent 自己的私有临时目录除外。
  - 不在清单里的，在只读、每步审批、工作区可写三档下都自动允许（第 16 节第 18 题）。这和 Codex 一致：Codex 这三档也能读工作区外、清单以外的文件。
  - 工作区外的搜索只能走 Bash 的 `grep`、`find`：只读档位自动拒绝，其他档位进收件箱。
- **只读档位的其他工具：** Bash 等自动拒绝，回给模型的说明是"只读档位不能执行命令，需要的话在汇报里写明"。
- **联网开关关着时：** WebFetch、WebSearch 不在工具列表里。
- **AskUserQuestion：** 不管档位，都转成提问（第 5.7 节）。
- **其他请求：** 一律转成 `agent_approval`，进你的收件箱。

### 3.4 降档

条目不支持请求的档位时，用它支持的、比请求的更严的最宽一档。决策函数在派活结果里写"实际用的是 X"。没有更严的可用，就拒绝派活。

- 决策函数从不往宽里降。
- Agent 上另记 `effectiveNetwork`：联网开关打开，或者条目在这一档关不住网（第 3.2 节的表），就是 true。代理环境变量、网页上的联网标记、批准卡片、项目检查的默认值都看它，不看联网开关（第 15 节第 5 条）。
- 各条目支持哪几档，记在条目的检测结果 `supportedLevels` 里（第 2.2 节）。内置三家按 3.2 节，其他 ACP 按 3.7 节。

### 3.5 派活什么时候要你批准（D-135 第 3 点的推广）

D-135 第 3 点原来是：派"完全访问"或"联网"的 Agent，要你批准。它防的是 Dot 被注入后，在权限上限之内派一个能把东西带出去的 Agent。现在改成：**派出的 Agent 不经批准就能联网，或者能读到你所有的文件，就要你批准。**

按第 3.2 节的约束强度表，只有 Codex 的只读、工作区可写，联网开关关着时，**不用**你批准。其余组合都要批准：

- 任何条目的完全访问；
- 联网开关打开的；
- dsh 的所有档位：读不受限，网络也不受限，能读出 `~/.ssh` 再发出去；
- Claude 的所有档位。CLI 会自己放行一部分命令，不经过 canUseTool：
  - 工作区内的"只读"命令，`cat` 能顺着仓库里的符号链接读到工作区外；
  - 工作区可写档位下的文件类命令；
  - 你点过"本会话都允许"的规则。

  `git status` 会读仓库配置，能不能被借道执行任意命令也没测过（claude 验证 7.4）。验证结论就是"Claude Agent 只要能跑命令，就按能联网、能读到你所有的文件对待"。
- 其他 ACP 条目的所有档位。

批准卡片写出条目、档位、实际的约束强度，以及为什么要批准，比如"DeepSeek Harness 关不住网，也挡不住读文件"。每次派活都要批准，不做"启用条目时批准一次"（第 16 节第 3 题）。

等 Claude 的沙箱在别的系统上验证过（claude 验证第 8 节第 10 题），再考虑放宽。

### 3.6 Dot 的权限上限和老数据

- **权限上限：** `permissionCeiling` 的取值换成四档，比较时用统一的从严到宽顺序。
- **老数据：** 现有的三个值意思不变，老事件不用换算。新的 `ask` 只在工具集第 4 版和网页上出现。
- **项目检查：** 检查的权限仍按 Agent 的档位换算（第 10 节）：
  - `ask` 按工作区可写算。检查命令本来就是你批准过的。
  - 其他三档照现在的规则。

### 3.7 其他 ACP 条目

OpenDots 管不了注册表来的、本地命令的 ACP 智能体的沙箱。它们怎么约束自己，只有它们自己知道，所以：

- 默认只支持"完全访问"，派活要你批准。
- 你可以在条目上按档位填一个模式编号（智能体声明了 `modes` 的，开会话后用 `session/set_mode` 切过去），或者按档位填额外的环境变量、命令参数。填了的档位才算支持。网页和 `capabilities` 标"由智能体自己实现，OpenDots 没验证"。
- 不管填了什么，派活都要你批准（3.5 节）。
- 第 16 节第 4 题。

---

## 4. 通用 ACP 适配器 `packages/adapter-acp`

依据 [spikes/acp.md](./spikes/acp.md)（SDK 2.7.0、dsh 0.2.2-rc.1，没调模型）。

### 4.1 连接

- 用 `@agentclientprotocol/sdk` 2.7.0（Apache-2.0，锁定版本），只从包根 `.` 导入，也就是只用稳定的 v1。2.x 已经没有 1.x 的 `ClientSideConnection`，写法是 `acp.client({name}).onRequest(...).onNotification(...).connect(acp.ndJsonStream(写, 读))`，请求用 `conn.agent.request(acp.methods.agent.<方法>, 参数)`（acp 验证 3.1）。
- `initialize` 里声明：`protocolVersion: 1`；不提供 `fs` 和 `terminal` 能力（文件和命令由智能体自己做，OpenDots 不替它读写）；声明 `session.notices`、`session.compaction`，收到就转成条目。回来的 `protocolVersion` 不是 1 的，条目标为不可用。
- **`session/update` 自己串行排队。** SDK 不等上一个处理完就调下一个，实测同时 4～6 个（acp 验证 3.1）。适配器收到通知只入队，一个循环按到达顺序处理，保证同一条消息的分片按顺序落库。
- SDK 会把认不出的 `session/update` 变体直接丢掉，只在 stderr 打一行。适配器把 stderr 接到 Agent 的日志里，网页上能看到"有 N 条更新没认出来"（计数，不入库）。

### 4.2 进程和目录

- 每代 Agent 进程一个智能体进程，照 Codex 的做法由进程管理器启动、整棵管住（m1-spec 4.5）。权限模式在 dsh 那里是进程级的（acp 验证 4.4），换档位就是换进程再恢复会话。
- **启动目录**是 OpenDots 给这个 Agent 建的空目录 `<数据目录>/agents/<名字>/launch`，不是工作区：dsh 会读启动目录下的 `.env`（acp 验证 5.1）。工作区通过 `session/new` 的 `cwd` 传，必须是绝对路径。
- **HOME 用真的**，和 Codex 一样（D-134 的白名单里有 HOME）。改到空目录的话，rustup、cargo、Go 的模块缓存、`~/.gitconfig`、`~/.npmrc` 里的私有源都会失效，Agent 里构建失败，项目检查（用真的 HOME）却能过。
- **智能体自己的状态目录**按 Agent 分开：`<数据目录>/agents/<名字>/home`，dsh 的 `DSH_HOME`、`DSH_AGENTS_HOME` 都指到这里。会话文件存在里面，同一个 Agent 换代以后照样能恢复；不同 Agent 之间互不可见。归档时删掉，和私有临时目录一起（D-170）。`<名字>` 照 D-170 取 Agent 编号 sha256 的前 12 个十六进制字符。
- 已归档的 Agent 重新打开时，会话文件已经没了：核心清掉 `nativeThreadId`，走第 6.2 节的接续说明开新会话。
- **dsh 不设私有临时目录**（第 16 节第 19 题，修订 D-170）。dsh 的 bwrap 只把工作区挂成可写，再给每条命令一个 tmpfs 的 `/tmp`；私有临时目录在 `--ro-bind / /` 里是只读的，设了反而让 `mktemp`、npm、pytest 写不了。dsh 进程自己解插件用真正的 `/tmp`；完全访问时命令也用真正的 `/tmp`，和 Codex 的完全访问一样。
- **环境变量按白名单从零拼**（照 D-134），再加上条目的 `launch.env` 和第 9 节的代理令牌。父进程里的 `*_API_KEY`、代理变量、`ANTHROPIC_*` 一律不带。

### 4.3 会话

| 操作 | ACP | 说明 |
| --- | --- | --- |
| 新开 | `session/new {cwd, mcpServers}` | `mcpServers` 放汇报服务：`{type:"http", name:"opendots", url, headers:[{name:"Authorization", value:"Bearer <令牌>"}]}`。智能体不支持 HTTP MCP（`mcpCapabilities.http` 不为 true）时不放，汇报退回"按格式写最后一条回复"（design 5.3）。返回的 `sessionId` 记为 `nativeThreadId` |
| 选模型、思考强度 | `session/set_config_option` | 从 `configOptions` 里找 category 为 `model` 和 `thought_level` 的项。dsh 的模型值是 JSON 字符串，适配器把选项的显示名和值一一对应，Dot 和网页只看显示名 |
| 恢复 | 有 `sessionCapabilities.resume` 用 `session/resume`；没有但有 `loadSession` 用 `session/load`，回放的更新在 `load` 返回前一律丢掉；都没有就是不能恢复（第 6.2 节） | `cwd` 必须和原来一样；汇报服务每代一个新令牌，每次都重传 |
| 关闭 | 有 `sessionCapabilities.close` 用 `session/close`，然后关标准输入 | 进程由进程管理器结束 |

**以 OpenDots 自己记的 `sessionId` 为准。** 失败的 `session/new` 在 dsh 里也会留下能恢复的空会话（acp 验证 4.2），所以从不靠 `session/list` 判断哪些会话有效。`session/new` 失败统一回 `-32603`，分不出"汇报服务连不上"和"令牌错"，适配器在开会话前先自己连一次汇报服务。

### 4.4 轮次

- `startTurn` 发 `session/prompt`，不等结果就返回；prompt 的结果到了再发 `turn.terminal`。
- ACP v1 同一会话同时只有一个 prompt，没有中途插话（acp 验证 3.2）：能力 `steering: "none"`，`steer()` 一律返回 `not_steerable`，消息照 D-121 排到这一轮结束再作为新一轮发出。第 6.1 节让决策函数在能力为 `none` 时直接排队，不再发一次注定失败的插话。
- `interrupt` 发 `session/cancel`。按协议，客户端取消后要用 `cancelled` 回答所有还挂着的权限请求；智能体发完剩下的更新，再以 `stopReason: "cancelled"` 回答 prompt（acp 验证 3.2）。
- 平台附加的要求（汇报要求等）：
  - 智能体声明了 `sessionCapabilities.systemPrompt` 的，用它的 append 模式传。
  - dsh 没声明，写进这个 Agent 的 `$DSH_HOME/AGENTS.md`。dsh 把它当用户级指令读，dsh 自己压缩以后也还在（acp 验证 7.4）。真实验收时确认它真的进了上下文；没进的话，改成拼在第一条 prompt 末尾。
  - 其他没声明的，照 design 5.3 拼在任务简报末尾，也就是第一条 prompt 的末尾。
  - dsh 还会读工作区的 `AGENTS.md`、`CLAUDE.md` 和 `.dsh/skills`、`.agents/skills`，和 Codex 读 `AGENTS.md` 一样，是工作区内容能影响 Agent 的一条路。按已知风险处理，第 3.5 节已经要求每次批准。

### 4.5 事件映射

| ACP | OpenDots | 说明 |
| --- | --- | --- |
| 发出 prompt | `turn.updated` 进行中 | |
| prompt 返回 `end_turn` | `turn.terminal` completed | |
| `cancelled` | `turn.terminal` interrupted | |
| `max_tokens`、`max_turn_requests` | completed，外加一个 `notice` 条目 | 轮次正常结束但被截断 |
| `refusal` | failed，`kind: other` | |
| prompt 返回 JSON-RPC 错误 | failed；`kind` 按错误文本判断 `usage_limit`、`context`，判断不出是 `other` | dsh 是 `-32603`，`data.details` 为 `turn failed: <原因>`。文本规则放在每个条目的"错误识别"表里，内置 dsh 的规则在真实验收时补齐 |
| `agent_message_chunk` | `assistant_message` 条目，按 `messageId` 聚合；同时推 `assistant_text` 增量 | 没有 `messageId` 时，连续的同类分片聚成一条 |
| `agent_thought_chunk` | `reasoning` 条目，推 `reasoning` 增量 | |
| `tool_call`、`tool_call_update` | 按 `toolCallId` 合成一个条目 | 类型见下 |
| `session/request_permission` | `request.updated`，`agent_approval` | 见 4.6 |
| `usage_update` | `usage.updated`：`contextTokens` 取 `used`，`window` 取 `size`，`isEstimate: true` | `reportsContextUsage` 加一个取值 `"estimated"` |
| `notice` | `notice` 条目 | |
| `compaction_update`、`compaction_summary_chunk` | `compaction` 条目 | |
| `plan`、`available_commands_update`、`current_mode_update`、`config_option_update`、`session_info_update` | 不出条目；`config_option_update` 更新会话的模型显示 | |

工具调用条目的类型：按 `kind` 定（execute → `command`，`command` 取 `rawInput.command`；edit、delete、move → `file_change`，文件取 `locations` 或 `diff.path`；名字是 `mcp__<服务>__<工具>` 的 → `tool_call`，带 `tool`；其他 → `tool_call`）。dsh 的 `kind` 永远是 `other`，所以每个条目可以带一张"按工具名映射"的表，内置 dsh 的是：`bash` → command，`write`、`edit`、`apply_patch` → file_change（acp 验证 4.3）。`rawInput` 的字段名等真实一轮确认（acp 验证第 8 节第 4 题），对不上时退回 `tool_call`，内容照样完整显示。

ACP 没有额度消息，ACP 条目不发 `account.updated`；`limit.reached` 只在错误文本被认作额度用尽时发。

### 4.6 权限请求

- `session/request_permission` 转成 `DriverRequest`：`kind: "agent_approval"`，`options` 是 `{id: optionId, label: name}`，`itemNativeId` 取 `toolCallId`。dsh 的请求只带 `toolCallId`、没有标题（acp 验证 4.4），适配器从已经收到的同编号工具调用里补全标题和命令；补不到就写"智能体请求更高的权限"，附原始参数。
- 回复：`respond({decision})` 对应 `{outcome: {outcome: "selected", optionId}}`。轮次被中断、会话关闭、进程退出时，适配器用 `cancelled` 回答所有挂着的请求，请求照 D-142 转为过期。
- 审批照 design 5.5 一律进你的收件箱，Dot 不能代批。OpenDots 不在适配器里替你自动批准任何请求（T3 Code 按档位自动批一部分，OpenDots 不这样做：档位由智能体自己的沙箱和模式实现，第 3 节）。
- 能力 `pendingRequestsSurviveRestart: false`：权限请求是进程里的 JSON-RPC 请求，进程没了就没了。

### 4.7 从注册表添加

- 注册表地址 `https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json`，格式 `{version, agents[], extensions[]}`。你在网页上点"从注册表添加"时才去拉，不定时拉。
- 每个智能体有 `distribution`，可以是 `npx {package, args}`、`uvx {package, args}`、`binary {<系统>-<架构>: {archive, sha256, cmd, args, env}}` 中的一种或几种（acp 验证第 6 节）。
- 安装方式（第 16 节第 15 题）：
  - `npx`：用附带的 npm 装到 `<数据目录>/acp/<注册表编号>/<版本>/`，锁定注册表里写的版本，`--ignore-scripts`，启动命令直接指向装好的入口。
  - `binary`：下载压缩包，有 `sha256` 就校验，解到同一个位置；没有 `sha256` 的要你在网页上确认一次。
  - `uvx`：本机有 `uv` 时，点安装按钮后用 `uv tool install <包>==<版本>` 装到同一个位置（`UV_TOOL_DIR`、`UV_TOOL_BIN_DIR`、`UV_CACHE_DIR` 都指到数据目录），启动命令指向装好的程序，启动时不再下载。没有 `uv` 就提示你自己装，或者改填本地命令。
  - dsh 依赖的 node-pty 在 macOS 上靠安装脚本恢复 `spawn-helper` 的执行权限。装的时候仍然不跑安装脚本，装完由平台自己补上执行权限。
- 安装是一次下载，要你在网页上点按钮，平台执行；不调模型。注册表来的条目默认停用，装好、检测通过后由你启用。

### 4.8 内置的 DeepSeek Harness 条目

- 它不在官方注册表里（acp 验证 4.1）。内置条目用 npm 包 `@deepseek-ai/dsh`，锁定测试过的版本，启用时和注册表的 `npx` 一样装到数据目录；本机 PATH 里已经有 `dsh` 的，也可以改用你装的。
- 启动：`dsh --profile acp --patch <OpenDots 生成的配置文件>`。配置文件放在这个 Agent 的 home 里，内容：
  - 关掉遥测插件（`session-telemetry-otel`），另设 `DSH_TELEMETRY_DISABLED=1`：dsh 的遥测默认开着，发到 deepseeksvc.com（acp 验证 4.5）。
  - 审批策略按档位（第 3 节）。
  - 关掉网页工具 `tool-web`：它直接用 DeepSeek 密钥，走不了第 9 节的代理（第 16 节第 8 题）。
  - 图片转存插件 `image-offload` 会调 `/v1/files` 下的接口。代理给这个条目放行这几条路径（第 9.2 节），真实验收时确认能用（acp 验证第 8 节第 11 题）。
- 权限模式用环境变量 `DSH_PERMISSION_MODE`（第 3 节）。
- 版本用 `dsh --version`；`initialize` 里的 `agentInfo.version` 写死成 0.0.1，不能用（acp 验证 4.1）。
- 模型列表在会话的 `configOptions` 里。检测时在一个临时目录、临时 `DSH_HOME` 里开一个会话读出来，然后连目录一起删掉（不留空会话）。冷启动约 8 秒，检测时间按这个算。
- 密钥走第 9 节的代理，dsh 拿到的是令牌，不是真密钥。

---

## 5. Claude 独立进程 `packages/claude-runner` 和适配器 `packages/adapter-claude`

依据 [spikes/claude-agent-sdk.md](./spikes/claude-agent-sdk.md)：SDK 0.3.326 和它自带的 `claude` 2.1.326，没调模型。

### 5.1 许可边界

Claude Agent SDK 和 `claude` 程序用的是 Anthropic 的商业条款，"All rights reserved"（claude 验证第 1 节），不能随仓库或安装包分发。所以：

- **`packages/claude-runner`**：MIT 许可，有自己的 `LICENSE`。它是一个单独的 Node 程序，运行时从数据目录动态 `import()` SDK。
  - `package.json` 里不写 SDK，pnpm 的锁文件里也没有。
  - 用到的 SDK 类型，自己手写一份最小的声明（`src/sdk-types.ts`），实现时照 `sdk.d.ts` 核对。
  - **不引入任何 GPL 代码**，包括 `@opendots/contracts`。它和 SDK 在同一个进程里，引了 GPL 代码，许可证边界就不干净了。所以协议类型写在它自己的 `src/protocol.ts` 里（MIT）。
  - 运行时依赖只有 Node 内置模块和动态加载的 SDK。
- **`packages/adapter-claude`**：GPL，跑在核心进程里。它 import `claude-runner/src/protocol.ts`（GPL 代码引 MIT 代码没问题），用 zod 校验 runner 发来的每条消息。
- 测试用的 SDK 也不进锁文件（第 12.3 节）。

### 5.2 安装 SDK

- 你在网页上第一次启用 Claude 时，平台提示"要安装 Claude Agent SDK（Anthropic 商业条款，链接）"。你点"安装"后，平台用 OpenDots 带的 npm 执行：
  - 安装位置：`npm install --prefix <数据目录>/claude-sdk/<SDK 版本>`。
  - 安装内容：SDK 和它的三个对等依赖（`zod`、`@anthropic-ai/sdk`、`@modelcontextprotocol/sdk`），版本锁定为测过的。
  - 参数：`--ignore-scripts --no-audit --no-fund --fetch-retries 5 --fetch-timeout 600000`。
  - 条目用你自己装的 `claude` 时，再加 `--omit=optional`，省掉 SDK 自带的 371 MB 程序（claude 验证第 1 节）。
- 安装是一次下载，不调模型。npm 的输出接到网页上；失败时显示原文，可以重试。本机经代理装包时 TLS 握手失败过，直连才成功（claude 验证第 1 节），网页上提示可以改代理设置。
- 装好以后检测一次（第 7 节）。之后的升级同样要你点按钮，平台不自动升级（D-53）。
- 第 16 节第 7 题。

### 5.3 进程

- 每代 Agent 进程起一个 runner：`node <runner 入口> --sdk <SDK 入口文件>`，由进程管理器启动、整棵管住。runner 里 SDK 起的 `claude` 是它的子进程，跟着一起结束。
- 检测（第 7 节）另起一个短命的 runner，只发 `initialize` 和 `probe`，做完就退出。
- runner 的标准输入关闭时，它关掉 query、退出。它的 stderr 接到 Agent 的日志里。
- **会话目录：**
  - 用 API 密钥认证时，`CLAUDE_CONFIG_DIR` 按 Agent 分开：`<数据目录>/agents/<名字>/claude`，和第 4.2 节 dsh 的 home 放在一起，归档时删掉。会话记录和 Claude 的自动记忆都在里面，Agent 之间互不可见。恢复会话靠它（claude 验证 4.7）。
  - 用订阅登录时，只能用条目的配置目录（第 5.6 节），同一个条目的 Agent 共用。
  - 第 16 节第 6 题。
- **HOME 用真的**（第 4.2 节）。CLI 会在 `~/.cache/claude-cli-nodejs/` 里写 MCP 日志，这是它唯一写进你 HOME 的东西（claude 验证 4.12）。
- **私有临时目录**照 D-170 给 Claude 一个，作为 `TMPDIR`，同时放进 `additionalDirectories`，让 CLI 把它当成工作区的一部分，写临时文件不用批准。
- **配置目录在派活时定下来**，记在 Agent 上（`stateDir`）。之后条目改了认证方式，已有的 Agent 也不变；所以条目的认证方式只能在没有未归档的 Agent 用它时改。
- 订阅模式下，同一个条目的 Agent 共用配置目录，也就共用 Claude 的自动记忆（`projects/<工作区>/memory`）：一个被注入的 Agent 写下的东西，以后在同一个工作区路径上的 Agent 会读到。实现时照 `sdk.d.ts` 找关掉自动记忆的设置，用 `settings` 选项传；找不到就在网页上写明这条风险。
- 已归档的 Agent 重新打开时，API 密钥模式下的配置目录已经删了：照第 4.2 节，清掉 `nativeThreadId`，走接续说明。

### 5.4 runner 和核心之间的协议

协议是标准输入输出上的 JSON-RPC 2.0，一行一条，协议版本 1，形状照 `AgentDriver` / `AgentSession`。一个 runner 只承载一个会话，所以请求里不带会话编号。

| 方向 | 方法 | 内容 |
| --- | --- | --- |
| 核心 → runner | `initialize {protocolVersion, sdkPath, executable}` | 返回 `{protocolVersion, runnerVersion, sdkVersion, cliVersion}`。`sdkVersion` 读 SDK 的 `package.json`，`cliVersion` 跑 `<claude> --version` |
| 核心 → runner | `probe {configDir, auth}` | 开一个不发消息的 query，读 `initializationResult()` / `supportedModels()` / `accountInfo()`，然后关掉。返回模型列表和认证状态。**不调模型**：用假 API 测过，探测期间一个请求都没有（第 12.3 节） |
| 核心 → runner | `session.open {...}` | 参数照 `OpenSessionInput`，档位和联网开关换成统一的，外加 `sessionId`（新开时由核心预先生成，见下）、`resume` |
| 核心 → runner | `turn.start {text, uuid}`、`turn.steer {text, uuid}`、`turn.interrupt`、`request.respond {requestId, response}`、`session.compact {instructions}`、`session.close` | 和 `AgentSession` 的方法一一对应 |
| runner → 核心 | 通知 `event`、`output`、`log` | `event` 的形状照 `AgentEvent`，`output` 照 `OutputDelta` |

**SDK 消息到统一事件的映射在 runner 里做**，用的是 claude 验证 7.2 的表。这样有两个好处：

- 核心这边只认 OpenDots 自己的协议。testkit 的假 runner 说的就是这套协议，和 SDK 版本无关。
- SDK 的消息形状只在 runner 里出现。

映射写成纯函数 `mapSdkMessage(状态, 消息) → 事件[]`，用 spike 录下的消息做夹具测试（第 12.3 节）。

**会话编号：** 新开会话的 UUID 由决策函数生成，重放时不变，放进开会话那个效果的参数里；`OpenSessionInput` 加可选字段 `sessionId`，runner 把它传给 SDK，同时它就是 `nativeThreadId`。这样进程起来之前编号就已经落库，即使第一条 `system/init` 还没到进程就没了，或者平台在开会话的效果返回前崩了，也知道该恢复哪个会话（claude 验证 4.7）。

### 5.5 query 的固定参数

照 claude 验证 7.1。这些参数一个都不能省，第 15 节第 4 条：

- **不读任何配置文件：** `settingSources: []`、`strictMcpConfig: true`。不这样，工作区里的 `.claude/settings.json` 能把模型请求连同令牌改发到别处，`.mcp.json` 里的 stdio 服务器会不经询问就启动（claude 验证 4.13）。
  - 代价是 CLI 不读工作区的 `CLAUDE.md`。平台在开发者指令里加一句"工作区里有 CLAUDE.md 的，开工前先读"。它和读仓库里任何文件一样，是 Agent 自己去读。
- **环境变量从零拼**（第 9.3 节）：
  - 基础：PATH、HOME、LANG、TMPDIR、`CLAUDE_CONFIG_DIR`。
  - 代理（第 9.2 节）：`ANTHROPIC_API_KEY=<代理令牌>`、`ANTHROPIC_BASE_URL=http://127.0.0.1:<端口>/p/<条目编号>`。订阅登录时这两个都不设。
  - 关掉对外流量：`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`、`DISABLE_TELEMETRY=1`、`DISABLE_ERROR_REPORTING=1`、`DISABLE_AUTOUPDATER=1`。
  - 标明客户端：`CLAUDE_AGENT_SDK_CLIENT_APP=opendots/<版本>`。
- **汇报服务：**
  - `mcpServers: {opendots: {type: "http", url, headers: {Authorization: "Bearer <令牌>"}, alwaysLoad: true}}`。`alwaysLoad` 让模型不用先调 ToolSearch 才能看到这个工具（claude 验证 4.8）。
  - 再加上 `mcpServersDelivery: "initialize"`、`allowedTools: ["mcp__opendots__submit_report"]`。
- **提示词：** `systemPrompt: {type: "preset", preset: "claude_code", append: <开发者指令>}`。
- **档位：** `permissionMode`、`disallowedTools`、`canUseTool` 按第 3 节。
- **工具：** `disallowedTools` 一直带上 CronCreate、CronDelete、CronList、ScheduleWakeup、Monitor、Workflow、SendMessage、ListAgents、EnterWorktree、ExitWorktree、EnterPlanMode、ExitPlanMode。前十个会在一轮之外继续动作，或者离开工作区，和 OpenDots 的进程管理、工作区管理冲突；后两个是计划模式用的，OpenDots 不用计划模式，而 ExitPlanMode 的批准会带着改模式（第 16 节第 17 题）。
- **其他：** `includePartialMessages: true`；`model`、`effort` 照 Agent 的设置。
- **会话：** 新开时传 `sessionId`（决策函数生成，第 5.4 节），恢复时传 `resume`。
- **目录：** `cwd` 是工作区，`additionalDirectories` 是私有临时目录（第 5.3 节）。
- **每次开会话都重传**权限模式、MCP、canUseTool、allowedTools、disallowedTools。恢复时这些都不保留（claude 验证 4.7）。开发者指令只在第一次生效：恢复时传新的会被忽略。
- `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB` 不开。它会把命令放进 bwrap，命令的行为变化没测过；真密钥本来就不在 Claude 进程里（第 16 节第 14 题）。

### 5.6 认证（D-149）

| 方式 | 怎么用 | 网页写明 |
| --- | --- | --- |
| API 密钥（默认） | 条目记密钥库里的密钥名。密钥只交给代理，Claude 进程拿到的是令牌（第 9.2 节） | 无 |
| 订阅登录（可选） | 条目有自己的配置目录 `<数据目录>/claude/<条目编号>/config`。网页给出一条命令，你在自己的终端里跑：`CLAUDE_CONFIG_DIR=<目录> claude`，然后 `/login`。OpenDots 不碰凭据，不读也不复制配置目录里的登录文件 | 条款风险（D-149）；Agent 执行的命令能读到这个目录里的登录凭据（Claude 挡不住读，第 3.2 节） |

检测时由 `probe` 读 `accountInfo()`：

- 用 API 密钥的，要求 `apiKeySource` 是 `ANTHROPIC_API_KEY`。
- 用订阅的，要求有 `tokenSource`。
- 不满足的，条目标为 `needs_auth`。

### 5.7 请求和提问

- **canUseTool**（AskUserQuestion 以外）→ `agent_approval`：
  - 标题取 `title` 或 `displayName`，加上命令或文件路径。
  - 选项：允许、本会话都允许、拒绝、拒绝并停止。
    - "本会话都允许"：SDK 给的 `suggestions` 只留 Bash 的 `addRules`，目的地一律改成 `session`；`addDirectories`、`setMode`、别的工具的规则都去掉。不然，加进来的目录 CLI 会自己放行读写，第 3.3 节的拒绝读取就被绕过去了。卡片上写出要加的规则原文，比如"以后这个会话里 `Bash(npm test:*)` 都不再问"；`Bash(cat:*)` 这种宽规则你也看得到。过滤完什么都不剩，就不给这个选项。
    - "拒绝并停止"是 `deny` 加 `interrupt: true`。
  - 请求挂着时 SDK 传来的 `signal` 中止了，请求照 D-142 转为过期。
  - 不设自动超时，由看门狗提醒（D-140）。
- **AskUserQuestion** → `agent_question`，照 Codex 的 `requestUserInput` 处理：
  - 只有一个问题、带选项时，直接给选项。
  - 几个问题时，按 `q0`～`q3` 编号分别回答。
  - 回答时按问题原文放进 `updatedInput.answers`，多选用 ", " 连接（claude 验证 4.9）。
  - 提问照现在的规则，交给派活的 Dot 或你。

### 5.8 映射里要定的几处

照 claude 验证 7.2 的表，另外定这几处：

- **轮次编号：** Claude 没有轮次编号。`turn.start` 推入的 user 消息用核心给的 `uuid`，它就是 `nativeTurnId`。
- **一轮的边界：** 核心的一轮从 `turn.start` 开始，到 CLI 空闲、而且我们推进去的消息都处理完了才结束。
  - runner 记下推入的每条消息的 `uuid`。`command_lifecycle` 到 `completed`，或者出现在某条 assistant、result 的 `user_message_uuids` 里，才算处理完。
  - 收到 `result` 时还有没处理完的，就不发 `turn.terminal`，等下一个 `result`。插话没赶上当前工具、压缩时插话，CLI 都会把它作为新的一轮跑（claude 验证 4.4）。这两轮在核心看来是同一轮，核心不会在 Claude 还在跑的时候做收尾：检查点提交、改动范围检查、项目检查、汇报处理（D-154 第 2 点）。
- **插话：** 用 `priority: "next"`。
  - 有进行中的轮次时推入，返回 `steered`。按上一条，它一定在这一轮里处理。
  - 没有进行中的轮次时返回 `no_active_turn`，由核心照现在的规则开新一轮。
  - 不用 `now`：它会杀掉正在跑的命令。
- **中断：** 调 `interrupt()`。
  - 返回的 `still_queued` 里还有我们的消息时，CLI 之后会拿它们开一轮。runner 看到这样的一轮开始，就再中断一次，直到队列空了，然后发 `turn.terminal` 中断。这些消息已经写进了会话记录，模型下次运行时看得到；runner 另发一个 `notice` 条目，写明"这几条插话随中断一起停下，没有被处理"。
  - 这一段照 SDK 的类型写，没测过（实测 `still_queued` 都是空的）。runner 的集成测试用假 API 覆盖。
  - 10 秒内这一轮没结束，就结束进程，按进程退出处理（claude 验证第 6 节，T3 Code 也这样做）。
- **CLI 自己开的轮次：** 除了上面两种情况，CLI 不会自己开轮次。真遇到了，runner 中断它，记一条日志，不映射成核心的轮次。
- **出错：**

  | 情况 | 处理 |
  | --- | --- |
  | `authentication_failed` | `failed {kind: other}`。订阅登录的条目直接标为 `needs_auth`；API 密钥的条目看代理记下的上游 401（第 9.2 节），因为检测不调模型，查不出密钥失效 |
  | `billing_error` | `failed {kind: usage_limit}`，加 `limit.reached` |
  | `rate_limit` | `failed {kind: usage_limit}`；订阅登录、有 `rate_limit_event` 的，带上重置时间发 `limit.reached` |
  | `prompt_too_long` | `failed {kind: context}` |

  `result` 的 subtype 是 `success` 但 `is_error: true` 的，也按失败处理（claude 验证 4.13）。
- **花费：** `usage.updated` 加一个可选字段 `costUsd`，取 result 的 `total_cost_usd`。它是会话累计、Claude 按价目表本地算的，网页上标"Claude 估算"。代理自己读到的用量另记（第 9.2 节）。本里程碑不设上限。
- **子 Agent：** `parent_tool_use_id` 不为空的消息是 Claude 子 Agent 的内部过程，不出条目，只给父工具调用条目加一行"子 Agent 进行中"。
- **压缩：** `session.compact` 推一条 `/compact <要求>`，映射照 claude 验证 7.2。本里程碑核心不会主动让 Agent 压缩，这个方法留给第 5 步承载 Dot 用，runner 的集成测试覆盖它。

### 5.9 能力值

照 claude 验证 7.3：

- **插话：** `steering: "after_tools"`，`steeringMergesMessages: true`，`interruptStopsCommands: true`，`steerDuringCompaction: true`。
- **会话：** `resumable: true`，`resumeKeepsConfig: false`，`pendingRequestsSurviveRestart: false`。
- **其他：** `canCompact` 和 `compactAcceptsInstructions` 都是 `true`，`supportsMcp: true`，`reportsContextUsage: "estimated_after_compaction"`。

### 5.10 版本

- 测过的版本：SDK 0.3.326、`claude` 2.1.326，记在 `adapter-claude` 里。
- `claude` 最低要 2.1.261，因为 `mcpServersDelivery: "initialize"` 要这个版本（claude 验证第 1 节）。低于它的，条目标为不可用。
- runner 遇到不认识的 SDK 消息类型只记日志，不报错。
- runner 的协议版本和核心不一致时，条目标为不可用，提示"重新安装"。

---

## 6. 能力兜底

现在核心和后台从来不读能力声明，处处照 Codex 写死（第 1.1 节第 5 点）。

### 6.1 能力存在哪

- **条目上：** 每个条目的检测结果里带 `capabilities`。Codex、Claude 是适配器里的常量；ACP 的由 `initialize` 的响应推出：
  - `loadSession` 或 `sessionCapabilities.resume` 决定能不能恢复；
  - `mcpCapabilities.http` 决定 `supportsMcp`；
  - 插话一律 `none`。
- **Agent 上：** 派活时把条目当时的能力抄一份到 Agent 上，决策函数只读 Agent 上的这份。这样重放时结果不变，条目重新检测也不会改变已经派出的 Agent 的处理方式。
- **老数据：** 老事件里的 Agent 没有这份能力，投影时补 Codex 的能力常量。这个常量放进 contracts，`adapter-codex` 也用它。

### 6.2 各项能力怎么兜底

| 能力 | 取值 | 核心怎么处理 |
| --- | --- | --- |
| `turns.steering` | `none` | 发给 Agent 的消息不再先试插话，直接照 D-121 排到这一轮结束，作为新一轮发出。Dot 收到的结果写"已排队：这个智能体不能中途插话" |
| `turns.steering` | `after_tools` | 照常插话。结果写"会在当前工具结束后送达" |
| `sessions.resumable` | `false` | 需要恢复会话时（进程退出后续跑、额度续跑、平台重启后），开一个新会话，开头附平台写的接续说明：原来的任务简报、最近一次汇报（没有就用最后一条回复），以及"工作区里的改动都还在"。不调模型（第 16 节第 9 题）。已归档后又重新打开的 dsh、Claude Agent，会话文件已经删了，也走这条路（第 4.2、5.3 节） |
| `reports.supportsMcp` | `false` | 汇报要求写成"按格式写最后一条回复"，附在任务简报末尾（D-40、design 5.3）。一轮结束后，平台从最后一条回复里解析汇报，规则见下 |
| `usage.reportsContextUsage` | `estimated`、`estimated_after_compaction`、`none` | 网页上的上下文占用标"约"，或者不显示。核心不管 Agent 的压缩，不受影响 |
| `turns.interruptStopsCommands` | `false` | 网页上的中断按钮旁写明"不一定停得下正在跑的命令"。中断后照现在的规则，到时间没结束就结束进程 |

**从最后一条回复解析汇报：**

- 格式是一段 `【汇报】` 开头的文字，各字段一行一个：`状态：`、`做了什么：`、`改动在哪里：`、`遗留问题：`、`需要别人决定的事：`。
- 找到这一段、状态又认得出的，算交回了汇报。
- 找不到，或者状态认不出的，算没汇报，照 D-137 自动追问。

`resumeKeepsConfig`、`pendingRequestsSurviveRestart` 只影响适配器自己：恢复时总是重传配置；进程退出时，挂着的请求照 D-155 转为过期。核心不用分支。

---

## 7. 版本检测（D-53、D-142）

### 7.1 什么时候检测

- 启动时检测所有启用的条目。
- 条目的配置改了（启用、命令、可执行文件、认证）时，只检测这一条。
- 网页上每个条目有"重新检测"按钮。
- 开会话失败、报的错像是"程序不在了"或"版本不对"时，检测一次这一条。

检测串行排队，同一个条目同时只跑一次（照现在 `probeOnce` 的做法）。检测不调模型。

### 7.2 每家怎么检测

| 种类 | 版本从哪来 | 测试过的版本 | 其他 |
| --- | --- | --- | --- |
| Codex | 不变（`codex --version`、`initialize`） | `TESTED_CODEX_VERSION` | 不变 |
| Claude | 独立进程的 `initialize` 回报三个版本：独立进程自己、SDK、`claude` 程序 | SDK 和 `claude` 各一个，记在 `adapter-claude` 里 | 认证状态、可用模型（第 5 节） |
| ACP | `initialize` 响应里的 `agentInfo`（名字、版本）和协议版本；内置的 DeepSeek Harness 改用 `dsh --version`（`agentInfo.version` 写死成 0.0.1，第 4.8 节） | 只有内置的 DeepSeek Harness 有；注册表来的、本地命令的没有 | 认证方式；协议版本不是 1 就标为不可用；能力从 `initialize` 推出（第 6.1 节） |

提示照现在 Codex 的说法：低于测试过的版本"建议升级"，高于"建议先跑一遍回放测试"。没有测试过的版本的 ACP 条目，提示"这个智能体没有在 OpenDots 里测试过"，只提示一次。同一个条目、同一个版本只发一条 `driver_version` 通知（现在按标题去重，改成按条目和版本去重）。

### 7.3 Dot 和网页看到什么

- `capabilities` 里每个条目一行：名字、种类、状态、版本提示（有的话）、模型、支持的档位、能力差异（第 8.2 节）。
- 网页的设置页把"系统和 Codex"一节改成"外部智能体"，列出所有条目和检测结果（第 11.2 节）。

---

## 8. Dot 这边

### 8.1 `agent_spawn` 加参数（工具集第 4 版）

- 新参数 `agent`（可选）：外部智能体条目的名字。不填用设置里的默认条目（新设置 `agents.defaultRuntime`，默认 `rt:codex`）。
- `preset` 的取值改成统一档位（第 3 节）。
- `model` 照旧是自由文本，按所选条目的模型列表校验：列表非空、又不在列表里的，直接拒绝并列出可选的（现在完全不校验，Dot 写错了要等 Codex 报错才知道）。
- 条目停用、状态是 `not_installed`、`needs_auth` 或 `error`、或者不支持请求的档位时，决策函数直接拒绝，说明原因。状态是 `unknown`（还没检测完）的不挡：Codex 现在派活从不看检测结果，升级后第一次启动时 `rt:codex` 是 `unknown`，挡了就是倒退。不支持的档位不自动降级到更宽的，只按第 3.4 节降到更严的，并在结果里写明"实际用的是 X"。

工具集版本 3 → 4。照 m3 的做法：老会话继续用第 3 版，新会话用第 4 版。第 3 版的 `agent_spawn` 没有 `agent` 参数，一律用 `rt:codex`，不跟设置里的默认条目走，所以第 3 版的行为不变。第 3 版的 `preset` 取值是三个老预设，编号和统一档位相同，不用换算（第 3.6 节）；第 3 版不能选 `ask`。

### 8.2 `capabilities` 的外部智能体一节

现在是 `codexLines()`，只写 Codex。改成每个条目一段：

```
外部智能体（agent_spawn 的 agent 参数填名字）：
- codex（默认）：Codex 0.169.0，可用。模型：gpt-…（默认 …）。档位：只读、每步审批（降为…）、…。能中途插话；能恢复会话。
- claude：Claude Code 2.x，可用。…能中途插话（等当前工具结束）；能恢复会话。
- deepseek-harness：DeepSeek Harness x.y，可用。…不能中途插话：发给它的消息排到这一轮结束；…
- 停用或不可用的不列出，只在末尾写一句"另有 N 个条目不可用"。
```

### 8.3 提示词

`prompt.ts` 里"派外部 Agent（Codex）去做"改成不写死某一家；默认编排指引加一句：插话要紧的活，用能中途插话的智能体。

---

## 9. 密钥、环境变量和拒绝读取

### 9.1 问题

外部智能体要拿模型 API 的密钥才能干活，而 Agent 执行的命令和这个智能体在同一个用户、同一台机器上。acp 验证第 5 节实测：dsh 自己会把名字带 KEY、TOKEN 的环境变量从命令的环境里去掉，但读文件在所有模式下都不受限，有几种情况还没有进程隔离，能读 `/proc/<dsh 进程号>/environ`；自带的 ripgrep 不进沙箱，可以当正则预言机逐字符猜出密钥。dsh 没有任何开关能让密钥不进它自己的进程。Claude 也一样：密钥放在 `ANTHROPIC_API_KEY` 里时，Bash、hooks、stdio MCP 都看得到，还能从 `/proc/<claude 进程>/environ` 读到（claude 验证第 5 节）。

所以原则是：**真密钥不交给外部智能体的进程。**

### 9.2 模型接口代理

OpenDots 起一个本机代理（Streamable HTTP 服务旁边再开一个监听，只听 127.0.0.1，端口随机，避开 fetch 规范禁用的端口）：

1. 每代 Agent 进程开会话时，平台给它发一个代理令牌，令牌绑定这个 Agent、这一代、所在条目。条目的"上游地址"和"密钥名"记在条目上（DeepSeek Harness 默认是 `https://api.deepseek.com/anthropic`，Claude 是 `https://api.anthropic.com`）。
2. 智能体的环境变量里，密钥填令牌，接口地址填代理：dsh 是 `DEEPSEEK_API_KEY=<令牌>`、`DEEPSEEK_BASE_URL=http://127.0.0.1:<端口>/p/<条目>`；Claude 是 `ANTHROPIC_API_KEY=<令牌>`、`ANTHROPIC_BASE_URL=http://127.0.0.1:<端口>/p/<条目>`（claude 验证 4.13，带路径前缀可用）。dsh 的 `DEEPSEEK_BASE_URL` 是"启动专用"变量，工作区里的 `.env` 改不了它（acp 验证 5.1）。
3. 代理收到请求：核对令牌（放在 `x-api-key` 或 `Authorization: Bearer` 里），去掉它，从密钥库取真密钥，按上游要的格式放进去，转发；查询串（Claude 带 `?beta=true`）、`anthropic-*` 头、请求体原样转发，请求体不解析、不改写（Claude 的 `messages` 里有 `role: system`，claude 验证第 5 节）；响应原样流式透传，不缓冲。令牌只能用在它绑定的条目的路径上，`/p/<别的条目>` 一律 401。
4. 只放行模型接口：Anthropic 兼容的 `POST /v1/messages`、`POST /v1/messages/count_tokens`、`GET /v1/models`；其他路径 404。条目可以多放行几条：内置的 DeepSeek Harness 放行 `/v1/files` 下的接口（第 4.8 节）。
5. 令牌在这代进程结束、Agent 停止或归档时作废。令牌即使被 Agent 读到，也只能在本机通过代理调同一个上游，没法带走真密钥。
6. 代理顺手从流式响应里读出用量（`message_start`、`message_delta` 里的 `usage`），按 Agent 记下来，网页上显示；花费上限在第 5 步做预算时再用。读不出不影响转发。
7. 代理按条目记下上游返回的 401、403。API 密钥模式的条目收到这样的错误，就标为 `needs_auth`（第 5.8 节）。

**其他 ACP 条目怎么用代理：** 要在条目上填三样：上游是 Anthropic 兼容接口、令牌放进哪个环境变量（`tokenEnv`）、接口地址放进哪个环境变量（`baseUrlEnv`）。填不出的，比如只认 OpenAI 格式的，只能关掉代理，用 `secretEnv` 直接给真密钥。

条目可以关掉代理、直接把真密钥放进环境变量（来历不明的 ACP 智能体只认自己的变量名时只能这样）。网页上写明："真密钥在这个智能体进程的环境变量里，同一用户的任何 Agent 执行的命令，都可能从 `/proc` 读到它，不只是这个 Agent 自己"。这是第 15 节第 1 条唯一的例外。

### 9.3 环境变量白名单

照 D-134 现在给 Codex 的做法：从零拼，只带 PATH、HOME（真的，第 4.2 节）、LANG、TMPDIR（私有临时目录，D-170；dsh 除外，第 4.2 节）等白名单变量，加上条目自己声明的、不含密钥的变量。联网的 Agent 照 D-162 第 4 点带上代理设置（看 `effectiveNetwork`，第 3.4 节）。不管联不联网，`NO_PROXY` 和 `no_proxy` 一律加上 `127.0.0.1,localhost,::1`：模型接口代理和汇报服务都在本机，不能经你的 HTTP 代理绕出去，令牌也不能让外面的代理看到。名字里不带 KEY、TOKEN 的凭据（比如 `GH_PAT`）dsh 不会去掉（acp 验证 5.2），所以必须是白名单，不能是黑名单。

### 9.4 拒绝读取

D-134 的拒绝读取清单（`~/.ssh`、数据目录、记忆仓库、Codex 的 `auth.json`）加上：各 Claude 条目的配置目录（订阅登录时里面有凭据）。按 Agent 分的 home、Claude 配置目录都在数据目录的 `agents/` 下，已经在清单里；每个 Agent 自己的私有临时目录除外。Claude 的 canUseTool 另外拒绝读 `/proc`：别的智能体进程的环境变量里有代理令牌，关了代理的条目还有真密钥。Codex 不加 `/proc`，它的沙箱里挡 `/proc` 会让常用命令出问题。能不能真的挡住，要看每家的沙箱：

| 种类 | 能不能按路径拒绝读取 |
| --- | --- |
| Codex | 只读、工作区可写能；完全访问不能（D-141、D-162） |
| Claude | 不能：只拦得住经过 canUseTool 的 Read（第 3.3 节） |
| dsh | 不能，所有模式读都不受限（acp 验证 4.4） |
| 其他 ACP | 不知道，按"不能"处理 |

做不到的，照 D-135 按"能读到你所有的文件"对待（第 3 节）。

---

## 10. 项目检查和初始化仍然用 `codex sandbox`

项目检查和工作区初始化现在都在 `codex sandbox` 里跑（D-133、D-139），和派的是哪家 Agent 无关。里程碑 4 不换：只派 Claude 或 ACP 的 Agent，本机也要装 Codex 才能跑检查。没装 Codex 时（第 16 节第 10 题）：

- **汇报后的检查：** 记为"跳过：没有沙箱"，汇报里写明，不在沙箱外跑。
- **工作区初始化：** 跳过，工作区照常建好，派活结果和 Agent 的任务简报里写明"没有跑初始化命令，需要的依赖自己装"。
- **合并前的检查：** 跳过，合并要你在网页上点"不跑检查直接合并"。Dot 不能代你点。

检查的权限按 Agent 的统一档位换算成 `codex sandbox` 的权限配置（第 3.6 节），规则不变：不比交回汇报的 Agent 宽，默认断网。

---

## 11. API 和网页

### 11.1 API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/runtimes` | 所有条目和检测结果 |
| POST | `/api/runtimes` | 新加条目，来源是注册表或本地命令。走命令 `runtime.create` |
| PATCH | `/api/runtimes/:id` | 改名字、启用开关、默认模型、启动命令、按档位的设置、认证、模型接口。走命令 `runtime.update` |
| DELETE | `/api/runtimes/:id` | 只能删你加的条目，而且没有未归档的 Agent 在用。走命令 `runtime.delete` |
| POST | `/api/runtimes/:id/probe` | 重新检测 |
| POST | `/api/runtimes/:id/install` | 装 SDK（Claude）、装 dsh、装注册表的包，要你在网页上点 |
| GET | `/api/acp-registry` | 拉一次官方注册表，只在你打开"从注册表添加"时调。后台缓存 10 分钟 |
| GET | `/api/runtimes/:id/install` | 最近一次安装的结果（只在内存里，重启后丢），网页轮询它，带 `needsChecksumConfirm` （实现时修订，见 m4-impl-notes） |
| POST | `/api/merges/:id/skip-checks` | 合并前的检查没有沙箱时，你点"不跑检查直接合并"，走命令 `branch.merge.skip_checks`；Dot 不能发（第 10 节）（实现时修订，见 m4-impl-notes） |

- `GET /api/system` 的 `codex` 一块保留，另加 `runtimes`，是每个条目的状态摘要。
- 设置加 `agents.defaultRuntime`。
- 密钥照现在的做法存进密钥库（`secrets/vault.ts`），条目只记密钥名。

### 11.2 网页

网页的改动等界面换成第二版设计之后再做（第 14 节 E 块），照第二版的样式写。

- **设置页"外部智能体"**：取代现在的"系统和 Codex"一节。
  - 每个条目一张卡片：名字、种类、启用开关、状态、版本提示、模型、支持的档位和约束强度（第 3.2 节的表，按这个条目展开）、重新检测、安装按钮。
  - Claude 卡片多一块认证：选 API 密钥或订阅登录；订阅登录时给出登录命令和第 5.6 节的风险说明。
  - 底下两个按钮："从注册表添加"列出注册表里的智能体；"填本地命令"。
- **派 Agent 的表单**（`AgentForm.tsx`）：
  - 加"外部智能体"下拉框，只列启用、可用的。
  - 档位下拉框按所选条目标出不支持的档位和降级后实际用的档位，并写明约束强度。
  - 模型下拉框换成所选条目的模型列表。
- **审批卡片**（`RequestCard.tsx`）：
  - 派活批准写出条目和要批准的理由（第 3.5 节）。
  - Claude 的审批显示四个选项。
  - Claude 的多问题提问，每个问题一组选项。
- **Agent 详情**：显示条目名字和档位（降过档的写"请求 X，实际 Y"）。Claude 的显示"Claude 估算的花费"。上下文占用按第 6.2 节标"约"。

---

## 12. 测试

### 12.1 testkit

- `Scenario` 的 `createDriver` 改成 `createDrivers: {codex?, claude?, acp?}`，默认只有 Codex，老场景不用改。
- **假 ACP 智能体：** 用 ACP SDK 自己的 agent 端（`acp.agent()`，acp 验证 3.3）写一个脚本化的假智能体。它在内存流或子进程里说真正的 ACP，所以测的是真的 `adapter-acp`。它能回放：
  - 分片、工具调用、权限请求、`usage_update`；
  - 各种 `stopReason`、JSON-RPC 错误；
  - 乱序到达的更新；
  - `session/resume` 和 `session/load` 的回放。
- **假 Claude runner：** 实现第 5.4 节的协议，按脚本发事件，测的是真的 `adapter-claude`。和 SDK 无关。
- **假模型接口上游：** 给第 9.2 节的代理测试用。记录收到的头和请求体，能流式回 SSE。
- 注册表、npm 一律用假的：本地假注册表文件、假的安装命令。测试不连外网（第 15 节第 14 条）。

### 12.2 adapter-acp 的单元测试

覆盖这些：

- 更新串行处理；
- 同一条消息的分片按 `messageId` 聚合；
- dsh 按工具名映射；
- 权限请求补标题；
- 中断时用 `cancelled` 回答挂着的请求；
- `session/load` 的回放丢掉；
- 错误按文本分类；
- 协议版本不对时条目不可用；
- 开会话前先探汇报服务；
- `session/update` 里有认不出的变体时计数。

### 12.3 claude-runner 的测试

1. **一直跑的（不需要 SDK）：**
   - `mapSdkMessage` 用 spike 录下的消息做夹具，夹具放 `packages/claude-runner/test/fixtures/`，只是数据。
   - query 参数的构造：`settingSources: []`、`strictMcpConfig: true`；环境里没有父进程的 `ANTHROPIC_*` 和 `*_API_KEY`；`disallowedTools` 齐全；每个档位对应第 3.2 节。
   - canUseTool 的决策函数：每个档位、拒绝读取、AskUserQuestion、建议目的地改写。
   - 协议的编解码。
2. **可选的（要 SDK）：** 把 spike 的 `fake-api.mjs` 移过来，用真 SDK 和固定版本的 `claude`，对着假 Messages API 跑。
   - 覆盖：权限矩阵、插话、中断、压缩、恢复、MCP、AskUserQuestion、出错。
   - 另外两条要验证的：探测时一个模型请求都没有；工作区里放了 `.claude/settings.json` 和 `.mcp.json` 也不起作用。
   - 环境变量 `OPENDOTS_CLAUDE_SDK_DIR` 指到一个装好的 SDK 目录时才跑，没有就跳过。SDK 不进锁文件。
   - 能 `unshare -n` 时放进网络命名空间里跑。

### 12.4 代理的测试

覆盖这些：

- 令牌核对，令牌和条目是否匹配；
- 只放行三条路径；
- 换认证头；
- 查询串、`anthropic-*` 头、请求体原样转发；
- 流式透传不缓冲；
- 令牌作废的时机：进程退出、停止、归档；
- 从 SSE 读用量，读不出也照样转发；
- 真密钥和令牌都不出现在日志里。

### 12.5 场景（90 号起）

| 号 | 内容 |
| --- | --- |
| 90 | 派一个 ACP Agent（假 dsh），跑一轮，用 MCP 交汇报，检查点提交 |
| 91 | 给 ACP Agent 发消息：不试插话，直接排到这一轮结束，Dot 收到"已排队" |
| 92 | ACP 权限请求进你的收件箱，你批准；另一个请求挂着时 Agent 被中断，请求过期 |
| 93 | 派一个 Claude Agent（假 runner），插话在当前工具结束后送达 |
| 94 | Claude 的多问题提问，Dot 用 `agent_answer` 回答，runner 收到按问题原文的答案 |
| 95 | 停用条目：Dot 派不了；已有的 Agent 继续跑完，给它发消息照常，进程退出后照样恢复会话 |
| 96 | 在 Codex 上请求"每步审批"：降为只读，结果里写"实际用的是只读" |
| 97 | 派 dsh 的 Agent、派只读的 Claude Agent 都要你批准，卡片写明原因；拒绝后没有进程起来。Codex 的只读、工作区可写不用批准 |
| 98 | 同一个条目、同一个版本只有一条版本提示；版本变了再提示一次 |
| 99 | 一个条目额度受限，只挡这个条目的 Agent，别的条目照常派 |
| 100 | 工具集第 3 版的老会话：`agent_spawn` 用默认条目，`preset` 照旧；新会话是第 4 版 |
| 101 | 平台重启：ACP Agent 用 `session/resume` 恢复，带新的汇报令牌；不能恢复的假智能体开新会话，带接续说明 |
| 102 | 归档 Agent：代理令牌作废，home 和配置目录删掉，进程树没有残留；重新打开后走接续说明开新会话 |
| 103 | 不支持 MCP 的假 ACP 智能体，用"按格式写最后一条回复"交汇报；格式不对时自动追问 |
| 104 | 老事件（没有 `runtimeId`）重放：投影成 `rt:codex`，能力是 Codex 的常量 |
| 105 | Claude 插话没赶上当前工具，CLI 另开一轮：核心只看到一轮，两轮都跑完才收尾；中断时还在排队的插话被丢掉并出 `notice` |
| 106 | 删除条目：还有已归档的 Agent 用它时被拒绝 |
| 107 | Claude 的额度错误只把 Claude 条目的账号标为受限，Codex 的 Agent 照常排 |

### 12.6 真实验收（要你同意）

- **DeepSeek Harness：** 用你的 DeepSeek 密钥，经代理跑一小轮。
  - 验证：汇报、权限请求、中断、恢复，以及 acp 验证第 8 节的几个问题（`rawInput` 的字段名、错误文本、开发者指令有没有进上下文）。
  - 花费预计和 M3 验收同一个量级，不到 1 美元。
- **Claude：** 要你提供 Anthropic 的 API 密钥才能做，验证 claude 验证第 8 节的问题。没有密钥就只做离线验证，网页和交接文档写明"Claude 没有用真模型验收过"（第 16 节第 16 题）。

---

## 13. 命令、事件、表

### 13.1 命令和事件

事件照现在的写法用实体快照（`agent.updated`、`account.updated` 那样），条目加 `runtime.updated`（整个 `AgentRuntime`）和 `runtime.deleted`。

| 命令 | 谁发 | 说明 |
| --- | --- | --- |
| `runtime.create` | 你（网页） | 只能建 `registry`、`local` 来源的；名字唯一 |
| `runtime.update` | 你 | 改了启用开关、启动命令、认证、模型接口的，附带"重新检测"效果。改 Claude 认证方式时，有未归档的 Agent 用这个条目就拒绝（第 5.3 节） |
| `runtime.delete` | 你 | 内置的不能删；有任何 Agent 在用时拒绝，已归档的也算（第 2.3 节） |
| `runtime.probe` | 你、平台 | 效果执行器做检测 |
| `runtime.install` | 你 | 效果执行器跑安装，结束后接着检测 |
| `runtime.ensure_builtin` | 平台（内部） | 启动时补齐三个内置条目，已经有的不动。老数据目录第一次启动时会多三条 `runtime.updated` |
| `runtime.probe_result`、`runtime.install_result` | 平台（内部） | 把检测、安装的结果记回来。版本提示照第 7.2 节去重；代理记下的上游 401 也走 `runtime.probe_result`（第 9.2 节） |
| `agent.spawn`（改） | Dot、你 | 加 `runtimeId`。Agent 快照加 `runtimeId`、`driver`、`levelRequested`（请求的档位）、`preset`（降档后实际的）、`effectiveNetwork`、`capabilities`、`stateDir` |

- 设置的 `agents.defaultRuntime` 走现有的设置命令。
- 重新打开已归档的 dsh、Claude Agent 时，`agent.reopen` 清掉 `nativeThreadId`（第 4.2、5.3 节）。

### 13.2 表和投影

- **迁移 007：**
  - 新表 `agent_runtimes`，列照第 2.2 节，JSON 字段存成文本。
  - `agents` 加 `runtime_id`、`level_requested`、`effective_network`、`capabilities`（JSON）、`state_dir`、`cost_usd`。
  - `accounts` 加 `runtime_id`。
  - `agents.driver`、`accounts.driver` 本来就是文本，不用改。
- `PROJECTION_SCHEMA_VERSION` 6 → 7。投影重建时，没有 `runtimeId` 的老事件补 `rt:codex`，没有能力的补 Codex 常量（第 6.1 节）。
- `Agent.preset` 的类型从三个值扩成四档。字段名不改，免得动老事件。
- **代理令牌只在内存里，不落库。** 平台重启后，每代新进程本来就发新令牌。

---

## 14. 分块、风险等级、文件归属

照 handoff.md 5.1（D-255）。先由一个 Agent 搭骨架，再分四块并行，网页一块等界面换完再做。

| 块 | 内容 | 主要文件 | 风险 | 审查 |
| --- | --- | --- | --- | --- |
| S 骨架 | contracts 的新类型（`AgentRuntime`、四档、`driver` 枚举、能力常量、事件和命令的 schema）、迁移 007、投影 v7、三个新包的空架子、`DriverRegistry` 接口、testkit 的 `createDrivers` | `packages/contracts/**`、`server/src/db/**`、新包的 `package.json` 和入口 | 高（迁移） | 并到整体审查 |
| A 核心 | 条目的命令和决策、派活改动（选条目、降档、批准规则、模型校验）、能力兜底、工具集第 4 版、`capabilities` 文字、提示词 | `packages/core/**`、`server/src/dot/**` 里的工具和提示词 | 高（权限） | 一个对抗审查 |
| B ACP | `adapter-acp`、内置 dsh 条目的启动和配置生成、注册表拉取和安装、假 ACP 智能体 | `packages/adapter-acp/**`、`server/src/runtimes/acp-*.ts`、`testkit/src/fake-acp.ts` | 高（进程、密钥） | 一个对抗审查 |
| C Claude | `claude-runner`、`adapter-claude`、SDK 安装、假 runner、可选的真 SDK 测试 | `packages/claude-runner/**`、`packages/adapter-claude/**`、`server/src/runtimes/claude-*.ts`、`testkit/src/fake-claude-runner.ts` | 高（权限、密钥、许可） | 一个对抗审查 |
| D 后台接线 | 模型接口代理、环境变量白名单、拒绝读取清单、`DriverRegistry` 在 `app.ts` 里的实现、检测和版本提示、API | `server/src/proxy/**`、`server/src/runtimes/registry.ts`、`server/src/app.ts`、`server/src/http/**`、`server/src/agents/**` | 高（密钥） | 一个对抗审查 |
| E 网页 | 第 11.2 节 | `packages/web/**` | 中 | 自查加我读差异 |
| F 场景 | 第 12.5 节 90～104 | `packages/testkit/src/scenarios/**` | 低 | 测试和构建 |

- **顺序：** S → A、B、C、D 并行，各自在自己的 worktree 里 → 逐块合并，每块合并后跑类型检查和单元测试 → F 写跨块场景 → 整个 testkit 跑一遍 → E（界面换完之后）。
- **文件冲突：** `app.ts` 只归 D。B、C 要在里面接线的，写在各自包导出的工厂函数里，由 D 调用。`server/src/runtimes/` 下按文件名前缀分开。
- **偏离 spec 的地方：** 每块在交回时写"和 spec 不一样的地方"。
- **整体审查：** 两个审查者，分别看并发和重启、安全和花费，对照第 15 节的不变量。修一轮，再跑全套测试。

---

## 15. 不变量（整体审查对照用）

1. **真密钥不进外部智能体能碰到的地方。** DeepSeek、Anthropic 的密钥，以及注册表条目 `secretEnv` 指的密钥，不出现在外部智能体进程的环境变量、命令行参数、它能读的文件里。唯一的例外是关了代理的条目（`secretEnv` 只在这时用），网页写明它对同一用户的所有 Agent 都可能泄露（第 9.2 节）。
2. **代理只做一件事。** 令牌只在这代进程活着时有效，只能用在绑定的条目上；只放行三条模型接口路径；上游地址只能是条目上记的。
3. **环境变量从白名单拼。** 父进程的 `*_API_KEY`、`ANTHROPIC_*`、`OPENAI_*`、代理变量、`OPENDOTS_*` 一律不带，联网的 Agent 照 D-162 第 4 点另加的代理设置除外。`NO_PROXY` 一律含本机地址。HOME 是真的，智能体自己的状态目录按 Agent 分开。
4. **Claude 不读配置文件。** 一律 `settingSources: []`、`strictMcpConfig: true`。工作区里的 `.claude/`、`.mcp.json` 不影响模型请求的去向、权限模式和启动哪些进程。
5. **档位只会更严。** 档位只降不升。Dot 的上限按统一顺序比较。不支持的档位不悄悄放宽。关不住网的组合，Agent 上的 `effectiveNetwork` 一定是 true，所有看"这个 Agent 联不联网"的地方都用它。
6. **派活批准按实际效果。** 只有 Codex 的只读、工作区可写，联网开关关着时，派活不用你批准；其余组合一律要批准（第 3.5 节）。
7. **审批归你。** 审批永远进你的收件箱。适配器不替你批准越档的操作，canUseTool 的自动应答只实现档位本身（第 3.3 节）。
8. **事件按原生顺序。** ACP 的 `session/update` 按到达顺序处理，同一个 Agent 的事件顺序和原生顺序一致。
9. **会话以自己记的为准。** 以 OpenDots 记的 `nativeThreadId` 为准；Claude 的会话编号在进程起来之前就已落库；恢复时 `cwd` 不变；每次开会话都重传档位、MCP、令牌。

   **轮次不重叠。** Claude 的一轮要等 CLI 空闲、推进去的消息都处理完才结束；核心收尾时，外部智能体不会还在同一个工作区里跑。
10. **条目的停用和删除。** 停用只挡新派的 Agent，已经派出的照常开会话、恢复会话。删条目要求没有任何 Agent 在用，已归档的也算；内置条目不能删。
11. **不调模型、不自动装。** 检测不调模型。SDK、dsh、注册表的包只在你点按钮后安装，不自动升级。
12. **许可边界。** Claude Agent SDK 和 `claude` 不进仓库、锁文件、安装包。`claude-runner` 的进程里没有 GPL 代码。
13. **老数据不变。** 老事件（没有 `runtimeId` 的）投影成 `rt:codex`，行为和现在一样。工具集第 3 版的会话照旧能用。
14. **测试不出门。** 测试不调真模型，不连外网（注册表、npm、模型接口都用假的），不写真实的 HOME。
15. **进程不留孤儿。** 每个外部智能体进程整棵由进程管理器管住，Agent 停止、归档、平台退出时不留孤儿进程。
16. **归档时清干净。** Agent 的 home、按 Agent 分的 Claude 配置目录、私有临时目录在归档时删掉。
17. **脱敏。** 条目用到的真密钥加进脱敏器（D-134 第 4 点），入库前替换。代理令牌也脱敏。

---

## 16. 要你拍板的问题

每题附推荐，已经按推荐记为 D-256 起的决定，标"待你确认"。

1. **统一档位**：只读、每步审批、工作区可写、完全访问四档，加联网开关。D-46 的"自动接受编辑"和"自动"并成"工作区可写"，不提供 Claude 的 `auto` 模式。修订 D-46、D-141。推荐：这样定（第 3.1 节）。
2. **不支持的档位**：降到更严的一档，比如 Codex 和 dsh 的"每步审批"降为只读，在结果里写明；不直接拒绝。推荐：降档并写明（第 3.4 节，和 D-46 一致）。
3. **派活批准的范围**：只有 Codex 的只读、工作区可写，联网开关关着时不用批准；dsh、Claude、其他 ACP 条目的所有档位，任何条目的完全访问或联网，每次派活都要你批准。Claude 也包括在内，因为 CLI 自己放行的命令不经过 canUseTool，`cat` 能顺着符号链接读到工作区外（claude 验证 7.4）。另一个做法是"启用条目时批准一次"，少点几次，但 Dot 被注入后就能不经你同意派 dsh 去读 `~/.ssh` 再发出去。推荐：每次批准（第 3.5 节，推广 D-135 第 3 点）。
4. **其他 ACP 条目的档位**：OpenDots 管不了它们的沙箱。默认只支持完全访问；你可以按档位填模式编号或环境变量，标"没验证"；派活一律要批准。推荐：这样定（第 3.7 节）。
5. **Claude 认证**：API 密钥走代理，是默认；订阅登录作为可选项，你在自己的终端里登录专用配置目录，OpenDots 不碰凭据，网页写明条款风险，以及命令能读到登录凭据。推荐：两种都做（第 5.6 节，照 D-149）。
6. **Claude 的配置目录**：API 密钥模式下每个 Agent 一个，会话和自动记忆互相隔开，归档时删；订阅模式下每个条目一个。推荐：这样定（第 5.3 节）。
7. **SDK 的安装**：你点按钮，平台用附带的 npm 装到数据目录，锁定测过的版本。用你自己的 `claude` 时，不装 SDK 自带的程序。推荐：这样定（第 5.2 节，照 D-115）。
8. **dsh 的网页工具**：关掉。它直接用 DeepSeek 密钥，走不了代理，开着就得把真密钥交给 dsh。推荐：关（第 4.8 节）。
9. **不能恢复会话的 ACP 智能体**：开新会话，开头附平台写的接续说明（任务简报加上最近一次汇报或最后一条回复），不调模型。另一个做法是进程不退就不断开，但平台重启时还是会断。推荐：接续说明（第 6.2 节）。
10. **项目检查**：仍然只在 `codex sandbox` 里跑。没装 Codex 时跳过检查，在汇报里写明，不在沙箱外跑。推荐：这样定（第 10 节）。
11. **并发名额**：全局一个，不按条目分。推荐：全局（第 2.4 节）。
12. **每个 Dot 能用哪些条目**：不限制，启用的条目所有 Dot 都能用，权限上限照旧限制。推荐：不限制，以后需要再加（第 1.2 节）。
13. **代理开关**：每个条目可以关掉代理、直接给真密钥。注册表里的智能体只认自己的变量名时，只能这样。网页写明"Agent 执行的命令可能读到这个密钥"。推荐：允许，默认开代理（第 9.2 节）。
14. **`CLAUDE_CODE_SUBPROCESS_ENV_SCRUB`**：不开。真密钥本来就不在 Claude 进程里，开了以后命令会进 bwrap，行为变化没测过。推荐：不开（第 5.5 节）。
15. **注册表的二进制包没有 sha256**：要你在网页上确认一次再装。推荐：确认一次（第 4.7 节）。
16. **真实验收**：dsh 用你的 DeepSeek 密钥跑一小轮，要你同意。Claude 要你提供 Anthropic API 密钥才能验收；没有就只做离线验证，写明没用真模型验收过。推荐：这样定（第 12.6 节）。
17. **Claude 禁用的工具**：定时、后台、跨会话、换工作目录的十个工具，加上计划模式的两个，一直禁用。推荐：禁用（第 5.5 节）。
18. **Claude 自动允许的读**：只读、每步审批、工作区可写三档下，工作区外、不在拒绝读取清单里的 Read 自动允许，和 Codex 一致；CLI 里没有 Glob、Grep。另一个做法是每次读都进你的收件箱。推荐：自动允许（第 3.3 节）。
19. **dsh 不设私有临时目录**：dsh 的沙箱给每条命令一个自己的 `/tmp`，私有临时目录在它的沙箱里反而是只读的。修订 D-170：只有 dsh 不设，Codex、Claude 和其他 ACP 条目都有（实现时修订，见 m4-impl-notes）（D-277）。推荐：不设（第 4.2 节）。
