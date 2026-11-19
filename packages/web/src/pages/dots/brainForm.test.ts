// SPDX-License-Identifier: GPL-3.0-or-later
// Dot 的大脑（m5-spec 2.1、11.2）：表单状态 ↔ dot.create、dot.update 的请求体，换大脑要不要确认，
// 条目能不能选（用不了的写原因），模型和强度的选项，头部的"Codex · 模型 · 强度"。
// 请求体按 contracts 的命令 schema 校验；发出去的请求用假的 fetch 看（服务端的外部大脑还没合进来）。
import { describe, expect, it } from "vitest";
import { CommandBody } from "@opendots/contracts";
import type { Dot } from "@opendots/contracts";
import { createApiClient } from "../../api/client.ts";
import { commands } from "../../api/commands.ts";
import { dot, runtime } from "../../test/fixtures.ts";
import { brainEffortOptions, brainModelOptions, brainRuntimeFix, brainRuntimeOptions, brainRuntimeReason, brainSummary, brainUserInstructionsHint } from "./brainForm.ts";
import { EMPTY_DOT_FORM, brainChanged, brainOf, dotCreateBody, dotFormIssues, dotUpdateBody, formFromDot } from "./dotForm.ts";
import type { DotFormState } from "./dotForm.ts";

const codexForm: DotFormState = { ...EMPTY_DOT_FORM, name: "后端", brainKind: "codex", runtimeId: "rt:codex", provider: "", modelId: "" };
const codexDot = (over: Partial<Dot> = {}): Dot =>
  dot({ model: null, brain: { kind: "codex", runtimeId: "rt:codex", model: "gpt-5.5-codex", effort: "high", contextWindow: null, readOnlyCommandsAck: false }, ...over });

/** 请求体照 contracts 的命令 schema 解析得过（和服务端校验的是同一份）。 */
function parses(type: "dot.create" | "dot.update", payload: unknown): boolean {
  return CommandBody.safeParse({ type, payload }).success;
}

describe("新建：dot.create 的请求体", () => {
  it("外部大脑：model 为 null，brain 带条目、模型、强度、窗口（空的写 null）", () => {
    const body = dotCreateBody({ ...codexForm, brainModel: "gpt-5.5-mini", brainEffort: "", brainContextWindow: 200000.2 });
    expect(body.model).toBeNull();
    expect(body.brain).toEqual({ kind: "codex", runtimeId: "rt:codex", model: "gpt-5.5-mini", effort: null, contextWindow: 200000, readOnlyCommandsAck: false });
    expect(parses("dot.create", body)).toBe(true);
  });
  it("直接调模型 API（默认）：请求体和以前一样，不带 brain", () => {
    const body = dotCreateBody({ ...EMPTY_DOT_FORM, name: "后端", modelId: "claude-sonnet-4-5" });
    expect("brain" in body).toBe(false);
    expect(body.model?.modelId).toBe("claude-sonnet-4-5");
  });
  it("外部大脑不要供应商和模型编号，要选条目；API 大脑照旧要", () => {
    expect(dotFormIssues({ ...codexForm, runtimeId: "" }).map((x) => x.field)).toEqual(["runtimeId"]);
    expect(dotFormIssues(codexForm)).toEqual([]);
    expect(dotFormIssues({ ...codexForm, brainContextWindow: 0 }).map((x) => x.field)).toEqual(["brainContextWindow"]);
    expect(dotFormIssues({ ...EMPTY_DOT_FORM, name: "后端" }).map((x) => x.field)).toContain("modelId");
  });
});

