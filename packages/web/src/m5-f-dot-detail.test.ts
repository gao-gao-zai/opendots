// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 5 F 块的网页，Dot 详情（m5-spec 2.11、2.12、2.16、5.7、6、7、11.2）：大脑卡片、用量的"准确 / 估计"、压缩记录、花费卡、
// 定时任务一栏、"经「名字」"、对方压缩的标记。服务端渲染跑一遍（node 环境），GET /dots/:id/brain、/costs、/schedules 的响应
// 事先放进查询缓存（brain 的路由在 A 块的分支上，这里照它的形状模拟）。
import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { qk } from "./api/keys.ts";
import { renderItem } from "../../core/src/envelope.ts";
import { EnvelopeItemCard } from "./components/EnvelopeCards.tsx";
import { viaClientName } from "./components/ViaClient.tsx";
import { buildTranscript } from "./lib/piMessage.ts";
import { brainText } from "./i18n/zh.ts";
import { BrainCard } from "./pages/dots/BrainCard.tsx";
import {
  brainProcessLine,
  compactionMethodText,
  selfCheckText,
  sessionUsageReading,
  toolCheckText,
  usageQualityText,
} from "./pages/dots/brainCard.ts";
import {
  COMPACT_NOW_CONFIRM,
  NEW_SESSION_TITLE,
  brainMarkerNote,
  compactNowConfirm,
  compactTitle,
  compactingBadgeText,
  compactionDividerText,
  compactionPhaseText,
  compactionRecordSub,
} from "./pages/dots/compaction.ts";
import { BrainTag, DotHeader } from "./pages/dots/DotHeader.tsx";
import { pauseBanner } from "./pages/dots/pauseBanner.ts";
import type { PauseBannerInput } from "./pages/dots/pauseBanner.ts";
import { dotSession } from "./test/m2-f-fixtures.ts";
import { CompactionRecords, DotSchedules } from "./pages/dots/DotExtras.tsx";
import { SpendCard } from "./pages/dots/SpendCard.tsx";
import {
  capLineState,
  capLineTitle,
  capLineValue,
  capPercent,
  overCapButtons,
  overCapForPause,
  quotaText,
  spendText,
  unmeteredUsageText,
  unpricedText,
} from "./pages/dots/spend.ts";
import { buildThread } from "./pages/dots/thread.ts";
import { Thread } from "./pages/dots/Thread.tsx";
import { brainView, compactionItem, dot, dotCosts, dotMessage, runtime, scheduleRow, tokenView } from "./test/fixtures.ts";
import { emptyPage, ssr } from "./test/ssr.ts";

const codexDot = dot({ model: null, brain: { kind: "codex", runtimeId: "rt:codex", model: null, effort: null, contextWindow: null, readOnlyCommandsAck: false } });

