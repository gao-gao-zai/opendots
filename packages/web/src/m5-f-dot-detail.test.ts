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
import { BrainCard } from "./pages/dots/BrainCard.tsx";
import {
  brainProcessLine,
  compactionMethodText,
  selfCheckText,
  sessionUsageReading,
  toolCheckText,
  usageQualityText,
} from "./pages/dots/brainCard.ts";
import { compactionDividerText, compactionRecordSub } from "./pages/dots/compaction.ts";
import { CompactionRecords, DotSchedules } from "./pages/dots/DotExtras.tsx";
import { SpendCard } from "./pages/dots/SpendCard.tsx";
import { capLineState, capLineTitle, capLineValue, capPercent, overCapButtons, overCapForPause, spendText, unpricedText } from "./pages/dots/spend.ts";
import { buildThread } from "./pages/dots/thread.ts";
import { Thread } from "./pages/dots/Thread.tsx";
import { brainView, compactionItem, dot, dotCosts, dotMessage, scheduleRow, tokenView } from "./test/fixtures.ts";
import { emptyPage, ssr } from "./test/ssr.ts";

const codexDot = dot({ model: null, brain: { kind: "codex", runtimeId: "rt:codex", model: null, effort: null, contextWindow: null, readOnlyCommandsAck: false } });

describe("大脑卡片（m5-spec 2.16、11.2）", () => {
  it("进程在不在、重试中：退避重起时写'出错后重试中'和原因", () => {
    expect(brainProcessLine({ process: "running", turnActive: true, lastError: null })).toEqual({ text: "进程在跑，这一轮在进行", tone: "run" });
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
    expect(out).toContain("进程在跑，空闲");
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
    expect(out).toContain("生成摘要");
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
