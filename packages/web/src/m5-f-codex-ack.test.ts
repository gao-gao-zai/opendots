// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 5 F 块的网页，Codex 的退路（D-308，m5-spec 第 16 节第 23 题、11.2）：每个 Dot 单独勾"我知道它可能执行只读命令"
// （brain.readOnlyCommandsAck，只能在网页上勾）。没勾时核对没过的 Codex 条目灰着；勾了能选，写"不执行命令只靠提示词"。
// 只改勾选、窗口覆盖不接替，不弹"换大脑"的确认框。
import { describe, expect, it } from "vitest";
import { createElement } from "react";
import type { QueryClient } from "@tanstack/react-query";
import type { Dot } from "@opendots/contracts";
import { qk } from "./api/keys.ts";
import { brainText } from "./i18n/zh.ts";
import { BrainCard } from "./pages/dots/BrainCard.tsx";
import { brainRuntimeHint, brainRuntimeOptions, codexToolCheckFailed } from "./pages/dots/brainForm.ts";
import { DotForm } from "./pages/dots/DotForm.tsx";
import { brainNeedsHandover, dotReadOnlyAck, dotUpdateBody, formFromDot } from "./pages/dots/dotForm.ts";
import { brainView, dot, runtime } from "./test/fixtures.ts";
import { emptyPage, ssr } from "./test/ssr.ts";

const st = runtime().status;
const failedCheck = { ...st.dotToolCheck!, ok: false, message: "多出了 exec 工具" };
const failed = runtime({ id: "rt_bad", name: "工作机的 Codex", status: { ...st, dotToolCheck: failedCheck } });
const good = runtime();
const fill = (qc: QueryClient) => {
  qc.setQueryData(qk.projects(), emptyPage);
  qc.setQueryData(qk.runtimes(), { items: [good, failed] });
};
const codexDot = (runtimeId: string, ack: boolean): Dot =>
  dot({ model: null, brain: { kind: "codex", runtimeId, model: null, effort: null, contextWindow: null, readOnlyCommandsAck: ack } });

/** 条目那一行（label 里带名字的那个 set-pick）。 */
function runtimeRow(html: string, name: string): string {
  const rows = html.split('<label class="set-row set-pick').filter((r) => r.includes('name="brain-runtime"'));
  return rows.find((r) => r.includes(`>${name}<`)) ?? "";
}

describe("Codex 退路的勾选（D-308）", () => {
  it("只有'核对过、没通过'能靠勾选放行；没核对过、版本对不上的不行", () => {
    expect(codexToolCheckFailed(failed)).toBe(true);
    expect(codexToolCheckFailed(good)).toBe(false);
    expect(codexToolCheckFailed(runtime({ status: { ...st, dotToolCheck: null } }))).toBe(false);
    expect(codexToolCheckFailed(runtime({ status: { ...st, version: "0.170.0", dotToolCheck: failedCheck } }))).toBe(false);
    const [, bad] = brainRuntimeOptions([good, failed], "codex");
    expect(bad).toMatchObject({ id: "rt_bad", fallback: true });
    expect(bad!.reason).toContain("才能选");
    const [, ok] = brainRuntimeOptions([good, failed], "codex", true);
    expect(ok!.reason).toBeNull();
    expect(brainRuntimeHint(ok!)).toContain("不执行命令只靠提示词");
    // 勾了也放行不了别的原因
    const off = runtime({ id: "rt_off", enabled: false, status: { ...st, dotToolCheck: failedCheck } });
    expect(brainRuntimeOptions([off], "codex", true)[0]!.reason).toBe("已停用");
  });

  it("没勾：核对没过的条目灰着、写要勾选；下面出现勾选框，没勾着", () => {
    const out = ssr(fill)(createElement(DotForm, { dot: codexDot("rt:codex", false) }));
    const row = runtimeRow(out, "工作机的 Codex");
    expect(row).toContain("is-disabled");
    expect(row).toContain("才能选");
    expect(out).toContain(brainText.ackLabel);
    expect(out).toContain(brainText.ackHint);
    expect(out).toMatch(/<input type="checkbox"(?![^>]*checked)[^>]*>/);
  });

  it("勾了：核对没过的条目能选，写'不执行命令只靠提示词'；勾选框勾着，说收回的后果", () => {
    const out = ssr(fill)(createElement(DotForm, { dot: codexDot("rt_bad", true) }));
    const row = runtimeRow(out, "工作机的 Codex");
    expect(row).not.toContain("is-disabled");
    expect(row).toContain("不执行命令只靠提示词");
    expect(out).toMatch(/<input type="checkbox" checked=""/);
    expect(out).toContain(brainText.ackWithdraw);
  });

  it("所有 Codex 条目都核对过了：不出现勾选框", () => {
    const out = ssr((qc) => {
      qc.setQueryData(qk.projects(), emptyPage);
      qc.setQueryData(qk.runtimes(), { items: [good] });
    })(createElement(DotForm, { dot: codexDot("rt:codex", false) }));
    expect(out).not.toContain(brainText.ackLabel);
  });

  it("只改勾选、窗口覆盖：请求里带 brain，但不接替（不弹'换大脑'）；换条目、模型、强度才接替", () => {
    const d = codexDot("rt:codex", false);
    const f = formFromDot(d);
    const ticked = { ...f, readOnlyCommandsAck: true };
    expect(dotUpdateBody(d, ticked)).toMatchObject({ brain: { readOnlyCommandsAck: true } });
    expect(brainNeedsHandover(d, ticked)).toBe(false);
    expect(brainNeedsHandover(d, { ...f, brainContextWindow: 100_000 })).toBe(false);
    expect(brainNeedsHandover(d, { ...f, runtimeId: "rt_bad", readOnlyCommandsAck: true })).toBe(true);
    expect(brainNeedsHandover(d, { ...f, brainEffort: "high" })).toBe(true);
    expect(brainNeedsHandover(d, { ...f, brainKind: "api" })).toBe(true);
    expect(dotReadOnlyAck(codexDot("rt_bad", true))).toBe(true);
    expect(dotReadOnlyAck(dot())).toBe(false);
  });

  it("大脑卡片写退路模式（正跑在退路上，或者勾了、条目核对没过）", () => {
    const v = brainView({ brain: codexDot("rt_bad", true).brain as never, dotToolCheck: failedCheck, readOnlyFallback: true });
    const out = ssr((qc) => qc.setQueryData(qk.dotBrain("dot_1"), v))(createElement(BrainCard, { dot: codexDot("rt_bad", true) }));
    expect(out).toContain("退路模式：不执行命令只靠提示词");
    const later = ssr((qc) => qc.setQueryData(qk.dotBrain("dot_1"), { ...v, readOnlyFallback: false, process: "stopped" }))(
      createElement(BrainCard, { dot: codexDot("rt_bad", true) }),
    );
    expect(later).toContain("开会话时用退路模式");
  });
});