describe("大脑卡片（m5-spec 2.16、11.2）", () => {
  it("进程在不在、重试中：退避重起时写'出错后重试中'和原因", () => {
    expect(brainProcessLine({ process: "running", turnActive: true, lastError: null })).toEqual({ text: "大脑正在处理（进程已启动）", tone: "run" });
    expect(brainProcessLine({ process: "stopped", turnActive: false, lastError: null }).tone).toBe("idle");
    expect(brainProcessLine({ process: "starting", turnActive: false, lastError: "app-server 退出了（code 1）" })).toEqual({
      text: "出错后重试中：app-server 退出了（code 1）",
      tone: "err",
    });
  });

  it("大脑自己在重试接口错误（m5-spec 4.11，审查 DOT-2）：进程那一行写第几次、最长约 3 分钟，琥珀色；没在重试照旧", () => {
    expect(brainProcessLine({ process: "running", turnActive: true, lastError: null, retrying: { attempt: 3, since: "2026-11-19T01:00:00.000Z" }, brain: { kind: "claude" } })).toEqual({
      text: "接口出错，Claude 正在自己重试（第 3 次，最长约 3 分钟）",
      tone: "wait",
    });
    expect(brainProcessLine({ process: "running", turnActive: true, lastError: null, retrying: null, brain: { kind: "claude" } }).tone).toBe("run");
    // 进程没在跑时以退避重起为准
    expect(brainProcessLine({ process: "starting", turnActive: false, lastError: "退出了", retrying: { attempt: 1, since: "x" } }).tone).toBe("err");
  });

  it("自检、dotToolCheck 的结论照实写：没过写原因，没查过写还没", () => {
    expect(selfCheckText(null).ok).toBeNull();
    expect(selfCheckText({ ok: true, message: null, visibleTools: ["a", "b"] }).text).toContain("2 个工具");
    expect(selfCheckText({ ok: false, message: "多了 exec", visibleTools: [] }).text).toBe("自检没通过：多了 exec");
    expect(toolCheckText(null).text).toContain("还没核对过");
    const bad = toolCheckText({ version: "0.170.0", model: null, configFingerprint: "f", ok: false, visibleTools: ["exec"], message: "多出来的工具：exec", checkedAt: "2026-11-19T01:00:00.000Z" });
    expect(bad.ok).toBe(false);
    expect(bad.text).toContain("Codex 0.170.0 的自带工具关不干净：多出来的工具：exec");
    expect(bad.next).toBe("在 Codex 的配置里关掉它，再“重新核对”");
    // 按没过的种类写（网页审查 F-04）：多出来的写工具名；超时的写“没核对成”、下一步重新核对；提供方没生效的去看 config.toml
    const base = { version: "0.170.0", model: null, configFingerprint: "f", ok: false, visibleTools: [], checkedAt: "2026-11-19T01:00:00.000Z" };
    expect(toolCheckText({ ...base, visibleTools: ["exec"], message: "多出来的工具：exec", failure: "extra_tools", extraTools: ["exec"] }).text).toMatch(/^Codex 0\.170\.0 的自带工具关不干净：exec（/);
    const timeout = toolCheckText({ ...base, message: "核对超时（120000 毫秒）", failure: "not_run" });
    expect(timeout.text).toMatch(/^Codex 0\.170\.0 的自带工具没核对成：核对超时（120000 毫秒）（/);
    expect(timeout.text).not.toContain("关不干净");
    expect(timeout.next).toBe("点“重新核对”再试一次");
    const provider = toolCheckText({ ...base, message: "核对用的模型提供方没有生效（生效的是 openai），为了不把请求发到真的模型，没有跑核对", failure: "provider" });
    expect(provider.text).toContain("没核对成");
    expect(provider.next).toContain("profile 和 model_provider");
    expect(toolCheckText({ ...base, message: "关掉自带工具以后，Dot 的 MCP 工具 capabilities 调不通", failure: "dot_tools" }).text).toContain("Dot 的工具不对");
  });

  it("卡片：进程、版本、条目、自检、核对、花费来源、读数带'准确'、上限；'不执行命令'那条一直显示并标尽力而为，其余折起来", () => {
    const out = ssr((qc) => qc.setQueryData(qk.dotBrain("dot_1"), brainView()))(createElement(BrainCard, { dot: codexDot }));
    expect(out).toContain("大脑：Codex");
    expect(out).toContain("大脑待命（进程已启动）");
    expect(out).toContain("Codex 0.169.0");
    expect(out).toContain("自检通过");
    expect(out).toContain("按你的配置在本机模拟核对过");
    expect(out).toContain("走订阅额度");
    expect(out).toContain("准确");
    expect(out).toContain("触发点 150k");
    expect(out).toMatch(/尽力而为<\/span> 不执行命令、不改文件、不读源码：/);
    expect(out).toContain("别的规则能保证到什么程度（2 条）");
    expect(out).toContain("平台强制");
  });

  it("Claude 的卡片没有'核对'一行；读数是估计的标'估计'", () => {
    const v = brainView({
      brain: { kind: "claude", runtimeId: "rt:claude", model: null, effort: null, contextWindow: null, readOnlyCommandsAck: false },
      dotToolCheck: null,
      usage: { tokens: 90_000, quality: "estimate", at: "2026-11-19T01:00:00.000Z" },
    });
    const claudeDot = dot({ model: null, brain: v.brain });
    const out = ssr((qc) => qc.setQueryData(qk.dotBrain("dot_1"), v))(createElement(BrainCard, { dot: claudeDot }));
    expect(out).toContain("大脑：Claude");
    expect(out).not.toContain("<dt>核对</dt>");
    expect(out).toContain("估计");
  });

  it("Codex、Claude 的卡片都写明这个大脑还没有用真模型验收过；接口还没回来、大脑还没接上时也写", () => {
    const note = `<div class="notice brain-not-accepted"><p>${brainText.notAccepted}</p></div>`;
    expect(ssr((qc) => qc.setQueryData(qk.dotBrain("dot_1"), brainView()))(createElement(BrainCard, { dot: codexDot }))).toContain(note);
    const claude = brainView({ brain: { kind: "claude", runtimeId: "rt:claude", model: null, effort: null, contextWindow: null, readOnlyCommandsAck: false }, dotToolCheck: null });
    const claudeDot = dot({ model: null, brain: claude.brain });
    expect(ssr((qc) => qc.setQueryData(qk.dotBrain("dot_1"), claude))(createElement(BrainCard, { dot: claudeDot }))).toContain(note);
    // 还在拉接口
    expect(ssr()(createElement(BrainCard, { dot: codexDot }))).toContain(note);
  });

  it("API 大脑的 Dot 没有大脑卡片（也不查接口）", () => {
    expect(ssr()(createElement(BrainCard, { dot: dot() }))).toBe("");
  });
});

