// SPDX-License-Identifier: GPL-3.0-or-later
// 带来源的资料与纯候选选择。静态资料不创建 runtime，不检测登录，不调用模型，也不改变用户配置。
import { builtinHostTaskProblem, enforcement, type AgentPreset, type AgentRuntime, type EvidenceClaim, type ModelPricing, type ModelProfile, type ModelRole } from "@opendots/contracts";

const CHECKED_AT = "2026-11-22T00:00:00.000Z";
const RESEARCH = "https://github.com/gao-gao-zai/opendots/blob/main/docs/research/model-routing-notes-2026-11-22.md";
const PREFERENCES = "https://github.com/gao-gao-zai/opendots/blob/main/docs/dot-skills-and-model-routing-design.md#52-按本次用户经验初始化";
const ANTHROPIC_SDK = "https://github.com/anthropics/anthropic-sdk-typescript/blob/main/src/resources/messages/messages.ts";
const ANTHROPIC_RELEASES = "https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md";
const ANTHROPIC_COMMUNITY = "https://github.com/anomalyco/models.dev/tree/dev/providers/anthropic/models";
const GEMINI = "https://github.com/google-gemini/cookbook/blob/main/quickstarts/Get_started.ipynb#choosing_gemini4";
const GEMINI_CONTEXT = "https://github.com/google-gemini/cookbook/blob/main/quickstarts/Get_started_Generate_Content.ipynb#gemini4";
const GEMINI_THINKING = "https://github.com/google-gemini/cookbook/blob/main/quickstarts/Get_started_thinking.ipynb#gemini4";
const GEMINI_COMMUNITY = "https://github.com/anomalyco/models.dev/tree/dev/providers/google/models";
const DEEPSEEK_COMMUNITY = "https://github.com/anomalyco/models.dev/tree/dev/providers/deepseek/models";
const DEEPSEEK_SPECIFIC = "https://github.com/anomalyco/models.dev/blob/dev/providers/deepseek/models";

function copy<T>(value: T): T { return JSON.parse(JSON.stringify(value)) as T; }

function claim(text: string, sourceKind: EvidenceClaim["sourceKind"], sourceUrl: string | null, confidence: EvidenceClaim["confidence"] = "reported"): EvidenceClaim {
  return { text, sourceKind, sourceUrl, confidence, checkedAt: CHECKED_AT };
}

function price(inputPerM: number, outputPerM: number, sourceKind: ModelPricing["sourceKind"], sourceUrl: string, extra: Partial<ModelPricing> = {}): ModelPricing {
  return { currency: "USD", unit: "million_tokens", inputPerM, outputPerM, cacheReadPerM: null, cacheWritePerM: null, sourceKind, sourceUrl, checkedAt: CHECKED_AT, expiresAt: null, conditions: [], ...extra };
}

type ProfileData = Pick<ModelProfile, "id" | "name" | "provider" | "modelIds" | "runtimeKinds" | "preferredRoles" | "claims"> & Partial<Pick<ModelProfile, "avoidRoles" | "requiresSupervision" | "price" | "userNotes">>;

function userAlias(id: string, label: string, roles: ModelRole[], text: string, extra: Partial<ProfileData> = {}): ProfileData {
  return {
    id: `model:${id}`, name: label, provider: "用户环境中的 OpenAI/Codex 标识", modelIds: [id, label], runtimeKinds: ["codex"], preferredRoles: roles,
    claims: [claim(text, "user_preference", PREFERENCES), claim("这些标识的公开对应型号和当前提供方官方单价尚未核实；不能按显示名套用其他提供方价格。", "user_preference", RESEARCH, "unverified")],
    ...extra,
  };
}

