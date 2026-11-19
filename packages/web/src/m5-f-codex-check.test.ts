// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 5 F 块的网页，设置 → 外部智能体 → Codex 卡片（m5-spec 3.3、11.2）："给 Dot 当大脑"一行显示 dotToolCheck 的结论，
// "重新核对"按钮。按钮走单独的接口 POST /runtimes/rt:codex/dot-tool-check（A 块收尾）：按 Dot 用的模型重跑，不再重新检测 Codex。
import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { DEFAULT_SETTINGS } from "@opendots/contracts";
import type { AgentRuntime, DotToolCheck } from "@opendots/contracts";
import { createApiClient } from "./api/client.ts";
import { qk } from "./api/keys.ts";
import { runtimeCalls } from "./api/runtimes.ts";
import { RuntimeCard } from "./pages/settings/RuntimeCard.tsx";
import type { RuntimeCardEnv } from "./pages/settings/RuntimeCard.tsx";
import { canRecheckDotTools, dotToolCheckText, dotToolCheckView, showDotToolCheck } from "./pages/settings/dotToolCheck.ts";
import { runtime } from "./test/fixtures.ts";
import { ssr } from "./test/ssr.ts";

const AT = "2026-11-19T01:00:00.000Z";
const check = (over: Partial<DotToolCheck> = {}): DotToolCheck => ({
  version: "0.169.0",
  model: "gpt-5.5-codex",
  configFingerprint: "f",
  ok: true,
  visibleTools: ["dot_reply"],
  message: null,
  checkedAt: AT,
  ...over,
});
const codex = (status: Partial<AgentRuntime["status"]> = {}, over: Partial<AgentRuntime> = {}) =>
  runtime({ ...over, status: { ...runtime().status, ...status } });

describe("结论", () => {
  it("只有启用着的 Codex 有这一行", () => {
    expect(showDotToolCheck(codex())).toBe(true);
    expect(showDotToolCheck(codex({}, { enabled: false }))).toBe(false);
    expect(showDotToolCheck(codex({}, { kind: "claude" }))).toBe(false);
  });

  it("过了：绿点、版本、按哪个模型核对；没过：红点、原因", () => {
    const ok = dotToolCheckView(codex({ dotToolCheck: check() }), false);
    expect(ok.kind).toBe("run");
    expect(ok.text).toContain("Codex 0.169.0 按你的配置在本机模拟核对过，只剩 Dot 的工具");
    expect(ok.text).toContain("按模型 gpt-5.5-codex 核对");
    const bad = dotToolCheckView(codex({ dotToolCheck: check({ ok: false, message: "还看得到 shell、apply_patch" }) }), false);
    expect(bad.kind).toBe("err");
    expect(bad.text).toContain("自带工具关不干净：还看得到 shell、apply_patch");
    // 按没过的种类给下一步（网页审查 F-04）：没跑成的写“没核对成”，接着写重新核对
    const timeout = dotToolCheckView(codex({ dotToolCheck: check({ ok: false, message: "核对超时（120000 毫秒）", failure: "not_run" }) }), false);
    expect(timeout.kind).toBe("err");
    expect(timeout.text).toContain("没核对成：核对超时（120000 毫秒）");
    expect(timeout.text).not.toContain("关不干净");
    expect(timeout.text).toMatch(/按模型 gpt-5\.5-codex 核对。点“重新核对”再试一次$/);
    const extra = dotToolCheckView(codex({ dotToolCheck: check({ ok: false, message: "多出来的工具：js_repl", failure: "extra_tools", extraTools: ["js_repl"] }) }), false);
    expect(extra.text).toContain("Codex 0.169.0 的自带工具关不干净：js_repl");
    expect(extra.text).toMatch(/在 Codex 的配置里关掉它，再“重新核对”$/);
  });

  it("没核对过、版本对不上、正在检测、不能用", () => {
    expect(dotToolCheckView(codex({ dotToolCheck: null }), false)).toMatchObject({ kind: "wait" });
    expect(dotToolCheckView(codex({ dotToolCheck: null }), false).text).toContain("检测完会自动核对");
    const stale = dotToolCheckView(codex({ version: "0.170.0", dotToolCheck: check() }), false);
    expect(stale.text).toBe("核对的是 Codex 0.169.0，现在是 0.170.0：会自动重跑，一直没变就点“重新核对”");
    expect(dotToolCheckView(codex(), true)).toEqual({ kind: "todo", text: "正在重新检测 Codex，检测完自动核对……" });
    expect(dotToolCheckView(codex(), false, true)).toEqual({ kind: "todo", text: dotToolCheckText.rechecking });
    expect(dotToolCheckView(codex({ state: "needs_auth" }), false)).toEqual({ kind: "idle", text: "Codex 能用以后会自动核对" });
  });
});