describe("用量的'准确 / 估计'（m5-spec 2.11）", () => {
  const base = { brain: { kind: "api" as const }, usage: null, lastContextTokens: 1000, contextTokensEstimated: false };
  it("API 大脑读 lastContextTokens，平台估的算估计；外部大脑读会话的 usage", () => {
    expect(sessionUsageReading(base)).toEqual({ tokens: 1000, quality: "exact" });
    expect(sessionUsageReading({ ...base, contextTokensEstimated: true })).toEqual({ tokens: 1000, quality: "estimate" });
    const ext = { ...base, brain: { kind: "codex" as const, runtimeId: "rt:codex", model: null, effort: null, contextWindow: null, readOnlyCommandsAck: false } };
    expect(sessionUsageReading({ ...ext, usage: { tokens: 5000, quality: "estimate", at: "x" } })).toEqual({ tokens: 5000, quality: "estimate" });
    expect(sessionUsageReading({ ...base, lastContextTokens: null })).toBeNull();
    expect(sessionUsageReading(null)).toBeNull();
    expect(usageQualityText("exact")).toBe("准确");
    expect(usageQualityText("estimate")).toBe("估计");
  });
});

describe("压缩记录（m5-spec 2.12）", () => {
  it("三种说法：OpenDots 主动压缩、对方自动压缩（没有先存记忆）、新开会话接替", () => {
    expect(compactionMethodText({ method: "native", by: "opendots" })).toBe("OpenDots 主动压缩");
    expect(compactionMethodText({ method: "native", by: "brain" })).toBe("对方自动压缩（没有先存记忆）");
    expect(compactionMethodText({ method: "handover", by: "opendots" })).toBe("新开会话接替");
    expect(compactionMethodText({ method: "in_prefix", by: "opendots" })).toBe("OpenDots 压缩，换成新会话");
  });

  it("小字写起因、前后的 token、存没存记忆；分隔线上接替的写'新开会话接替'", () => {
    const sub = compactionRecordSub(compactionItem({ trigger: "emergency", memoryFlush: "skipped", tokensAfter: null }));
    expect(sub).toContain("紧急");
    expect(sub).toContain("152k → — token");
    expect(sub).toContain("没有存记忆");
    expect(compactionDividerText({ ...compactionItem({ method: "handover" }), costUsd: 0.1 }, 1)).toMatch(/^新开会话接替（自动）/);
  });

  it("抽屉里列出记录，进行中的写阶段", () => {
    const items = [
      compactionItem({ id: "dcp_3", by: "brain", trigger: "emergency", memoryFlush: "skipped", startedAt: "2026-11-19T03:00:00.000Z" }),
      compactionItem({ id: "dcp_2", status: "summarizing", startedAt: "2026-11-19T02:00:00.000Z" }),
      compactionItem({ id: "dcp_1", method: "handover", newSessionId: "dss_2", startedAt: "2026-11-19T01:00:00.000Z" }),
    ];
    const out = ssr((qc) => qc.setQueryData(qk.dotCompactions("dot_1"), { items, nextCursor: null }))(createElement(CompactionRecords, { dotId: "dot_1" }));
    expect(out).toContain("对方自动压缩（没有先存记忆）");
    expect(out).toContain("OpenDots 主动压缩");
    expect(out).toContain("新开会话接替");
    // 主动压缩（native）进行中：对方在压缩，不是"生成摘要"（审查 DOT-4）
    expect(out).toContain("对方在压缩");
    expect(out).not.toContain("生成摘要");
    expect(out).toContain('href="#/dots/dot_1/sessions/dss_2"');
  });

  it("对话里对方压缩的标记（opendots.brainCompaction）画成一行，不当成认不出的消息", () => {
    const msgs = [
      dotMessage({ ordinal: 0, role: "user", message: { role: "user", content: "你好", timestamp: 0 } }),
      dotMessage({
        ordinal: 1,
        role: "system",
        excluded: true,
        message: { role: "system", content: "Codex 在这里压缩了上下文", timestamp: 0, opendots: { brainCompaction: true } },
      }),
    ];
    const blocks = buildThread(buildTranscript(msgs), null);
    expect(blocks.find((b) => b.type === "marker")).toMatchObject({ type: "marker", text: "Codex 在这里压缩了上下文" });
    const out = ssr()(createElement(Thread, { blocks, dotId: "dot_1", nonce: null }));
    expect(out).toContain('class="cv-marker"');
    expect(out).toContain("Codex 在这里压缩了上下文");
    // 压缩记录还没读到：只写中性的说法
    expect(out).toContain("对方压缩了上下文；这条标记不进入上下文");
    expect(out).not.toContain("没来得及先存记忆");
  });

  it("标记的悬停说明按是谁发起的分开写：落在 OpenDots 发起的压缩里是存过记忆的，对方自己压缩的才是没来得及存（审查 DOT-3）", () => {
    const ours = compactionItem({ by: "opendots", startedAt: "2026-11-19T01:00:00.000Z", endedAt: "2026-11-19T01:02:00.000Z", memoryFlush: "done" });
    const brain = compactionItem({ id: "dcp_2", by: "brain", startedAt: "2026-11-19T03:00:00.000Z", endedAt: "2026-11-19T03:01:00.000Z", memoryFlush: "skipped" });
    expect(brainMarkerNote("2026-11-19T01:01:00.000Z", [brain, ours])).toBe("OpenDots 让它压缩的，之前已经存了记忆");
    expect(brainMarkerNote("2026-11-19T03:00:30.000Z", [brain, ours])).toContain("对方自己的自动压缩，没来得及先存记忆");
    // 还在压缩（没有结束时间）也算
    expect(brainMarkerNote("2026-11-19T05:00:00.000Z", [{ ...ours, startedAt: "2026-11-19T04:59:00.000Z", endedAt: null }])).toContain("OpenDots 让它压缩的");
    expect(brainMarkerNote("2026-11-19T01:01:00.000Z", null)).toBe("对方压缩了上下文");
    // 渲染时用缓存里的压缩记录
    const msgs = [
      dotMessage({
        ordinal: 1,
        role: "system",
        excluded: true,
        createdAt: "2026-11-19T01:01:00.000Z",
        message: { role: "system", content: "Codex 在这里压缩了上下文", timestamp: 0, opendots: { brainCompaction: true } },
      }),
    ];
    const blocks = buildThread(buildTranscript(msgs), null);
    const out = ssr((qc) => qc.setQueryData(qk.dotCompactions("dot_1"), { items: [ours, brain], nextCursor: null }))(
      createElement(Thread, { blocks, dotId: "dot_1", nonce: null }),
    );
    expect(out).toContain("OpenDots 让它压缩的，之前已经存了记忆；这条标记不进入上下文");
  });
});