const USER_PROFILES: ProfileData[] = [
  userAlias("gpt-6.1-astra", "6.1 astra", ["design", "research"], "用户偏好用于复杂设计、策划、难题审阅；不是固定能力排名。", {
    claims: [claim("用户偏好用于复杂设计、策划、难题审阅。约为 Sol 五倍仅是用户相对价格提示，不是官方美元单价。", "user_preference", PREFERENCES), claim("未核实该用户别名的公开对应型号和当前提供方单价。", "user_preference", RESEARCH, "unverified")],
  }),
  userAlias("gpt-6.1-sol", "6.1 sol", ["implementation"], "用户选择的日常主力编码、实现与修复候选；仍按验收条件核对完成情况。", {
    claims: [claim("用户选择的日常主力编码、实现与修复候选。", "user_preference", PREFERENCES), claim("反例：Codex App/Pro 用户报告 6.1 Sol 在约 66K token 时提前停止，effort 未给；不是受控对照，不能反推 6.1 必然主动。", "community_observation", "https://github.com/openai/codex/issues/59269"), claim("公开别名映射和当前官方价格未核实。", "user_preference", RESEARCH, "unverified")],
  }),
  userAlias("gpt-6.1-terra", "6.1 terra", ["report"], "用户需要长报告、文字成稿时的写作偏好；普通聊天汇报由 Dot 简短完成，不额外派付费写作任务。"),
  userAlias("gpt-6.1-luna", "6.1 luna", ["mechanical"], "用户偏好用于规则明确、结果可自动核验的重复工作；不默认承担架构决定、权限审批或自主高风险操作。", { avoidRoles: ["design", "research"] }),
  userAlias("gpt-6.2-sol", "6.2 sol", ["implementation"], "用户允许时尝试编码，附明确目标、完成清单和监督；不因版本更新自动替换用户日常主力。", {
    requiresSupervision: true,
    claims: [claim("用户允许时尝试编码，并明确目标、完成清单和监督；主动性顾虑按用户偏好/转述保存。", "user_preference", PREFERENCES), claim("Codex CLI 0.171.0/Azure Foundry 自定义 Responses 的嵌套 JS 工具 Schema 拒绝发生在模型回答前；是提供方/协议兼容个案，不是编码能力评分。", "community_observation", "https://github.com/openai/codex/issues/62753"), claim("追加式工具循环缓存差异报告的两组 CLI 版本不同；不能据此证明能力或总成本排名。", "community_observation", "https://github.com/openai/codex/issues/62246")],
  }),
  userAlias("gpt-6.2-astra", "6.2 astra", [], "用户默认不用于设计；除非用户改选，不因型号更新替换既有设计者。", {
    avoidRoles: ["design"], requiresSupervision: true,
    claims: [claim("用户默认不用于设计；用户明确另选可以覆盖此偏好。", "user_preference", PREFERENCES), claim("Windows/Codex App/Plus、max 用户报告需求自行缩为两屏并只交付其中一屏；是具体范围覆盖投诉而非普遍结论，关联 #62676 不另计独立复现。", "community_observation", "https://github.com/openai/codex/issues/62258"), claim("用户对 6.1 Sol 也有长任务提前停止的反例；现有材料不支持永久封禁整个 6.2 世代。", "community_observation", "https://github.com/openai/codex/issues/59269")],
  }),
];