describe("修改：dot.update 只带改过的", () => {
  it("外部大脑的 Dot 读进表单，原样写回没有改动", () => {
    const d = codexDot();
    const f = formFromDot(d);
    expect(f).toMatchObject({ brainKind: "codex", runtimeId: "rt:codex", brainModel: "gpt-5.5-codex", brainEffort: "high", brainContextWindow: null });
    expect(dotUpdateBody(d, f)).toBeNull();
    expect(brainChanged(d, f)).toBe(false);
  });
  it("API 换成 Codex：带 brain 和 model: null；要确认", () => {
    const d = dot();
    const f = { ...formFromDot(d), brainKind: "codex" as const, runtimeId: "rt:codex" };
    const body = dotUpdateBody(d, f)!;
    expect(body.model).toBeNull();
    expect(body.brain).toMatchObject({ kind: "codex", runtimeId: "rt:codex", model: null, effort: null });
    expect(brainChanged(d, f)).toBe(true);
    expect(parses("dot.update", { dotId: d.id, ...body })).toBe(true);
  });
  it("只改外部大脑的强度也算换大脑（要确认）；model 原来就是 null，不带", () => {
    const d = codexDot();
    const f = { ...formFromDot(d), brainEffort: "low" };
    expect(dotUpdateBody(d, f)).toEqual({ brain: { ...d.brain, effort: "low" } });
    expect(brainChanged(d, f)).toBe(true);
  });
  it("Codex 换回 API：带 model 和 brain {kind: api}", () => {
    const d = codexDot();
    const f = { ...formFromDot(d), brainKind: "api" as const, provider: "anthropic", modelId: "claude-sonnet-4-5" };
    const body = dotUpdateBody(d, f)!;
    expect(body.brain).toEqual({ kind: "api" });
    expect(body.model?.modelId).toBe("claude-sonnet-4-5");
    expect(parses("dot.update", { dotId: d.id, ...body })).toBe(true);
  });
  it("API 大脑只改模型：照旧，不算换大脑，不弹确认", () => {
    const d = dot();
    const f = { ...formFromDot(d), modelId: "another-model" };
    const body = dotUpdateBody(d, f)!;
    expect(body.model?.modelId).toBe("another-model");
    expect("brain" in body).toBe(false);
    expect(brainChanged(d, f)).toBe(false);
  });
  it("老数据没有 brain：算 API 大脑", () => {
    const old = { ...dot() } as Partial<Dot>;
    delete old.brain;
    expect(formFromDot(old as Dot).brainKind).toBe("api");
    expect(brainOf(formFromDot(old as Dot))).toEqual({ kind: "api" });
  });
});

describe("发出去的请求（假的 fetch）", () => {
  it("新建外部大脑的 Dot：POST /api/v1/dots，请求体带 brain、model 为 null 和 commandId", async () => {
    const sent: { url: string; method: string; body: unknown }[] = [];
    const api = createApiClient({
      newCommandId: () => "cmd_1",
      fetch: (async (url: string, init?: RequestInit) => {
        sent.push({ url, method: init?.method ?? "GET", body: JSON.parse(String(init?.body)) });
        return new Response(JSON.stringify({ commandId: "cmd_1", sequence: 3, result: { dotId: "dot_9" } }), { status: 200 });
      }) as typeof fetch,
    });
    const spec = commands.dotCreate(dotCreateBody({ ...codexForm, brainKind: "claude", runtimeId: "rt:claude" }));
    const res = await api.command(spec.method, spec.path, spec.body);
    expect(res.result).toEqual({ dotId: "dot_9" });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ url: "/api/v1/dots", method: "POST" });
    expect(sent[0]!.body).toMatchObject({ model: null, brain: { kind: "claude", runtimeId: "rt:claude" }, commandId: "cmd_1" });
  });
});

describe("条目能不能承载 Dot（第 11.2 节）", () => {
  it("已停用、没装、没登录、出错的不行，写原因", () => {
    expect(brainRuntimeReason(runtime())).toBeNull();
    expect(brainRuntimeReason(runtime({ enabled: false }))).toBe("已停用");
    expect(brainRuntimeReason(runtime({ status: { ...runtime().status, state: "not_installed" } }))).toBe("没装");
    expect(brainRuntimeReason(runtime({ status: { ...runtime().status, state: "needs_auth" } }))).toBe("没登录");
    expect(brainRuntimeReason(runtime({ status: { ...runtime().status, state: "error", message: "启动失败" } }))).toBe("出错：启动失败");
  });
  it("用不了的给去条目卡片处理的链接，文字按原因写（网页审查 FORM-1）", () => {
    const st = runtime().status;
    const fix = (rt: Parameters<typeof brainRuntimeFix>[0]) => brainRuntimeFix(rt)?.label;
    expect(brainRuntimeFix(runtime())).toBeNull();
    expect(fix(runtime({ enabled: false }))).toBe("去外部智能体里启用");
    expect(fix(runtime({ status: { ...st, state: "not_installed" } }))).toBe("去外部智能体里看怎么装");
    expect(fix(runtime({ status: { ...st, state: "needs_auth" } }))).toBe("去外部智能体里看怎么登录");
    expect(fix(runtime({ status: { ...st, state: "error", message: "x" } }))).toBe("去外部智能体里看看");
    expect(brainRuntimeFix(runtime({ status: { ...st, dotToolCheck: null } }))).toEqual({ label: "去外部智能体里重新核对", href: "#/settings/runtimes/rt%3Acodex" });
  });
  it("Codex 的 dotToolCheck 不过、没核对过、核对的版本不对都不行；不过的写要勾退路才能选（D-308）；Claude 不看它", () => {
    const st = runtime().status;
    const failed = runtime({ status: { ...st, dotToolCheck: { ...st.dotToolCheck!, ok: false, message: "多出了 shell 工具" } } });
    expect(brainRuntimeReason(failed)).toBe(
      "Codex 0.169.0 的自带工具关不干净：多出了 shell 工具。先在 Codex 的配置里关掉它，再到外部智能体里“重新核对”；也可以勾上下面的“我知道它可能执行只读命令”，不执行命令只靠提示词",
    );
    expect(brainRuntimeReason(failed, true)).toBeNull();
    // 版本不对：写上次核对的是哪个版本（网页审查 F-04）
    expect(brainRuntimeReason(runtime({ status: { ...st, version: "0.170.0" } }))).toBe(
      "还没核对过 Codex 0.170.0 的自带工具能不能关掉（上次核对的是 0.169.0，版本变了要重新核对）",
    );
    expect(brainRuntimeReason(runtime({ status: { ...st, dotToolCheck: null } }))).toContain("还没核对过");
    expect(brainRuntimeReason(runtime({ id: "rt:claude", kind: "claude", status: { ...st, dotToolCheck: null } }))).toBeNull();
  });
  it("只列这一种的条目（ACP 不能当大脑）；订阅登录的 Claude 条目标出来", () => {
    const list = [
      runtime(),
      runtime({ id: "rt:claude", kind: "claude", name: "Claude Code", claude: { auth: "subscription", configDir: null, executable: null } }),
      runtime({ id: "rt:acp", kind: "acp", name: "dsh" }),
    ];
    expect(brainRuntimeOptions(list, "codex").map((o) => o.id)).toEqual(["rt:codex"]);
    expect(brainRuntimeOptions(list, "claude")).toEqual([{ id: "rt:claude", name: "Claude Code", reason: null, subscription: true, fallback: false, fix: null }]);
    expect(brainRuntimeOptions(undefined, "codex")).toEqual([]);
  });
});