describe("经外部程序发的话（m5-spec 5.7、7.5）", () => {
  it("你的气泡下面标'经「名字」'（名字里的空格在信封里换成了 _，按令牌列表对回来）；信封卡片里 via_client 和定时任务的属性写成中文", () => {
    const nonce = "abcd2345";
    const text = [
      `<<od:${nonce}:batch 2026-11-19T09:00:00+08:00>>`,
      renderItem(nonce, "user", "user_message", { via_client: "笔记本上的 Claude Code" }, "帮我看下 CI"),
      `<<od:${nonce}:end>>`,
    ].join("\n");
    const blocks = buildThread(buildTranscript([dotMessage({ message: { role: "user", content: text, timestamp: 0 } })]), nonce);
    expect(blocks.find((b) => b.type === "user")).toMatchObject({ item: { attrs: { via_client: "笔记本上的_Claude_Code" } } });
    const out = ssr((qc) => qc.setQueryData(qk.apiTokens(), { items: [tokenView()], nextCursor: null }))(createElement(Thread, { blocks, dotId: "dot_1", nonce }));
    expect(out).toContain("经「笔记本上的 Claude Code」");
    expect(viaClientName("CI_脚本", [])).toBe("CI_脚本");
    const card = ssr()(
      createElement(EnvelopeItemCard, {
        item: {
          source: "user",
          kind: "scheduled_task",
          attrs: { schedule: "sch_1", due: "2026-11-19T01:00:00.000Z", late_min: "0", missed: "2", next: "", via_client: "CI 脚本" },
          text: "看一眼 CI",
        },
      }),
    );
    expect(card).toContain("经外部程序");
    expect(card).toContain("「CI 脚本」");
    expect(card).toContain("准时");
    expect(card).toContain("2 次");
    expect(card).toContain("不再触发");
    expect(card).toContain('href="#/schedules/sch_1"');
  });
});