const CLAUDE_PROFILES: ProfileData[] = [
  {
    id: "model:claude-fable-5-2", name: "Claude Fable 5.2", provider: "Anthropic", modelIds: ["claude-fable-5-2"], runtimeKinds: ["claude", "acp", "antigravity"], preferredRoles: ["design", "research"], requiresSupervision: true,
    claims: [claim("官方 SDK/Claude Code 2.1.321 列出该型号、1M 上下文与 8/40 基础价；极困难推理和长程 Agent 的高成本专家候选，不默认升级所有设计任务。", "official_claim", ANTHROPIC_RELEASES), claim("型号身份可查官方 SDK；定位不是独立跨模型评测，具体工具和执行器能力仍须实际检测。", "official_claim", ANTHROPIC_SDK), claim("社区记录 5 分钟/1 小时缓存写 10/16；供应商价格页本轮未直核。", "community_observation", ANTHROPIC_COMMUNITY)],
    price: price(8, 40, "official_claim", ANTHROPIC_RELEASES, { cacheReadPerM: 0.2, conditions: [{ description: "标准 API 服务参考价；订阅、第三方网关、区域及 Fast/Priority/Batch 等口径不能直接套用。", serviceTier: "standard" }, { description: "社区目录的缓存写价格：5 分钟 10、1 小时 16 USD/M，未直核官方价格页。", serviceTier: "cache_write_5m", cacheWritePerM: 10 }, { description: "社区缓存写 1 小时；不是普通输入价格。", serviceTier: "cache_write_1h", cacheWritePerM: 16 }] }),
  },
  {
    id: "model:claude-opus-5-5", name: "Claude Opus 5.5", provider: "Anthropic", modelIds: ["claude-opus-5-5"], runtimeKinds: ["claude", "acp", "antigravity"], preferredRoles: ["design", "research"],
    claims: [claim("官方 SDK/Claude Code 2.1.280 列出 Opus 5.5、1M 上下文与 4/20 基础价；复杂架构、疑难问题和重要审阅候选。", "official_claim", ANTHROPIC_RELEASES), claim("正面个案：用户称记忆和多 Agent 衔接改善，但主要诉求为周额度重置，缺可比日志，不能证明设计最强。", "community_observation", "https://github.com/anthropics/claude-code/issues/108008"), claim("反例：1M 上下文调查任务被转为角色扮演/检查表并预设子 Agent 结论；应要求事实、证据和未知项。", "community_observation", "https://github.com/anthropics/claude-code/issues/109753"), claim("缓存写 5 分钟/1 小时 5/8 来自社区目录，未直核官方价格页。", "community_observation", ANTHROPIC_COMMUNITY)],
    price: price(4, 20, "official_claim", ANTHROPIC_RELEASES, { cacheReadPerM: 0.2, conditions: [{ description: "标准 API 参考价；订阅和第三方服务不能直接计为该单价。", serviceTier: "standard" }, { description: "社区缓存写 5 分钟价格，非普通输入价。", serviceTier: "cache_write_5m", cacheWritePerM: 5 }, { description: "社区缓存写 1 小时价格。", serviceTier: "cache_write_1h", cacheWritePerM: 8 }] }),
  },
  {
    id: "model:claude-sonnet-5-5", name: "Claude Sonnet 5.5", provider: "Anthropic", modelIds: ["claude-sonnet-5-5"], runtimeKinds: ["claude", "acp", "antigravity"], preferredRoles: ["implementation", "design"],
    claims: [claim("官方 Claude Code 2.1.284 列出 1M 上下文与 2/10 基础价；日常编码、常规设计和工具 Agent 的均衡候选，不限于设计。", "official_claim", ANTHROPIC_RELEASES), claim("2.1.296 将缓存读取更正为 0.10，而非早期发布说明的 0.20；资料不能只摘首次发布。", "official_claim", ANTHROPIC_RELEASES), claim("社区目录记录 5 分钟/1 小时缓存写 2.50/4，未直核供应商价格页。", "community_observation", ANTHROPIC_COMMUNITY), claim("窄任务自动 Skill 对照报告出现分数下降/增益消失，且有噪声与 CLI 版本差异；支持绑定版本和无 Skill 对照，不证明 Skills 普遍有害。", "community_observation", "https://github.com/Adam-S-Daniel/skills-evals/issues/997")],
    price: price(2, 10, "official_claim", ANTHROPIC_RELEASES, { cacheReadPerM: 0.1, conditions: [{ description: "标准 API 参考价，缓存折扣只适用于实际命中的部分。", serviceTier: "standard" }, { description: "社区缓存写 5 分钟价格。", serviceTier: "cache_write_5m", cacheWritePerM: 2.5 }, { description: "社区缓存写 1 小时价格。", serviceTier: "cache_write_1h", cacheWritePerM: 4 }] }),
  },
  {
    id: "model:claude-haiku-5-5", name: "Claude Haiku 5.5", provider: "Anthropic", modelIds: ["claude-haiku-5-5"], runtimeKinds: ["claude", "acp", "antigravity"], preferredRoles: ["mechanical"],
    claims: [claim("Claude Code 2.1.293 给出短提示 0.10/0.50、提示超过 100K 的 0.50/2.50，1M 上下文；提取、分类、转换和可核验轻量任务候选。", "official_claim", ANTHROPIC_RELEASES), claim("社区缓存：短提示读 0.01、写 5 分钟/1 小时 0.125/0.20；长提示读 0.05、写 0.625/1。不能把缓存价套到全部输入。", "community_observation", ANTHROPIC_COMMUNITY)],
    price: price(0.1, 0.5, "official_claim", ANTHROPIC_RELEASES, { conditions: [{ description: "提示超过 100000 token 后输入/输出均进入五倍价格档。", contextTokensGt: 100_000, inputPerM: 0.5, outputPerM: 2.5 }, { description: "社区短提示缓存读取，供应商价格页未直核。", serviceTier: "cache_read_short_prompt", cacheReadPerM: 0.01 }, { description: "社区长提示缓存读取；不是全部输入价格。", serviceTier: "cache_read_long_prompt", contextTokensGt: 100_000, cacheReadPerM: 0.05 }, { description: "社区短提示缓存写 5 分钟/1 小时分别 0.125/0.20，长提示分别 0.625/1；需核对写入时长和提示长度。" }] }),
  },
];