describe("模型、强度和头部", () => {
  it("模型：'用默认'（写上条目的默认模型）加探测到的；已经填了但探测结果里没有的也留着", () => {
    expect(brainModelOptions(runtime(), "").map((o) => o.label)).toEqual(["用默认（gpt-5.5-codex）", "gpt-5.5-codex", "gpt-5.5-mini"]);
    expect(brainModelOptions(runtime(), "old-model").map((o) => o.value)).toEqual(["", "gpt-5.5-codex", "gpt-5.5-mini", "old-model"]);
    expect(brainModelOptions(null, "")).toEqual([{ value: "", label: "用默认" }]);
  });
  it("强度：'用默认'加条目的；Claude 没探测到就只有'用默认'（表单不显示这一行）", () => {
    expect(brainEffortOptions(runtime(), "").map((o) => o.value)).toEqual(["", "low", "medium", "high"]);
    expect(brainEffortOptions(runtime({ kind: "claude", status: { ...runtime().status, efforts: [] } }), "")).toHaveLength(1);
  });
  it("头部：'Codex · 模型 · 强度'；没选模型写条目的默认模型，没选强度不写；API 大脑写模型编号", () => {
    expect(brainSummary(codexDot().brain, null)).toBe("Codex · gpt-5.5-codex · high");
    expect(brainSummary({ kind: "claude", runtimeId: "rt:claude", model: null, effort: null, contextWindow: null, readOnlyCommandsAck: false }, null, { defaultModel: "claude-opus-4-5" })).toBe(
      "Claude · claude-opus-4-5",
    );
    expect(brainSummary({ kind: "claude", runtimeId: "x", model: null, effort: null, contextWindow: null, readOnlyCommandsAck: false }, null)).toBe("Claude · 默认模型");
    expect(brainSummary({ kind: "api" }, "claude-sonnet-4-5")).toBe("claude-sonnet-4-5");
  });
});

describe("用户级 AGENTS.md 的提醒（m5-spec 2.16，D-314）", () => {
  it("选 Codex、CODEX_HOME 里有生效的文件：写出路径，说明关不掉、只靠提示词", () => {
    const hint = brainUserInstructionsHint("codex", { path: "/home/u/.codex/AGENTS.md" });
    expect(hint).toContain("/home/u/.codex/AGENTS.md 会被 Codex 带进这个 Dot 的上下文");
    expect(hint).toContain("每一轮重新读");
    expect(hint).toContain("只靠提示词");
  });
  it("没有文件、还没查到、不是 Codex：不提醒", () => {
    expect(brainUserInstructionsHint("codex", null)).toBeNull();
    expect(brainUserInstructionsHint("codex", undefined)).toBeNull();
    expect(brainUserInstructionsHint("claude", { path: "/x/AGENTS.md" })).toBeNull();
    expect(brainUserInstructionsHint("api", { path: "/x/AGENTS.md" })).toBeNull();
  });
});