describe("花费卡（m5-spec 6.1、6.4～6.6、6.8）", () => {
  it("上限那一行：名字、花了多少 / 上限、进度、到提醒线和到上限、已放行", () => {
    const l = { scope: "dot" as const, periodKind: "daily" as const, period: "2026-11-19", limitUsd: 2, spentUsd: 1.63, overridden: false, reached: false, warned: true };
    expect(capLineTitle(l)).toBe("这个 Dot · 每天");
    expect(capLineTitle({ scope: "total", periodKind: "monthly" })).toBe("平台总的 · 每月");
    expect(capLineValue(l)).toBe("$1.63 / $2.00");
    expect(capPercent(l)).toBe(82);
    expect(capPercent({ spentUsd: 5, limitUsd: 2 })).toBe(100);
    expect(capLineState(l, 80)).toEqual({ text: "到了 80%", tone: "warn" });
    expect(capLineState({ ...l, reached: true }, 80)).toEqual({ text: "到了上限", tone: "danger" });
    expect(capLineState({ ...l, overridden: true, reached: false }, 80)?.text).toBe("今天已放行");
  });

  it("放行按钮：设了哪种上限给哪种；到了上限或因它暂停的是主按钮；这个周期放行过的写已放行", () => {
    const c = dotCosts();
    expect(overCapButtons(c)).toEqual([{ kind: "daily", label: "今天放行", done: false, urgent: false }]);
    const reached = dotCosts({ caps: [{ ...c.caps[0]!, reached: true }, { scope: "total", periodKind: "monthly", period: "2026-11", limitUsd: 100, spentUsd: 3, overridden: false, reached: false, warned: false }] });
    expect(overCapButtons(reached).map((b) => [b.kind, b.urgent])).toEqual([
      ["daily", true],
      ["monthly", false],
    ]);
    expect(overCapButtons(dotCosts({ capOverride: { daily: "2026-11-19" } }))[0]!.done).toBe(true);
    // 因总的月上限暂停（pausedPeriod 是月份）：本月放行是主按钮
    const paused = dotCosts({ caps: [], status: "paused", pauseReason: "total_cost", pausedPeriod: "2026-11" });
    expect(overCapButtons(paused)).toEqual([{ kind: "monthly", label: "本月放行", done: false, urgent: true }]);
    expect(overCapForPause("daily_cost", "2026-11-19")).toBe("daily");
    expect(overCapForPause("total_cost", "2026-11-19")).toBe("daily");
    expect(overCapForPause("user", null)).toBeNull();
  });

  it("卡片：今天、本月，按三项拆分，按来源照实写，提醒线，放行按钮，时区和单价未知的说明", () => {
    const out = ssr((qc) => qc.setQueryData(qk.dotCosts("dot_1"), dotCosts({ month: { ...dotCosts().month, unpricedAgentTurns: 3 } })))(
      createElement(SpendCard, { dot: dot() }),
    );
    expect(out).toContain("今天");
    expect(out).toContain("$1.63");
    expect(out).toContain("$12.50");
    expect(out).toContain("自己 $10.00 · 信息搜集 $0.50 · Agent $2.00");
    expect(out).toContain("平台按回应里的用量和单价计算，可能和服务商账单有出入");
    expect(out).toContain("代理估算");
    expect(out).toContain("这个 Dot · 每天");
    expect(out).toContain("到了 80%");
    expect(out).toContain("今天放行");
    expect(out).toContain("本月有 3 轮 Agent 单价未知");
    expect(out).toContain("日、月按平台进程的本地时区算");
    expect(out).toContain("单价未知的花费不计入上限");
  });

  it("不计量的大脑（订阅、登录方式不明）写明它自己的对话不计入、上限不生效；没设上限时指到设置", () => {
    const out = ssr((qc) => qc.setQueryData(qk.dotCosts("dot_1"), dotCosts({ metered: false, caps: [] })))(createElement(SpendCard, { dot: codexDot }));
    expect(out).toContain("它自己的对话不计入花费，上限对它不生效");
    expect(out).toContain("没有设花费上限");
    expect(out).toContain('href="#/settings/budget"');
    expect(out).not.toContain("今天放行");
  });

  it("订阅额度、登录方式不明的用量列轮数和 token，外部大脑写对方报的额度百分比；今天、本月都按来源列（审查 SPEND-1、SPEND-2）", () => {
    const usage = [
      { source: "unmetered" as const, label: "走订阅额度，不计入花费", selfTurns: 2, agentTurns: 1, inputTokens: 52_000, outputTokens: 3_000 },
      { source: "unknown_auth" as const, label: "登录方式不明，花费没有计入", selfTurns: 0, agentTurns: 1, inputTokens: 900, outputTokens: 40 },
    ];
    const c = dotCosts({
      metered: false,
      caps: [],
      quota: { usedPercent: 42.4, resetsAt: "2026-11-20T00:00:00.000Z", at: "2026-11-19T02:00:00.000Z" },
      today: { ...dotCosts().today, totalUsd: 0, self: 0, info: 0, agents: 0, bySource: [], unmeteredUsage: usage.slice(0, 1) },
      month: { ...dotCosts().month, unmeteredUsage: usage },
    });
    const out = ssr((qc) => qc.setQueryData(qk.dotCosts("dot_1"), c))(createElement(SpendCard, { dot: codexDot }));
    expect(out).toContain("今天按来源");
    expect(out).toContain("本月按来源");
    expect(out).toContain("输入 52k、输出 3.0k token（3 轮：Dot 自己 2 轮、Agent 1 轮），走订阅额度，不计入花费");
    expect(out).toContain("登录方式不明，花费没有计入，上限管不到");
    expect(out).toContain("额度已用 42%");
    expect(unmeteredUsageText(usage[1]!)).toBe("输入 900、输出 40 token（1 轮：Agent 1 轮），登录方式不明，花费没有计入，上限管不到");
    expect(quotaText({ usedPercent: null, resetsAt: null }, String)).toBeNull();
  });

  it("一轮 Agent 的花费：金额和来源；单价未知、不计量的照实写", () => {
    expect(spendText({ costUsd: 0.1234, source: "proxy_estimate" })).toBe("$0.12（代理估算）");
    expect(spendText({ costUsd: null, source: "token_estimate" })).toBe("单价未知");
    expect(spendText({ costUsd: null, source: "unmetered" })).toBe("走订阅额度，不计入花费");
    expect(spendText({ costUsd: 0, source: "unknown_auth" })).toBe("登录方式不明，花费没有计入");
    expect(unpricedText(0, "today")).toBeNull();
  });
});