describe("卡片", () => {
  const card = (rt: AgentRuntime) => {
    const env: RuntimeCardEnv = { system: undefined, settings: DEFAULT_SETTINGS, secretListId: "secrets" };
    return ssr((qc) => qc.setQueryData(qk.runtimes(), { items: [rt], nextCursor: null }))(createElement(RuntimeCard, { rt, env }));
  };

  it("Codex 卡片上有这一行和“重新核对”按钮，不出现程序用的字段名", () => {
    const out = card(codex({ dotToolCheck: check() }));
    expect(out).toContain(dotToolCheckText.label);
    expect(out).toContain("只剩 Dot 的工具");
    expect(out).toContain('class="st st-run"');
    expect(out).toMatch(new RegExp(`<button[^>]*title="${dotToolCheckText.recheckNote}"[^>]*>${dotToolCheckText.recheck}</button>`));
    expect(out).not.toMatch(/<button[^>]*disabled=""[^>]*>重新核对<\/button>/);
    expect(out).not.toContain("dotToolCheck");
    expect(out).not.toContain("configFingerprint");
  });

  it("Codex 不能用、不知道版本时“重新核对”点不了，提示先检测", () => {
    expect(canRecheckDotTools(codex())).toBe(true);
    expect(canRecheckDotTools(codex({ state: "needs_auth" }))).toBe(false);
    expect(canRecheckDotTools(codex({ version: null }))).toBe(false);
    const out = card(codex({ state: "not_installed", dotToolCheck: null }));
    expect(out).toMatch(new RegExp(`<button[^>]*disabled=""[^>]*title="${dotToolCheckText.recheckBlocked}"[^>]*>${dotToolCheckText.recheck}</button>`));
  });

  it("没过的写原因；停用的、别的智能体没有这一行", () => {
    expect(card(codex({ dotToolCheck: check({ ok: false, message: "还看得到 shell" }) }))).toContain("自带工具关不干净：还看得到 shell");
    expect(card(codex({}, { enabled: false }))).not.toContain(dotToolCheckText.label);
    expect(card(codex({}, { id: "rt_1", kind: "acp", name: "my-agent", source: "local" }))).not.toContain(dotToolCheckText.label);
  });

  it("“重新核对”走单独的接口：POST /runtimes/rt:codex/dot-tool-check（不是命令，不带 commandId），等回来的结论", async () => {
    const calls: { url: string; method: string | undefined; body: Record<string, unknown> }[] = [];
    const result = { runtimeId: "rt:codex", dotToolCheck: check({ ok: false, message: "多出来的工具：exec" }) };
    const fetch = (async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method, body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
      return new Response(JSON.stringify(result), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof globalThis.fetch;
    const api = createApiClient({ fetch });
    expect(await runtimeCalls.dotToolRecheck(api, "rt:codex")).toEqual(result);
    expect(calls[0]).toMatchObject({ url: "/api/v1/runtimes/rt%3Acodex/dot-tool-check", method: "POST" });
    expect(calls[0]?.body.commandId).toBeUndefined();
  });
});
