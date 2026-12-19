// SPDX-License-Identifier: GPL-3.0-or-later
import { AgentRuntime, ModelProfile, codexCapabilities, type AgentRuntime as Runtime, type ModelProfile as Profile } from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import { builtinModelProfiles, modelCandidates, type ModelCandidatesInput } from "../src/model-catalog.ts";

const NOW = "2026-11-22T12:00:00.000Z";
const SOL = "gpt-6.1-sol";
const NEXT_SOL = "gpt-6.2-sol";
const NEXT_ASTRA = "gpt-6.2-astra";
const SONNET = "claude-sonnet-5-5";

function runtime(kind: Runtime["kind"] = "codex", models = [SOL], extra: Partial<Runtime> = {}): Runtime {
  const capabilities = codexCapabilities();
  if (kind !== "codex") capabilities.execution = { hostReadOnly: false, hostWorkspaceWrite: false, hostFullAccess: false };
  return AgentRuntime.parse({
    id: `rt:${kind}`, kind, name: kind, source: "builtin", enabled: true, accountId: `acc:${kind}`, defaultModel: null,
    claude: kind === "claude" ? { auth: "api_key", configDir: null, executable: null } : null,
    status: { state: "ready", models, supportedLevels: ["read_only", "workspace_write", "full_access"], capabilities },
    createdAt: NOW, updatedAt: NOW, ...extra,
  });
}

function query(extra: Partial<ModelCandidatesInput> = {}) {
  return modelCandidates({ runtimes: [runtime()], profiles: builtinModelProfiles(NOW), role: "implementation", now: NOW, ...extra });
}

function profile(id: string): Profile { return builtinModelProfiles(NOW).find((item) => item.modelIds.includes(id))!; }