describe("Dot 详情的定时任务一栏（m5-spec 7、11.2）", () => {
  it("列出这个 Dot 的任务：时间的说法、下一次、错过次数，链到定时任务页", () => {
    const rows = [scheduleRow(), scheduleRow({ id: "sch_2", title: "周报", status: "paused", missedCount: 2 })];
    const out = ssr((qc) => qc.setQueryData(qk.scheduleList({ dotId: "dot_1" }), { items: rows, nextCursor: null }))(createElement(DotSchedules, { dot: dot() }));
    expect(out).toContain("每天早上看一眼 CI");
    expect(out).toContain("每周一、二、三、四、五 09:00（Asia/Shanghai）");
    expect(out).toContain("下一次 2026-11-20 09:00");
    expect(out).toContain("错过 2 次");
    expect(out).toContain("已暂停");
    expect(out).toContain('href="#/schedules?dot=dot_1"');
    expect(out).toContain('href="#/schedules/sch_1?dot=dot_1"');
  });

  it("没有任务时给新建的链接", () => {
    const out = ssr((qc) => qc.setQueryData(qk.scheduleList({ dotId: "dot_1" }), emptyPage))(createElement(DotSchedules, { dot: dot() }));
    expect(out).toContain("还没有定时任务");
    expect(out).toContain('href="#/schedules/new?dot=dot_1"');
  });
});