const GEMINI_WINDOW = claim("Gemini 4 的 1,048,576 token 是输入、思考、输出共享窗口；流式/Interactions 与普通非流式输出限制不同，不能当成 1M 输入再加 1M 输出。", "official_claim", GEMINI_CONTEXT);
const GEMINI_CACHE = { description: "Gemini 4 隐式缓存至少需要 4096 token 的重复前缀；折扣不适用于全部输入/输出，服务档和实际命中仍需核对。" };
const ARGON_PATH_CLAIMS = [
  claim("OpenRouter/ZooCode/Windows 用户有编码正评，也报告长思考 upstream idle timeout；这是服务/客户端路径个案，不是统一代码质量评分。", "community_observation", "https://github.com/Zoo-Code-Org/Zoo-Code/issues/2107"),
  claim("OpenRouter/OpenCode 2.3.2、约 115K–167K 长会话出现重复右括号；正文 effort=high 与追评日志 low 不一致，缺原始流对照。", "community_observation", "https://github.com/anomalyco/opencode/issues/64967#issuecomment-7021162656"),
  claim("OpenCode Go 服务/订阅路径、OpenCode 2.3.2/macOS 在工具续轮发生 HTTP 400；Go 是 OpenCode Go 服务，不是 Go 编程语言，也不是 Google 官方 API 路径。", "community_observation", "https://github.com/anomalyco/opencode/issues/64628#issuecomment-6975900291"),
  claim("某 OpenCode Go 服务路径缓存命中随时段变化；不能把厂商缓存折扣当成必然实际命中。", "community_observation", "https://github.com/anomalyco/opencode/issues/55449"),
];

const GEMINI_PROFILES: ProfileData[] = [
  ...(["carbon", "argon"] as const).map((variant): ProfileData => ({
    id: `model:gemini-4-${variant}`, name: `Gemini 4 ${variant === "carbon" ? "Carbon" : "Argon"}`, provider: "Google", modelIds: [`gemini-4-${variant}`], runtimeKinds: ["acp", "antigravity"], preferredRoles: variant === "carbon" ? ["design", "research"] : ["implementation", "research"],
    claims: [claim(variant === "carbon" ? "官方定位为复杂系统架构、科学、安全及密集多模态推理的高难候选；厂商最强推理自述不是独立排名。" : "官方定位为快速、节省 token 的前沿推理，交互式软件工程和执行循环候选。", "official_claim", GEMINI), GEMINI_WINDOW, claim("Thinking 默认 medium、最高 high；不能把其他型号默认档位直接套入。", "official_claim", GEMINI_THINKING), claim("社区目录介绍价 2/10 截至 2026-11-30，2026-12-01 起 4/20；本轮未直核官方价格页，临界日期需复核。", "community_observation", GEMINI_COMMUNITY), ...(variant === "argon" ? ARGON_PATH_CLAIMS : [])],
    price: price(2, 10, "community_observation", GEMINI_COMMUNITY, { expiresAt: "2026-12-01T00:00:00.000Z", conditions: [{ description: "社区记录的介绍价至 2026-11-30；时区/提供方当期条款需复核。", endsAt: "2026-12-01T00:00:00.000Z", serviceTier: "introductory" }, { description: "社区记录的未来基础价，未直核官方价格页，不自动刷新当前报价。", startsAt: "2026-12-01T00:00:00.000Z", inputPerM: 4, outputPerM: 20 }, GEMINI_CACHE] }),
  })),
  {
    id: "model:gemini-4-hydrogen", name: "Gemini 4 Hydrogen", provider: "Google", modelIds: ["gemini-4-hydrogen"], runtimeKinds: ["acp", "antigravity"], preferredRoles: ["implementation", "research"],
    claims: [claim("官方 Cookbook 默认日常型号，基础输入/输出 1.50/7.50；日常编码、多模态和工具 Agent 候选，不代表 OpenDots 已安装相应 Agent 驱动。", "official_claim", GEMINI), GEMINI_WINDOW, claim("Thinking 默认 high，另支持 xhigh；迁移时需核对驱动和默认档变化。", "official_claim", GEMINI_THINKING), claim("材料未统一标为 preview/experimental，但没有后缀也不能单凭名称承诺 GA/SLA。", "official_claim", GEMINI_CONTEXT)],
    price: price(1.5, 7.5, "official_claim", GEMINI, { conditions: [GEMINI_CACHE, { description: "标准服务口径参考；Priority/Flex/Batch、搜索工具、区域和其他服务可能另计。", serviceTier: "standard" }] }),
  },
  {
    id: "model:gemini-3.8-flash", name: "Gemini 3.8 Flash", provider: "Google", modelIds: ["gemini-3.8-flash"], runtimeKinds: ["acp", "antigravity"], preferredRoles: ["implementation"],
    claims: [claim("官方材料面向长程软件工程、Agent 与企业流程；作为继续支持的旧代候选，不能因代号旧就假定实际不可用。", "official_claim", GEMINI_CONTEXT), claim("社区目录为 0.75/3.75，记录 2027-01-01 起翻倍至 1.50/7.50；官方价格页本轮未直核。", "community_observation", GEMINI_COMMUNITY)],
    price: price(0.75, 3.75, "community_observation", GEMINI_COMMUNITY, { expiresAt: "2027-01-01T00:00:00.000Z", conditions: [{ description: "社区记录未来调价；到期前需复核。", startsAt: "2027-01-01T00:00:00.000Z", inputPerM: 1.5, outputPerM: 7.5 }] }),
  },
  {
    id: "model:gemini-3.5-flash-lite", name: "Gemini 3.5 Flash Lite", provider: "Google", modelIds: ["gemini-3.5-flash-lite"], runtimeKinds: ["acp", "antigravity"], preferredRoles: ["mechanical"],
    claims: [claim("官方低延迟、低成本高吞吐定位；分类、抽取、路由和规则明确的重复工作候选。", "official_claim", GEMINI_CONTEXT), claim("0.30/2.50 来自社区目录，本轮未直核官方价格页；仍需考虑实际输出、提示量和执行器。", "community_observation", GEMINI_COMMUNITY)],
    price: price(0.3, 2.5, "community_observation", GEMINI_COMMUNITY),
  },
];