describe("有来源的模型资料", () => {
  it("覆盖用户 6.1/6.2 偏好和具体 Claude/Gemini/DeepSeek 候选，符合正式 schema", () => {
    const profiles = builtinModelProfiles(NOW);
    expect(profiles).toHaveLength(17);
    for (const item of profiles) {
      expect(ModelProfile.parse(item)).toEqual(item);
      expect(item.claims.length).toBeGreaterThan(0);
      expect(item.claims.every((source) => source.checkedAt.startsWith("2026-11-22") && source.sourceUrl)).toBe(true);
    }
    expect(profile("gpt-6.1-astra").preferredRoles).toContain("design");
    expect(profile(SOL).preferredRoles).toContain("implementation");
    expect(profile("gpt-6.1-terra").preferredRoles).toContain("report");
    expect(profile("gpt-6.1-luna").preferredRoles).toContain("mechanical");
    expect(profile(NEXT_SOL).requiresSupervision).toBe(true);
    expect(profile(NEXT_ASTRA).avoidRoles).toContain("design");
    expect(profile("claude-fable-5-2").modelIds).toContain("claude-fable-5-2");
    expect(profile("gemini-4-argon").runtimeKinds).toEqual(["acp", "antigravity"]);
    expect(profile("deepseek-flash").claims[0]!.text).toContain("DeepSeek-V4.1-Flash-1017");
    expect(profiles.some((item) => item.modelIds.includes("deepseek-v4-flash"))).toBe(false);
  });

  it("未知价格不是 0；新建时间不刷新研究日期，资料返回独立副本", () => {
    const later = builtinModelProfiles("2027-01-01T00:00:00.000Z");
    expect(later[0]!.price).toBeNull();
    expect(later[0]!.claims[0]!.checkedAt).toBe("2026-11-22T00:00:00.000Z");
    expect(later.find((item) => item.modelIds.includes(SONNET))!.price!.checkedAt).toBe("2026-11-22T00:00:00.000Z");
    later[0]!.modelIds.push("fake");
    later[0]!.claims[0]!.text = "modified";
    expect(builtinModelProfiles(NOW)[0]!.modelIds).not.toContain("fake");
    expect(builtinModelProfiles(NOW)[0]!.claims[0]!.text).not.toBe("modified");
  });

  it("保留价格来源、缓存纠正、长提示阈值和未来调价，不生成通用估价", () => {
    expect(profile(SONNET).price).toMatchObject({ inputPerM: 2, outputPerM: 10, cacheReadPerM: 0.1, cacheWritePerM: null, sourceKind: "official_claim", currency: "USD", unit: "million_tokens" });
    expect(profile(SONNET).claims.some((item) => item.text.includes("2.1.296"))).toBe(true);
    expect(profile("claude-haiku-5-5").price!.conditions).toContainEqual(expect.objectContaining({ contextTokensGt: 100_000, inputPerM: 0.5, outputPerM: 2.5 }));
    expect(profile("gemini-4-carbon").price).toMatchObject({ sourceKind: "community_observation", expiresAt: "2026-12-01T00:00:00.000Z" });
    expect(profile("gemini-4-carbon").price!.conditions).toContainEqual(expect.objectContaining({ startsAt: "2026-12-01T00:00:00.000Z", inputPerM: 4, outputPerM: 20 }));
    expect(profile("gemini-3.8-flash").price!.conditions).toContainEqual(expect.objectContaining({ startsAt: "2027-01-01T00:00:00.000Z", inputPerM: 1.5, outputPerM: 7.5 }));
    expect(profile("gemini-4-hydrogen").claims.some((item) => item.text.includes("共享窗口"))).toBe(true);
    expect(profile("deepseek-flash").price!.conditions).toContainEqual(expect.objectContaining({ factor: 2, weekdays: [1, 2, 3, 4, 5], utcHours: [1, 2, 3, 6, 7, 8, 9], holidayExclusionCode: "CN" }));
  });

  it("社区个案、官方定位及用户偏好分开，OpenCode Go 不冒充语言或官方 API", () => {
    expect(profile(SOL).claims.some((item) => item.sourceKind === "community_observation" && item.text.includes("反例"))).toBe(true);
    expect(profile("claude-opus-5-5").claims.filter((item) => item.sourceKind === "community_observation").some((item) => item.text.includes("反例"))).toBe(true);
    const argon = profile("gemini-4-argon").claims.find((item) => item.sourceUrl?.includes("64628"))!;
    expect(argon.sourceKind).toBe("community_observation");
    expect(argon.text).toContain("OpenCode Go 服务");
    expect(argon.text).toContain("不是 Go 编程语言");
    expect(argon.text).toContain("不是 Google 官方 API");
    const flash = profile("deepseek-flash").claims.find((item) => item.sourceUrl?.includes("62591"))!;
    expect(flash.text).toContain("不是 Go 语言问题或 DeepSeek 官方 API");
    expect(profile(NEXT_SOL).claims.find((item) => item.sourceUrl?.includes("62753"))!.text).toContain("模型回答前");
  });
});