describe("外部大脑的压缩说法和用量（审查 DOT-1、DOT-4、DOT-8）", () => {
  it("现在压缩的确认框按大脑写：外部大脑让对方压缩、还是这个会话；订阅的写用订阅额度，不提钱", () => {
    expect(compactNowConfirm("api", null)).toBe(COMPACT_NOW_CONFIRM);
    const sub = compactNowConfirm("codex", false);
    expect(sub).toContain("再让 Codex 按 OpenDots 的要求压缩");
    expect(sub).toContain("补回状态板和记忆索引");
    expect(sub).toContain("还是这个会话");
    expect(sub).toContain("用订阅额度");
    expect(sub).not.toContain("换成新会话");
    expect(sub).not.toContain("钱");
    expect(compactNowConfirm("claude", true)).toContain("按用量计费");
    expect(compactNowConfirm("claude", null)).not.toMatch(/计费|订阅/);
  });

  it("进行中的阶段：外部大脑是存记忆 / 对方在压缩 / 补回状态板；写明接替的照换会话说；API 大脑不变", () => {
    expect(compactionPhaseText({ status: "saving_memory", method: null }, true)).toBe("存记忆");
    expect(compactionPhaseText({ status: "summarizing", method: null }, true)).toBe("对方在压缩");
    expect(compactionPhaseText({ status: "swapping", method: "native" }, true)).toBe("补回状态板");
    expect(compactionPhaseText({ status: "swapping", method: "handover" }, true)).toBe("换会话");
    expect(compactionPhaseText({ status: "summarizing", method: "in_prefix" }, false)).toBe("生成摘要");
    expect(compactingBadgeText({ status: "summarizing", method: null }, true)).toBe("正在压缩：对方在压缩");
    expect(compactingBadgeText({ status: "summarizing" })).toBe("正在压缩：生成摘要");
  });

  it("悬停提示不露规格编号，外部大脑写还是这个会话", () => {
    for (const t of [compactTitle("api"), compactTitle("codex"), NEW_SESSION_TITLE]) expect(t).not.toMatch(/spec|\d+\.\d+/);
    expect(compactTitle("codex")).toContain("还是这个会话");
    expect(compactTitle("api")).toContain("换成新会话");
  });

  const extSession = dotSession({
    id: "dss_1",
    brain: { kind: "codex", runtimeId: "rt:codex", model: null, effort: null, contextWindow: null, readOnlyCommandsAck: false },
    usage: { tokens: 60_000, quality: "exact", at: "2026-11-19T01:00:00.000Z" },
  } as never);
  const extItem = { ...codexDot, currentSessionId: "dss_1", toolsetVersion: 3, compactionTrigger: 150_000, contextWindow: 0 };

  it("外部大脑不说'模型没有上下文窗口信息'；大脑接口没回来时写还没读到窗口，不退回列表上的 150k", () => {
    const out = ssr((qc) => qc.setQueryData(qk.dots(), { items: [extItem], nextCursor: null }))(
      createElement(DotHeader, { dot: { ...codexDot, currentSessionId: "dss_1" }, sessions: [extSession], viewingId: "dss_1" }),
    );
    expect(out).not.toContain("没有上下文窗口信息");
    expect(out).not.toContain("150k");
    expect(out).toContain("还没读到窗口");
    expect(out).toContain("上下文 60k");
  });

  it("大脑接口回来后按它的触发点算", () => {
    const out = ssr((qc) => {
      qc.setQueryData(qk.dots(), { items: [extItem], nextCursor: null });
      qc.setQueryData(qk.dotBrain("dot_1"), brainView({ limits: { limit: 200_000, trigger: 133_600, hard: 190_000 } }));
    })(createElement(DotHeader, { dot: { ...codexDot, currentSessionId: "dss_1" }, sessions: [extSession], viewingId: "dss_1" }));
    expect(out).toContain("上下文 60k / 触发点 134k");
    expect(out).toContain("45%");
    expect(out).not.toContain("没有上下文窗口信息");
  });
});

