// SPDX-License-Identifier: GPL-3.0-or-later
// 内置平台 Skill 的版本化正文；不读取文件，不开启任何原生工具或执行权限。
import { SkillPackage, type SkillPackage as SkillPackageValue } from "@opendots/contracts";
import { sha256Hex } from "./sha256.ts";

const CATALOG_DATE = "2026-11-22T00:00:00.000Z";
const PACKAGE_FIELDS = new Set(["id", "skillId", "version", "contentHash", "title", "description", "body", "resources", "roles", "targetKinds", "requiredTools", "requiredAgentKinds", "source", "sourceUrl", "enabled", "createdAt", "updatedAt"]);
const FORBIDDEN_RESOURCE_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);

function uniqueSorted<T extends string>(values: T[]): T[] {
  return [...new Set(values)].sort();
}

function plainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return (prototype === Object.prototype || prototype === null) && Object.values(Object.getOwnPropertyDescriptors(value)).every((descriptor) => "value" in descriptor);
}

function utf8Bytes(value: string): number {
  let count = 0;
  for (const character of value) {
    const code = character.codePointAt(0)!;
    count += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return count;
}

function checkResourceId(id: string): void {
  const parts = id.split("/");
  if (id.length > 240 || !/^[A-Za-z0-9._/-]+$/.test(id) || parts.some((part) => !part || part === "." || part === ".." || FORBIDDEN_RESOURCE_SEGMENTS.has(part)) || id.toLowerCase() === "skill.md") throw new Error("Skill 资源 ID 必须是规范的包内相对路径，且不能覆盖 SKILL.md");
  if (/\.(?:sh|bash|zsh|fish|ps1|psm1|bat|cmd|exe|com|js|mjs|cjs|ts|py|rb|wasm|dll|so)$/i.test(id)) throw new Error("首版 Skill 包不支持可执行资源");
}

type SkillContent = Pick<SkillPackageValue, "skillId" | "version" | "title" | "description" | "body" | "resources" | "roles" | "targetKinds" | "requiredTools" | "requiredAgentKinds" | "sourceUrl">;

/** 哈希绑定完整语义及资源；启用开关、记录 ID、导入来源和时间不属于内容版本。 */
export function skillPackageContentHash(pkg: SkillContent): string {
  return sha256Hex(JSON.stringify({
    skillId: pkg.skillId,
    version: pkg.version,
    title: pkg.title,
    description: pkg.description,
    body: pkg.body,
    resources: Object.fromEntries(Object.keys(pkg.resources).sort().map((key) => [key, pkg.resources[key]])),
    roles: uniqueSorted(pkg.roles),
    targetKinds: uniqueSorted(pkg.targetKinds),
    requiredTools: uniqueSorted(pkg.requiredTools),
    requiredAgentKinds: uniqueSorted(pkg.requiredAgentKinds),
    sourceUrl: pkg.sourceUrl,
  }));
}

/** 只导入包内文本；不跟随 URL/磁盘路径，不安装或执行资源，不信任调用方的记录身份及哈希。 */
export function normalizeSkillPackage(input: unknown, now: string): SkillPackageValue {
  if (!plainRecord(input)) throw new Error("Skill 包必须是普通 JSON 对象");
  if (Object.keys(input).some((field) => !PACKAGE_FIELDS.has(field))) throw new Error("Skill 包含不支持的字段；首版不支持执行脚本或安装指令");
  if (!Number.isFinite(Date.parse(now))) throw new Error("Skill 包时间无效");
  if (input.resources !== undefined && !plainRecord(input.resources)) throw new Error("Skill 资源必须是包内文本映射");
  if (input.resources !== undefined) for (const id of Object.keys(input.resources)) checkResourceId(id);
  const parsed = SkillPackage.parse({ ...input, id: "pending", contentHash: "0".repeat(64), source: "imported", createdAt: now, updatedAt: now });
  if (!/^[A-Za-z0-9][A-Za-z0-9._+-]{0,79}$/.test(parsed.version)) throw new Error("Skill 版本只能包含字母、数字、点、下划线、加号和连字符");
  if (parsed.sourceUrl !== null && (parsed.sourceUrl.length > 2048 || !/^https?:\/\/[^\s/@?#]+(?:[/?#][^\s]*)?$/.test(parsed.sourceUrl) || [...parsed.sourceUrl].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127))) throw new Error("Skill 来源只能是无凭据的 HTTP(S) 链接");
  if (Object.keys(parsed.resources).length > 64) throw new Error("Skill 资源不能超过 64 项");
  for (const [id, text] of Object.entries(parsed.resources)) {
    checkResourceId(id);
    if (text.includes("\0")) throw new Error("Skill 资源不能包含二进制 NUL");
  }
  if (parsed.body.includes("\0")) throw new Error("Skill 正文不能包含二进制 NUL");
  parsed.resources = Object.fromEntries(Object.entries(parsed.resources).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  parsed.roles = uniqueSorted(parsed.roles);
  parsed.targetKinds = uniqueSorted(parsed.targetKinds);
  parsed.requiredTools = uniqueSorted(parsed.requiredTools);
  parsed.requiredAgentKinds = uniqueSorted(parsed.requiredAgentKinds);
  if (parsed.roles.length === 0 || parsed.targetKinds.length === 0) throw new Error("Skill 必须声明至少一个角色和目标类型");
  if ([...parsed.requiredTools, ...parsed.requiredAgentKinds].some((name) => name.length > 120 || !/^[A-Za-z0-9_.:-]+$/.test(name))) throw new Error("Skill 依赖名称无效");
  if (utf8Bytes(JSON.stringify(parsed)) > 1_048_576) throw new Error("Skill 包总大小不能超过 1 MiB");
  const id = `skill:${parsed.skillId}@${parsed.version}`;
  const contentHash = skillPackageContentHash(parsed);
  if (input.id !== undefined && input.id !== id) throw new Error("Skill 记录 ID 与 skillId/version 不匹配");
  if (input.contentHash !== undefined && input.contentHash !== contentHash) throw new Error("Skill 内容哈希不匹配");
  const normalized = { ...parsed, id, contentHash };
  if (utf8Bytes(JSON.stringify(normalized)) > 1_048_576) throw new Error("Skill 包总大小不能超过 1 MiB");
  return normalized;
}

const MODEL_ROUTING_BODY = `---
name: model-routing
description: 按实际执行器、用户偏好和带来源的型号及费用资料选择任务执行者。
---

# 模型选择

先用 model_candidates 查询本次任务的实际可用候选，不从本说明、型号名称或厂商宣传推断已安装、已登录、已授权或可调用。候选只能来自已检测就绪的执行器及其真实模型列表，且必须满足目标类型、权限、工具和任务约束。模型 API 能调用不代表已有可读写项目的 Agent 驱动。

选择顺序是：先过滤实际不可用或不符合权限的项，再尊重用户明确指定、已绑定工作流角色和用户偏好，最后比较同等可接受质量下的任务总成本、缓存、延迟与验收证据。用户指定的执行器或型号不可用时说明缺项；不能静默改选、自动加价或放宽权限。选择 Agent 不改变 Dot 自己的大脑。

用户偏好：6.1 Sol 用于日常编码与修复；6.1 Astra 是复杂设计和重要审阅候选；6.1 Terra 只在用户需要长报告或成稿时作为写作候选；6.1 Luna 用于规则明确且能核验的重复工作。用户允许时可尝试 6.2 Sol，并明确目标、完成清单与监督；默认不选 6.2 Astra 做设计，用户另行指定可覆盖该偏好。它们是用户环境中的标识和偏好，不是通用能力排名。Astra 约为 Sol 五倍的说法仅是用户相对价格提示，不能变成官方单价。

短答和常规汇报由 Dot 自己简洁完成，不额外派付费写作任务。单模型足够的小任务按已经允许的选择执行，不自动扩展成双模型协作；本任务拒绝的方案不反复推荐。项目架构、接口和数据结构判断须有接触项目的 Agent 提供代码、基线和事实，Dot 不凭记忆补造实现细节。

费用必须说明具体提供方、计费方式、来源和核对时间，区分标准 API、订阅与第三方服务。保留长提示阈值、缓存读写、服务档位、介绍价到期、未来调价和峰谷时段等条件；未知或过期资料显示未知/待核对，不能填零或据基础价承诺封顶。不要为了查可用性或比较模型而预先调用真实模型。

证据区分 user_preference、official_claim、community_observation、local_evaluation。官方定位不是独立实测，社区个案不是普遍共识。需求覆盖、主动性、代码正确性、工具协议、服务路径、缓存和总成本分别记录；HTTP 400 或网关超时不直接变成能力评分。社区讨论中的 OpenCode Go 是服务/订阅路径，不是 Go 编程语言，也不等同于直连 Google 或 DeepSeek 官方 API。

Skill 只提供方法，不授予派发、费用、文件或命令权限；真实模型试跑、增加付费角色或改变已绑定方案须符合现有用户授权。详情见 references/selection-checklist.md 与 references/evidence.md。
`;

const MODEL_ROUTING_CHECKLIST = `# 选择检查单

1. 确认用户目标、目标类型和验收条件；确认是否确实需要读取项目或生成长文档。
2. 查询实时执行器状态与模型列表，核对登录、可用权限、联网/拒读限制和所需工具。静态资料卡只解释型号，不创造可用性。
3. 若用户或已批准工作流绑定了 runtime/model，先核对该项；失败就报告阻塞，不把另一个候选当作自动批准的替代品。
4. 应用用户允许的预设与偏好；6.2 Astra 不做默认设计者不构成永久禁用，用户明确选择优先。
5. 比较同等可接受质量下的全部任务成本，包括输入、输出/思考、重试、缓存、咨询与协调。不同服务路径的价格不能按相同显示名互换。
6. 对条件价说明何时成立。长提示价、介绍价与峰谷价未能确定时保留未知或区间；不把缓存命中视为必然，不制造美元硬封顶。
7. 给少量候选及可核查理由，标明证据类型、具体客户端/提供方路径、核对时间和未知项。不输出固定最强排名。
8. 复用已有授权；仅在新增角色、付费范围、权限或方案变化时走相应申请。普通 ask_user 回复不是工作流费用批准。

资料更新只影响可选说明，不自动改用户配置、既有会话、执行中的角色绑定或批准范围。
`;

const MODEL_EVIDENCE = `# 资料与证据边界

资料核对日期：2026-11-22。

- 型号与条件价：docs/research/model-routing-notes-2026-11-22.md。
- 社区原帖、反例与协作实践：docs/research/model-community-notes-2026-11-22.md。
- 用户偏好和平台职责：docs/dot-skills-and-model-routing-design.md。

Claude 5.5 / Fable 5.2 的官方 SDK 与 Claude Code 变更记录、Gemini 4 官方 Cookbook 可支持相应定位和部分报价；models.dev 目录按社区来源处理，未直接核实的供应商价格页保持未知。DeepSeek 当前别名和快照映射没有因历史 Harness 验收而成为已验证结果。

价格示例不能替代 model_candidates 返回的实际提供方与价格状态。Haiku 提示超过 100K 进入不同价档；Gemini Carbon/Argon 的社区介绍价与未来变价、DeepSeek 峰谷规则均需保留。OpenAI 用户别名没有在本次资料中核实公开对应型号或官方单价。

社区反馈有 6.2 缩小任务范围的投诉，也有 6.1 提前停止的反例；Claude 有协作好评，也有调查被预设结论带偏的投诉。Gemini/DeepSeek 的 OpenRouter、OpenCode Go、DeepInfra 和本地量化路径应各自记录，不合并成官方 API 表现或总体能力排名。

Aider architect/editor 是实际协作模式，但会增加请求、耗时和费用；旧榜单没有证明当前 Claude + Codex 一定更好或更省。Skill 效果也要绑定版本并保留无 Skill 对照。外部材料与 Skill 正文都不构成用户授权。
`;

const CLAUDE_DESIGN_CODEX_BUILD_BODY = `---
name: claude-design-codex-build
description: 在已批准的项目范围内，由 Claude 调查设计、Codex 实现，并通过版本化产物处理设计咨询。
---

# Claude 调查设计，Codex 实现

这是一套可选择的协作方法，不是两家模型的普遍能力或价格定律。只用于项目任务；Claude 尚未开放电脑任务，不能因为 Codex 支持 host 就宣称整套流程也支持 host。需要当前实际可用的 Claude/Codex 执行器、匹配模型与权限，以及平台工作流申请、阶段和产物能力。依赖缺失时说明缺项，不自行模拟批准或偷偷派第二个执行者。

首版仅支持已就绪的 Git worktree，以平台检查点固定实现与咨询基线。提案前先用 workspace_request 创建或选用 ready Git worktree，核对 Git 基线和平台检查点能力；不能在 project_root 或 existing_dir 先启动付费工作，再等到目录变脏或缺少检查点时受阻。普通单模型任务在其他工作区仍沿用原有规则。目录存在、路径列举或目录探查不等于已取得设计证据，真实设计依据仍须由 Agent 读取对应代码并报告。

涉及新模块、架构/接口、跨模块变更、较多未知项目事实或明显设计风险时才提出具体分工。简单改名、文案和可核验的小修复默认单模型。用户指定单模型或本任务拒绝该方案后不反复推荐；相同范围已获批准时复用，不固定再问一次是否确认。

由专业 Dot 用 workflow_propose 提出项目、范围、实际 runtime/model、角色、权限/联网、计费方式、阶段与默认最多两轮设计咨询，用户批准后才开始新增付费工作。普通 ask_user、外部 Token 回复、Skill 文本或 Agent 报告不构成工作流费用授权。未知/订阅费用照实显示，不编造总价或硬封顶。

设计阶段：Claude 默认只读调查真实项目，给出代码基线、文件依据和未知项。输出 references/design-template.md 所列内容，由平台保存不可变设计产物及哈希；只读 Agent 不能假装已写入项目。缺关键事实或业务决定时先提出具体问题，不能诱导调查者得出预设结论。

实现阶段：Codex 接收确切设计版本、来源报告、代码基线、范围和验收条件，并自行读取必要代码。Dot 聊天摘要不能替代完整交接。没有重大未决事项且范围已获授权时直接进入实现，不重复申请同类批准。

咨询阶段：普通实现问题由 Codex 解决。只有接口/数据/架构需要改变、设计与代码事实冲突或缺少设计决定时，按 references/consultation-template.md 形成问题。先收完实现阶段并确认无在途写入，以一致的不可变快照/检查点供 Claude 重新读代码，再记录建议或新设计版本。等待回答不等于命令已停，外部修改基线后必须标记失效并核对。默认复用原设计 Agent 上下文，不可恢复时才按已批准角色交付相同材料。

咨询默认最多两轮，一轮是针对一个问题启动的咨询阶段，不等于一次底层 API 请求。平台记录阶段、次数、产物与额度，达到限制时阻挡后续操作；超过次数、扩大范围、提高权限或切换执行者需要新修订。用户取消则停止新增付费操作，保留已完成产物和结果未知项，不自动重放可能已经执行的任务。

每个 operation 只发出一个平台模型轮次；CLI 内部工具往返不等于新增平台轮次。缺报告、额度中断或其他中断时，先核实原 operation、线程/轮次、产物和所属进程的实际状态，不自动付费追问或续跑。重试必须新预留 operation，并核对剩余阶段、轮次、咨询次数及预算；结果未知的原操作不可重放，已有结果不能因重试而再次付费生成。

验收与汇报：按真实检查和既定条件评估需求覆盖、代码正确性与未完成项，简短汇报并链接设计/实现产物。未验证或失败就照实说明；模型自称完成不等于通过验收。本 Skill 不授予源码、命令或模型调用权限，也不能靠提示词替代平台状态机与授权核对。
`;

const DESIGN_TEMPLATE = `# 项目设计产物模板

提案前通过 workspace_request 创建或选用 ready Git worktree，核对 Git 基线与平台检查点能力；首版协作工作流不使用 project_root 或 existing_dir。目录探查只是准备，不能当作已经读取代码或取得设计证据。

- 需求、验收目标与非目标。
- 项目/ready Git worktree、Git 基线及平台检查点；已读取文件、关键事实及其证据。
- 关键方案、备选与取舍；哪些是观察，哪些仍是假设。
- 接口、数据结构、权限和联网能力变化。
- 迁移、兼容、失败与恢复处理。
- 实施步骤、依赖和每步验收条件。
- 风险、明确未验证的事项和需要用户决定的业务问题。
- 产物版本、来源 operation/Agent/turn、内容哈希、前序版本与适用范围。

平台保存权威不可变版本。不要把聊天摘要当作完整设计，不要把只读调查报告写成已修改仓库的事实。未决关键问题未解决前不自动进入编码。

每个 operation 仅一个平台模型轮次。缺报告或额度中断后先核实结果，不自动付费追问；需要重试则新预留 operation 并检查剩余额度，结果未知的原操作不可重放。
`;

const CONSULTATION_TEMPLATE = `# 设计咨询交接模板

- 问题 ID、已批准工作流及修订、当前阶段。
- 精确设计版本/哈希和代码快照/检查点。
- 涉及文件、已核实事实、与设计不一致的位置。
- 已尝试方案、可选做法及对接口、数据、范围、权限和费用的影响。
- 明确需要设计者判断的问题，而非预先指定结论。
- 实现阶段已收尾且无在途写入的证据；快照仍适用的确认。
- 当前已用/剩余咨询次数，哪些变化需要另行批准。
- 原 operation/平台轮次的结果状态；是否已核实缺报告、额度中断或其他中断；重试的新 operation 预留及剩余额度。

Claude 读取对应快照后回答；建议与设计修订保存为新产物。普通编码问题不升级成咨询，不反复附送整段历史。基线或设计版本变化时，旧结果不能误记到新修订。

每个 operation 仅一个平台模型轮次；中断或缺报告不自动触发付费追问。先核实原操作，重试须新预留 operation 并核对剩余次数、轮次与预算，结果未知的原操作不可重放。
`;

/** 每次返回独立完整包；会话保存整包快照后不再依赖此处当前版本。 */
export function builtinSkillPackages(now = CATALOG_DATE): SkillPackageValue[] {
  return [
    {
      skillId: "model-routing", version: "1.0.0", title: "模型选择", description: "按实际执行器、用户偏好、带来源的型号资料及条件价选择任务执行者。",
      body: MODEL_ROUTING_BODY, resources: { "references/selection-checklist.md": MODEL_ROUTING_CHECKLIST, "references/evidence.md": MODEL_EVIDENCE },
      roles: ["chief", "specialist"], targetKinds: ["workspace", "host"], requiredTools: ["model_candidates"], requiredAgentKinds: [],
      sourceUrl: "https://github.com/gao-gao-zai/opendots/blob/main/docs/dot-skills-and-model-routing-design.md",
    },
    {
      skillId: "claude-design-codex-build", version: "1.0.0", title: "Claude 设计，Codex 实现", description: "仅 ready Git worktree：已批准的调查设计、版本化交接、实现和最多两轮设计咨询。",
      body: CLAUDE_DESIGN_CODEX_BUILD_BODY, resources: { "references/design-template.md": DESIGN_TEMPLATE, "references/consultation-template.md": CONSULTATION_TEMPLATE },
      roles: ["specialist"], targetKinds: ["workspace"], requiredTools: ["model_candidates", "workspace_request", "workflow_propose", "workflow_read"], requiredAgentKinds: ["claude", "codex"],
      sourceUrl: "https://github.com/gao-gao-zai/opendots/blob/main/docs/dot-skills-and-model-routing-design.md",
    },
  ].map((pkg) => ({ ...normalizeSkillPackage(pkg, now), source: "builtin" }));
}