describe("实际候选过滤", () => {
  it("静态资料和 runtime 默认值不能制造可用模型；空环境明确 blocked", () => {
    expect(query({ runtimes: [] })).toMatchObject({ status: "blocked", candidates: [] });
    const result = query({ runtimes: [runtime("codex", [], { defaultModel: SOL })] });
    expect(result).toMatchObject({ status: "blocked", candidates: [] });
    expect(result.exclusions[0]!.reason).toContain("不会从默认值");
  });

  it.each(["unknown", "needs_auth", "not_installed", "error"] as const)("不推荐未就绪执行器：%s", (state) => {
    const rt = runtime(); rt.status.state = state;
    expect(query({ runtimes: [rt] }).status).toBe("blocked");
  });

  it("停用、能力未检测、无权限信息都不据品牌补齐", () => {
    const disabled = runtime("codex", [SOL], { enabled: false });
    const missing = runtime(); missing.status.capabilities = null;
    const noLevels = runtime(); noLevels.status.supportedLevels = [];
    for (const rt of [disabled, missing, noLevels]) expect(query({ runtimes: [rt] }).status).toBe("blocked");
  });

  it("host 按实际权限能力过滤，Claude 的项目可用性不推广到电脑任务", () => {
    const claude = runtime("claude", [SONNET]);
    expect(query({ runtimes: [claude], targetKind: "workspace", role: "design" }).status).toBe("ok");
    expect(query({ runtimes: [claude], targetKind: "host", role: "design" }).status).toBe("blocked");
    const readOnly = runtime(); readOnly.status.capabilities!.execution.hostWorkspaceWrite = false;
    expect(query({ runtimes: [readOnly], targetKind: "host" }).status).toBe("ok");
    expect(query({ runtimes: [readOnly], targetKind: "host", constraints: { preset: "workspace_write" } }).status).toBe("blocked");
  });

  it("权限、断网、工具、恢复和允许范围约束均先于偏好", () => {
    expect(query({ constraints: { preset: "ask" } }).status).toBe("blocked");
    expect(query({ runtimes: [runtime("claude", [SONNET])], constraints: { network: false } }).status).toBe("blocked");
    expect(query({ constraints: { network: false } }).status).toBe("ok");
    const noMcp = runtime(); noMcp.status.capabilities!.reports.supportsMcp = false;
    expect(query({ runtimes: [noMcp], constraints: { requiresMcp: true } }).status).toBe("blocked");
    const noResume = runtime(); noResume.status.capabilities!.sessions.resumable = false;
    expect(query({ runtimes: [noResume], constraints: { requiresResume: true } }).status).toBe("blocked");
    expect(query({ constraints: { allowedRuntimeIds: [] } }).status).toBe("blocked");
    expect(query({ constraints: { allowedModels: [] } }).status).toBe("blocked");
  });

  it("指定模型/执行器不可用就 blocked，不返回其他可用项替代", () => {
    expect(query({ model: "unavailable", runtimes: [runtime("codex", [SOL, NEXT_SOL])] })).toMatchObject({ status: "blocked", candidates: [], blockedReason: expect.stringContaining("未自动") });
    expect(query({ runtimeId: "not-installed" })).toMatchObject({ status: "blocked", candidates: [] });
    expect(query({ model: "6.1 sol" })).toMatchObject({ status: "blocked", candidates: [] });
    const rt = runtime("codex", [SOL, NEXT_SOL]);
    expect(query({ runtimeId: rt.id, model: NEXT_SOL, runtimes: [rt] }).candidates.map((item) => item.model)).toEqual([NEXT_SOL]);
  });

  it("实际列表中的未收录型号可以说明未知，不编造价格或能力", () => {
    const result = query({ runtimes: [runtime("codex", ["actual-custom-model"])] });
    expect(result.candidates[0]).toMatchObject({ model: "actual-custom-model", profile: null, profileId: null, price: { status: "unknown", snapshot: null } });
    expect(result.candidates[0]!.reasons.join(" ")).toContain("尚无该型号资料");
  });
});

describe("用户选择、预设与资料偏好", () => {
  it("用户日常 6.1 Sol 在需监督的 6.2 Sol 前；预设/已配置默认可优先", () => {
    const rt = runtime("codex", [NEXT_SOL, SOL]);
    expect(query({ runtimes: [rt] }).candidates.map((item) => item.model)).toEqual([SOL, NEXT_SOL]);
    expect(query({ runtimes: [rt], constraints: { preferredModel: NEXT_SOL } }).candidates[0]!.model).toBe(NEXT_SOL);
    rt.defaultModel = NEXT_SOL;
    expect(query({ runtimes: [rt] }).candidates[0]!.model).toBe(NEXT_SOL);
    expect(query({ runtimes: [rt] }).candidates[0]!.requiresSupervision).toBe(true);
  });

  it("默认避用 6.2 Astra 设计；指定查询可查看，但不构成用户更换授权", () => {
    const rt = runtime("codex", [NEXT_ASTRA, "gpt-6.1-astra"]);
    expect(query({ runtimes: [rt], role: "design" }).candidates.map((item) => item.model)).toEqual(["gpt-6.1-astra"]);
    const explicit = query({ runtimes: [rt], role: "design", model: NEXT_ASTRA });
    expect(explicit.candidates[0]!.model).toBe(NEXT_ASTRA);
    expect(explicit.candidates[0]!.reasons.join(" ")).toContain("符合本次查询指定项；实际执行仍需用户选择或已有授权");
    expect(explicit.candidates[0]!.reasons.join(" ")).toContain("指定查询覆盖了默认候选过滤，不代表用户已同意更换");
  });

  it("用户资料覆盖内置，停用后不回落内置或凭空丢掉偏好", () => {
    const user: Profile = { ...profile(SOL), id: "user:sol", origin: "user", enabled: false };
    expect(query({ profiles: [...builtinModelProfiles(NOW), user] })).toMatchObject({ status: "blocked", candidates: [] });
    user.enabled = true; user.preferredRoles = ["research"]; user.avoidRoles = [];
    expect(query({ profiles: [...builtinModelProfiles(NOW), user], role: "research" }).candidates[0]).toMatchObject({ profileId: "user:sol", preferred: true });
  });

  it("候选顺序仅表达偏好，保留实际模型字符串、去重、限制数量且不改输入", () => {
    const rt = runtime("codex", ["actual-one", "actual-two", "actual-one", "actual-three"]);
    const profiles = builtinModelProfiles(NOW);
    const before = JSON.stringify({ rt, profiles });
    expect(query({ runtimes: [rt], profiles, limit: 2 }).candidates.map((item) => item.model)).toEqual(["actual-one", "actual-two"]);
    const result = query({ runtimes: [runtime()], profiles }); result.candidates[0]!.profile!.claims[0]!.text = "mutated";
    expect(JSON.stringify({ rt, profiles })).toBe(before);
    expect(query({ limit: 0 }).status).toBe("blocked");
    expect(query({ limit: 51 }).status).toBe("blocked");
  });
});