describe("暂停横幅按原因写下一步（审查 DOT-5）", () => {
  const base: PauseBannerInput = { reason: "user", pausedPeriod: null, pausedUntil: null, brainKind: "codex", caps: null, autoResume: true, compacting: false, builtinNotice: null };
  const cap = { scope: "dot" as const, periodKind: "daily" as const, period: "2026-11-19", limitUsd: 5, spentUsd: 5.2, overridden: false, reached: true, warned: true };

  it("花费上限：花了多少 / 上限多少，放行或调高上限再恢复，直接恢复会再暂停，明天自动恢复；压缩停在半路的放行后接着压缩", () => {
    const b = pauseBanner({ ...base, reason: "daily_cost", pausedPeriod: "2026-11-19", caps: [cap], compacting: true });
    expect(b.text).toContain("今天的花费到了上限（$5.20 / $5.00）");
    expect(b.text).not.toContain("失控保护");
    expect(b.text).toContain("“今天放行”，或者把上限调高后再恢复");
    expect(b.text).toContain("还在上限会再暂停");
    expect(b.text).toContain("明天 0 点自动恢复");
    expect(b.text).toContain("接着压缩");
    expect(b).toMatchObject({ resumePrimary: false, link: "dotCap" });
    const month = pauseBanner({ ...base, reason: "total_cost", pausedPeriod: "2026-11", autoResume: false, caps: [{ ...cap, scope: "total", periodKind: "monthly", period: "2026-11" }] });
    expect(month.text).toContain("“本月放行”");
    expect(month.text).toContain("关了自动恢复");
    expect(month.link).toBe("totalCap");
  });

  it("额度用完：写哪个大脑、预计什么时候自动恢复，恢复不是主按钮；没有时间的写额度恢复后点恢复", () => {
    const b = pauseBanner({ ...base, reason: "account_limit", pausedUntil: "2026-11-19T08:00:00.000Z" });
    expect(b.text).toContain("Codex 的额度用完了");
    expect(b.text).toContain("自动恢复，不用点恢复");
    expect(b.resumePrimary).toBe(false);
    const open = pauseBanner({ ...base, reason: "account_limit", brainKind: "claude" });
    expect(open.text).toContain("Claude 的额度用完了。额度恢复后点“恢复”");
    expect(open.resumePrimary).toBe(true);
  });

  it("自带工具：照通知写是哪种工具，给去外部智能体重新核对", () => {
    const b = pauseBanner({ ...base, reason: "builtin_tool", builtinNotice: "Codex 自带的 commandExecution 工具被调用了，说明自带工具没有关干净。" });
    expect(b.text).toContain("commandExecution");
    expect(b.text).toContain("重新核对这个条目");
    expect(b.link).toBe("runtime");
    expect(pauseBanner({ ...base, reason: "builtin_tool" }).text).toContain("Codex 自带的工具被调用了");
  });
});

describe("顶栏的大脑标签（审查 DOT-7）", () => {
  it("外部大脑写“Codex · 模型 · 强度”（没选模型的写条目的默认模型）；API 大脑不画", () => {
    const d = dot({ model: null, brain: { kind: "codex", runtimeId: "rt:codex", model: "gpt-5.5-mini", effort: "high", contextWindow: null, readOnlyCommandsAck: false } });
    const out = ssr((qc) => qc.setQueryData(qk.runtimes(), { items: [runtime()], nextCursor: null }))(createElement(BrainTag, { dot: d }));
    expect(out).toBe('<span class="tag cv-brain-tag" title="大脑：Codex · gpt-5.5-mini · high">Codex · gpt-5.5-mini · high</span>');
    const def = ssr((qc) => qc.setQueryData(qk.runtimes(), { items: [runtime()], nextCursor: null }))(
      createElement(BrainTag, { dot: { ...d, brain: { ...d.brain, model: null, effort: null } as typeof d.brain } }),
    );
    expect(def).toContain(">Codex · gpt-5.5-codex</span>");
    expect(ssr()(createElement(BrainTag, { dot: dot() }))).toBe("");
  });
});