const DEEPSEEK_PATH_CLAIMS = [
  claim("OpenCode Go streaming 服务路径约 40K 前缀、7 天统计出现新会话首请求长尾；这是 OpenCode Go 服务路径的观察，不是 Go 语言问题或 DeepSeek 官方 API 延迟保证。", "community_observation", "https://github.com/anomalyco/opencode/issues/62591"),
  claim("OpenCode Go 服务和另一路 DeepInfra 的长会话出现 DSML 残缺、工具未执行；模型输出与提供方抽取责任未分清，归类工具可靠性风险。", "community_observation", "https://github.com/anomalyco/opencode/issues/50206#issuecomment-6446400196"),
  claim("本地量化 Flash-1017、32K 上下文和特定硬件有吞吐正面实测；不能由速度证明分析正确性、托管 API 性能或项目编码能力。", "community_observation", "https://github.com/zephel01/Abyss/issues/30#issuecomment-6624310879"),
];

const DEEPSEEK_PROFILES: ProfileData[] = ([
  { id: "deepseek-flash", name: "DeepSeek Flash", snapshot: "DeepSeek-V4.1-Flash-1017", input: 0.15, output: 0.6, cache: 0.003, roles: ["implementation", "research", "mechanical"] as ModelRole[] },
  { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro", snapshot: "DeepSeek-V4-Pro-0813", input: 0.66, output: 1.98, cache: 0.022, roles: ["design", "research", "implementation"] as ModelRole[] },
]).map((model): ProfileData => ({
  id: `model:${model.id}`, name: model.name, provider: "DeepSeek", modelIds: [model.id], runtimeKinds: ["acp"], preferredRoles: model.roles,
  claims: [claim(`社区供应商目录将 ${model.id} 映射到 ${model.snapshot}；当前型号/映射和价格尚未由官方页面或实际账号接口独立核实，不当作本机检测快照。`, "community_observation", `${DEEPSEEK_SPECIFIC}/${model.id}.toml`, "unverified"), claim("社区目录标记工具、结构化输出及 low/high/max，默认 high；接口/推理字段/中途 system 更新需按当前驱动核对。", "community_observation", DEEPSEEK_COMMUNITY), claim("供应商层上下文/输出为 1,048,576/393,216，基础模型层部分为 1,000,000/384,000；不能混取大值，使用具体端点和驱动约束。", "community_observation", "https://github.com/anomalyco/models.dev/tree/dev/models/deepseek"), claim("基础价是低峰价；工作日北京时间 09:00–12:00、14:00–18:00 翻倍，排除中国法定节假日，规则需复核；思考 token 按输出计价。", "community_observation", DEEPSEEK_COMMUNITY), claim("deepseek-v4-flash 与 deepseek-v4-flash-vision-exp 在该社区供应商目录标记 deprecated，不作为新默认；历史 Harness 验收不能自动推广到当前别名。", "community_observation", DEEPSEEK_COMMUNITY), ...(model.id === "deepseek-flash" ? DEEPSEEK_PATH_CLAIMS : [])],
  price: price(model.input, model.output, "community_observation", `${DEEPSEEK_SPECIFIC}/${model.id}.toml`, { cacheReadPerM: model.cache, conditions: [{ description: "低峰基础 API 参考价，未直核官方价格页；并非全部请求或所有提供方报价。", serviceTier: "off_peak" }, { description: "社区工作日高峰价翻倍；北京时间 09–12/14–18，即 UTC 01–04/06–10，排除中国法定节假日，实际规则需复核。", weekdays: [1, 2, 3, 4, 5], utcHours: [1, 2, 3, 6, 7, 8, 9], holidayExclusionCode: "CN", factor: 2 }, { description: "缓存价仅用于实际命中的部分；思考 token 按输出单价计费，不能承诺默认缓存命中。" }] }),
}));

/** 时间参数仅给初始化记录用；研究/价格核对日期保持固定，不因重启伪装为新资料。 */
export function builtinModelProfiles(now = CHECKED_AT): ModelProfile[] {
  return copy([...USER_PROFILES, ...CLAUDE_PROFILES, ...GEMINI_PROFILES, ...DEEPSEEK_PROFILES].map((profile) => ({
    avoidRoles: [], requiresSupervision: false, price: null, userNotes: "", ...profile,
    enabled: true, origin: "builtin" as const, createdAt: now, updatedAt: now,
  })));
}

export interface ModelCandidateConstraints {
  preset?: AgentPreset;
  network?: boolean;
  requiresMcp?: boolean;
  requiresResume?: boolean;
  allowedRuntimeIds?: string[];
  allowedModels?: string[];
  preferredRuntimeId?: string;
  preferredModel?: string;
  requireKnownPrice?: boolean;
  maxInputPerM?: number;
  maxOutputPerM?: number;
}

export interface ModelCandidatesInput {
  runtimes: AgentRuntime[];
  profiles: ModelProfile[];
  role: ModelRole;
  targetKind?: "workspace" | "host";
  now: string;
  runtimeId?: string;
  model?: string;
  limit?: number;
  constraints?: ModelCandidateConstraints;
}

export interface ModelCandidatePrice {
  status: "unknown" | "reference" | "expired" | "configured" | "subscription";
  snapshot: ModelPricing | null;
  conditional: boolean;
  reason: string;
}

export interface ModelCandidate {
  runtimeId: string;
  runtimeName: string;
  runtimeKind: AgentRuntime["kind"];
  model: string;
  profileId: string | null;
  profile: ModelProfile | null;
  preferred: boolean;
  requiresSupervision: boolean;
  reasons: string[];
  price: ModelCandidatePrice;
}

export interface ModelCandidateExclusion { runtimeId: string; model?: string; reason: string; }
export interface ModelCandidatesResult {
  status: "ok" | "blocked";
  candidates: ModelCandidate[];
  blockedReason: string | null;
  exclusions: ModelCandidateExclusion[];
}

function candidatePrice(runtime: AgentRuntime, profile: ModelProfile | null, now: number): ModelCandidatePrice {
  if ((runtime.kind === "claude" && runtime.claude?.auth === "subscription") || (runtime.kind === "antigravity" && runtime.antigravity?.auth === "oauth")) {
    return { status: "subscription", snapshot: null, conditional: false, reason: "走订阅或 OAuth 额度，不能据 API 参考价准确估算本任务美元费用。" };
  }
  if (runtime.price) return { status: "configured", snapshot: { ...runtime.price, currency: "USD", unit: "million_tokens", sourceKind: "user_preference", sourceUrl: null, checkedAt: runtime.updatedAt, expiresAt: null, conditions: [] }, conditional: false, reason: "使用该实际执行器上用户配置的提供方单价；这是计价依据，不是本次任务总价或硬封顶。" };
  const snapshot = profile?.price ?? null;
  if (!snapshot || snapshot.inputPerM === null || snapshot.outputPerM === null) return { status: "unknown", snapshot: copy(snapshot), conditional: false, reason: "缺少当前提供方可用单价，费用未知；未知不是零。" };
  const checked = Date.parse(snapshot.checkedAt);
  if (!Number.isFinite(checked) || checked > now) return { status: "unknown", snapshot: copy(snapshot), conditional: snapshot.conditions.length > 0, reason: "价格核对时间无效或晚于本次查询，实际费用待核对。" };
  if (snapshot.expiresAt !== null && (!Number.isFinite(Date.parse(snapshot.expiresAt)) || Date.parse(snapshot.expiresAt) <= now)) return { status: "expired", snapshot: copy(snapshot), conditional: true, reason: "价格参考已到期/进入已知调价边界，须复核；不自动将历史基础价或未来公告价当作当前实际报价。" };
  return { status: "reference", snapshot: copy(snapshot), conditional: snapshot.conditions.length > 0, reason: "仅为对应提供方和服务条件的带来源 API 参考价；实际连接路径、订阅/网关、缓存及条件未全部确认，不能据此承诺任务费用。" };
}

function profileFor(profiles: ModelProfile[], runtime: AgentRuntime, model: string): ModelProfile | null {
  const matches = profiles.filter((profile) => profile.runtimeKinds.includes(runtime.kind) && profile.modelIds.includes(model));
  matches.sort((a, b) => Number(b.origin === "user") - Number(a.origin === "user") || (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
  return matches[0] ?? null;
}

function runtimeProblem(runtime: AgentRuntime, input: ModelCandidatesInput): string | null {
  const constraints = input.constraints ?? {};
  if (!runtime.enabled) return "执行器已停用";
  if (runtime.status.state !== "ready") return `执行器未就绪：${runtime.status.state}`;
  if (constraints.allowedRuntimeIds && !constraints.allowedRuntimeIds.includes(runtime.id)) return "执行器不在本次允许范围";
  const capabilities = runtime.status.capabilities;
  if (!capabilities) return "执行器能力尚未检测，不能从静态资料推断";
  if (runtime.status.supportedLevels.length === 0) return "执行器未报告可用权限档位";
  if (constraints.preset && !runtime.status.supportedLevels.includes(constraints.preset)) return "执行器不支持所需权限档位";
  if (constraints.requiresMcp && !capabilities.reports.supportsMcp) return "执行器不支持本次所需 MCP 工具";
  if (constraints.requiresResume && !capabilities.sessions.resumable) return "执行器不支持本次所需会话恢复";
  if (input.targetKind === "host") {
    if (runtime.kind === "antigravity") return "Antigravity 只支持本机项目任务";
    const preset = constraints.preset ?? "read_only";
    if (runtime.kind === "builtin") {
      const problem = builtinHostTaskProblem(runtime, preset, constraints.network ?? false);
      if (problem) return problem;
    } else {
      const supported = preset === "workspace_write" ? capabilities.execution.hostWorkspaceWrite : preset === "full_access" ? capabilities.execution.hostFullAccess : capabilities.execution.hostReadOnly;
      if (!supported) return "执行器未验证本次电脑任务权限能力";
      if (!runtime.status.supportedLevels.includes(preset)) return "执行器不支持本次电脑任务权限档位";
    }
  }
  if (constraints.network === false && enforcement(runtime, constraints.preset ?? "read_only", false).network !== "blocked") return "本次要求关闭外部联网，但该执行器/权限组合无法保证";
  return null;
}

/** 可用性先于偏好；顺序表达用户/预设偏好，不是模型能力或价格排名。不会自行派发或批准。 */
export function modelCandidates(input: ModelCandidatesInput): ModelCandidatesResult {
  const exclusions: ModelCandidateExclusion[] = [];
  const found: { candidate: ModelCandidate; preference: number; ordinal: number }[] = [];
  const now = Date.parse(input.now);
  const blocked = (reason: string): ModelCandidatesResult => ({ status: "blocked", candidates: [], blockedReason: reason, exclusions });
  if (!Number.isFinite(now)) return blocked("查询时间无效，不能判断价格有效期");
  const limit = input.limit ?? 5;
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) return blocked("候选数量必须为 1 到 50 的整数");
  const constraints = input.constraints ?? {};
  for (const bound of [constraints.maxInputPerM, constraints.maxOutputPerM]) if (bound !== undefined && (!Number.isFinite(bound) || bound < 0)) return blocked("价格约束必须是已知的非负数");
  const selectedRuntimes = input.runtimeId === undefined ? input.runtimes : input.runtimes.filter((runtime) => runtime.id === input.runtimeId);
  if (input.runtimeId !== undefined && selectedRuntimes.length === 0) return blocked("指定执行器不存在或不可用；未自动替换");
  for (const runtime of selectedRuntimes) {
    const problem = runtimeProblem(runtime, input);
    if (problem) { exclusions.push({ runtimeId: runtime.id, reason: problem }); continue; }
    const models = [...new Set(runtime.status.models)].filter((model) => model.trim().length > 0);
    if (models.length === 0) { exclusions.push({ runtimeId: runtime.id, reason: "执行器未报告实际可用模型；不会从默认值或静态资料补造" }); continue; }
    if (input.model !== undefined && !models.includes(input.model)) { exclusions.push({ runtimeId: runtime.id, model: input.model, reason: "指定型号不在执行器实际模型列表；未自动换型" }); continue; }
    for (const model of models) {
      if (input.model !== undefined && model !== input.model) continue;
      if (constraints.allowedModels && !constraints.allowedModels.includes(model)) { exclusions.push({ runtimeId: runtime.id, model, reason: "型号不在本次允许范围" }); continue; }
      const profile = profileFor(input.profiles, runtime, model);
      if (profile && !profile.enabled) { exclusions.push({ runtimeId: runtime.id, model, reason: "对应用户/模型资料已停用，不回退到内置偏好" }); continue; }
      if (profile?.avoidRoles.includes(input.role) && input.model === undefined) { exclusions.push({ runtimeId: runtime.id, model, reason: "用户/资料偏好默认不用于本次角色；用户明确改选可覆盖" }); continue; }
      const pricing = candidatePrice(runtime, profile, now);
      const needsKnownPrice = constraints.requireKnownPrice || constraints.maxInputPerM !== undefined || constraints.maxOutputPerM !== undefined;
      if (needsKnownPrice && pricing.status !== "configured") { exclusions.push({ runtimeId: runtime.id, model, reason: "价格约束需要实际执行器已配置的提供方单价；资料价、未知或订阅费用不能证明满足约束" }); continue; }
      if ((constraints.maxInputPerM !== undefined && pricing.snapshot!.inputPerM! > constraints.maxInputPerM) || (constraints.maxOutputPerM !== undefined && pricing.snapshot!.outputPerM! > constraints.maxOutputPerM)) { exclusions.push({ runtimeId: runtime.id, model, reason: "实际已配置单价超出本次约束" }); continue; }
      const prefersRole = profile?.preferredRoles.includes(input.role) ?? false;
      const preferenceSource = profile?.claims.some((item) => item.sourceKind === "user_preference") ?? false;
      const presetPreferred = (constraints.preferredRuntimeId !== undefined && runtime.id === constraints.preferredRuntimeId) || (constraints.preferredModel !== undefined && model === constraints.preferredModel);
      const explicit = input.model !== undefined || input.runtimeId !== undefined;
      const reasons = ["来自已启用、检测就绪执行器的实际模型列表；此查询不授予执行或费用权限。"];
      if (explicit) reasons.push("符合本次查询指定项；实际执行仍需用户选择或已有授权。");
      if (presetPreferred) reasons.push("符合本次已传入的预设偏好。");
      if (prefersRole) reasons.push(preferenceSource || profile?.origin === "user" ? "符合用户对本次角色的偏好，不能当作通用能力排名。" : "资料将该角色列为候选用途，尚不能替代本项目验收。");
      if (profile?.avoidRoles.includes(input.role)) reasons.push("指定查询覆盖了默认候选过滤，不代表用户已同意更换；实际执行仍需核对已有授权。");
      if (!profile) reasons.push("尚无该型号资料；仅确认实际可用性，能力定位和费用不作推断。");
      if (runtime.defaultModel === model) reasons.push("也是该执行器当前配置的默认型号；默认值没有用于补造模型可用性。");
      if (profile?.requiresSupervision) reasons.push("资料建议明确任务范围、完成清单和监督。");
      const preference = presetPreferred ? 0 : prefersRole && profile?.origin === "user" ? 1 : runtime.defaultModel === model ? 2 : prefersRole && preferenceSource ? profile?.requiresSupervision ? 4 : 3 : prefersRole ? 5 : 6;
      found.push({ ordinal: found.length, preference, candidate: { runtimeId: runtime.id, runtimeName: runtime.name, runtimeKind: runtime.kind, model, profileId: profile?.id ?? null, profile: copy(profile), preferred: presetPreferred || prefersRole, requiresSupervision: profile?.requiresSupervision ?? false, reasons, price: pricing } });
    }
  }
  if (found.length === 0) return blocked(input.model !== undefined || input.runtimeId !== undefined ? "指定执行者未满足实际可用性、目标或约束；未自动采用替代者" : "没有满足实际可用性、目标和约束的候选");
  found.sort((a, b) => a.preference - b.preference || a.ordinal - b.ordinal);
  return { status: "ok", candidates: found.slice(0, limit).map((item) => item.candidate), blockedReason: null, exclusions };
}