describe("候选费用状态与约束", () => {
  it("API 参考价格不直接成为当前提供方费用，更不成为总价封顶", () => {
    const result = query({ runtimes: [runtime("claude", [SONNET])] });
    expect(result.candidates[0]!.price).toMatchObject({ status: "reference", conditional: true, snapshot: { sourceKind: "official_claim", inputPerM: 2, outputPerM: 10 } });
    expect(result.candidates[0]!.price.reason).toContain("实际连接路径");
    expect(query({ runtimes: [runtime("claude", [SONNET])], constraints: { requireKnownPrice: true } }).status).toBe("blocked");
  });

  it("参考价到期后明确过期，不按基础价或未来公告价静默计费", () => {
    const result = query({ runtimes: [runtime("acp", ["gemini-4-carbon"])], now: "2026-12-01T00:00:00.000Z" });
    expect(result.candidates[0]!.price.status).toBe("expired");
    expect(result.candidates[0]!.price.snapshot!.inputPerM).toBe(2);
    expect(query({ now: "not-a-date" }).status).toBe("blocked");
  });

  it("订阅费用保持未知；不把 API 参考价当作订阅开销", () => {
    const rt = runtime("claude", [SONNET]); rt.claude!.auth = "subscription";
    expect(query({ runtimes: [rt] }).candidates[0]!.price).toMatchObject({ status: "subscription", snapshot: null });
    expect(query({ runtimes: [rt], constraints: { maxInputPerM: 5 } }).status).toBe("blocked");
  });

  it("只用实际用户配置价满足价格约束，明确配置的零与未知不同", () => {
    const rt = runtime("codex", [SOL], { price: { inputPerM: 1, outputPerM: 2, cacheReadPerM: 0.1, cacheWritePerM: 0.2 } });
    const result = query({ runtimes: [rt], constraints: { requireKnownPrice: true, maxInputPerM: 1, maxOutputPerM: 2 } });
    expect(result.candidates[0]!.price).toMatchObject({ status: "configured", snapshot: { inputPerM: 1, outputPerM: 2, sourceKind: "user_preference" } });
    expect(query({ runtimes: [rt], constraints: { maxOutputPerM: 1 } }).status).toBe("blocked");
    expect(query({ runtimes: [rt], constraints: { maxInputPerM: -1 } }).status).toBe("blocked");
    rt.price = { inputPerM: 0, outputPerM: 0, cacheReadPerM: 0, cacheWritePerM: 0 };
    expect(query({ runtimes: [rt], constraints: { maxInputPerM: 0 } }).candidates[0]!.price).toMatchObject({ status: "configured", snapshot: { inputPerM: 0 } });
    expect(query().candidates[0]!.price).toMatchObject({ status: "unknown", snapshot: null });
  });
});
