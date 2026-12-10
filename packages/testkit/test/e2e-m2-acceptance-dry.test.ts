// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 2 验收脚本（e2e/real-m2-acceptance.ts）的干跑：用假模型、假 Codex、本机假的 DeepSeek 搜索服务走一遍脚本的主流程
// （配置、自动处理请求、收集报告、密钥检查），不联网、不读真的密钥文件。另外单独测几个纯函数：怎么回请求、统计用量、找密钥原文。
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, mkdirSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DotMessage, DotSession } from "@opendots/contracts";
import {
  aggregate,
  batchKinds,
  costByDot,
  extractDotRequests,
  filesContainingSecret,
  hitRate,
  patrolRounds,
  statusUpdateCacheProbes,
} from "../e2e/m2-acceptance/analyze.ts";
import { runDryAcceptance } from "../e2e/m2-acceptance/dry.ts";
import { ANSWER_TEXT, Scrubber, decideResponse, pickHostEnv, readKeyFile, secretExposure } from "../e2e/m2-acceptance/run.ts";

vi.setConfig({ testTimeout: 180_000 });

const roots: string[] = [];
function tempRoot(prefix: string): string {
  const r = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  roots.push(r);
  return r;
}
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

describe("验收脚本的小工具", () => {
  it("怎么回请求：信息搜集批准；Agent 审批选拒绝；派活、工作区、命令配置不批准；不建 Dot；问题答按你的判断办", () => {
    const opts = (...ids: string[]) => ids.map((id) => ({ id, label: id }));
    expect(decideResponse({ kind: "info_approval", options: opts("approve", "reject") })).toEqual({ optionId: "approve", text: null });
    expect(decideResponse({ kind: "agent_approval", options: opts("accept", "acceptForSession", "decline", "cancel") })).toEqual({ optionId: "decline", text: null });
    expect(decideResponse({ kind: "agent_approval", options: opts("accept", "cancel") })?.optionId).toBe("cancel");
    // Codex 的几套选项（adapter-codex 的 requests.ts）：旧版审批、额外权限（含联网）都选拒绝
    expect(decideResponse({ kind: "agent_approval", options: opts("approved", "denied", "abort") })?.optionId).toBe("denied");
    expect(decideResponse({ kind: "agent_approval", options: opts("grant", "decline") })?.optionId).toBe("decline");
    // 没有拒绝、取消这类选项：不回（不能按位置挑，挑到的可能正好是"批准"）
    expect(decideResponse({ kind: "agent_approval", options: opts("accept", "acceptForSession") })).toBeNull();
    expect(decideResponse({ kind: "agent_approval", options: opts("grant") })).toBeNull();
    expect(decideResponse({ kind: "agent_approval", options: [] })).toBeNull();
    for (const kind of ["spawn_approval", "workspace_request", "command_config_approval"] as const) {
      expect(decideResponse({ kind, options: [] })?.optionId).toBe("reject");
    }
    expect(decideResponse({ kind: "dot_proposal", options: opts("decline") })?.optionId).toBe("decline");
    expect(decideResponse({ kind: "dot_question", options: [] })).toEqual({ optionId: null, text: ANSWER_TEXT });
    expect(decideResponse({ kind: "agent_question", options: [] })).toEqual({ optionId: null, text: ANSWER_TEXT });
  });

  it("平台的环境只留 PATH、HOME、LANG、USER 和代理变量", () => {
    const env = pickHostEnv({ PATH: "/bin", HOME: "/h", USER: "u", https_proxy: "http://p:1", NO_PROXY: "localhost", OPENAI_API_KEY: "x", ALL_PROXY: "socks5://p", AWS_SECRET: "y" });
    expect(env).toEqual({ PATH: "/bin", HOME: "/h", USER: "u", https_proxy: "http://p:1", NO_PROXY: "localhost", LANG: "C.UTF-8" });
    // 你的 shell 里有 DEEPSEEK_API_KEY 也不带给平台
    expect(pickHostEnv({ PATH: "/bin", DEEPSEEK_API_KEY: "sk-shell-0001" })).toEqual({ PATH: "/bin", LANG: "C.UTF-8" });
  });

  it("密钥出现在哪些环境变量、命令行里：只报位置，不报值", () => {
    const key = "sk-expose-0001";
    expect(secretExposure(key, { hostEnv: { PATH: "/bin" }, codexEnv: { HOME: "/h" }, commandLines: ["codex app-server"] })).toEqual([]);
    const hits = secretExposure(key, {
      hostEnv: { PATH: "/bin", X: `a${key}b` },
      codexEnv: { OPENAI_API_KEY: key },
      ownEnv: { DEEPSEEK_API_KEY: key },
      commandLines: ["codex app-server", `curl -H "Authorization: Bearer ${key}"`],
    });
    expect(hits).toEqual(["平台环境 X", "Codex 的基础环境 OPENAI_API_KEY", "脚本自己的环境 DEEPSEEK_API_KEY", "进程命令行 #1"]);
    expect(hits.join("\n")).not.toContain(key);
    expect(secretExposure("", { hostEnv: { A: "" } })).toEqual([]);
  });

  it("每个 Dot 的花费：自己的模型请求加上它发起的信息搜集（日花费上限的口径）", () => {
    const out = costByDot(
      [
        { id: "c", name: "总管" },
        { id: "s", name: "仓库管家" },
      ],
      [
        { dotId: "c", costUsd: 0.01 },
        { dotId: "c", costUsd: 0.02 },
        { dotId: "s", costUsd: 0.5 },
      ],
      [
        { dotId: "c", usage: { costUsd: 0.1 } },
        { dotId: "x", usage: { costUsd: 9 } },
      ],
    );
    expect(out).toEqual([
      { dotId: "c", dotName: "总管", dotCostUsd: 0.03, infoCostUsd: 0.1, totalUsd: 0.13 },
      { dotId: "s", dotName: "仓库管家", dotCostUsd: 0.5, infoCostUsd: 0, totalUsd: 0.5 },
    ]);
  });

  it("读密钥文件：去掉首尾空白；权限比 600 宽时提醒；空文件、多行报错且不带内容", () => {
    const root = tempRoot("opendots-m2-key-");
    const f = join(root, "k");
    writeFileSync(f, "  sk-unit-test-0001\n", { mode: 0o600 });
    expect(readKeyFile(f)).toEqual({ key: "sk-unit-test-0001", warnings: [] });
    chmodSync(f, 0o644);
    // Windows 使用 ACL，readKeyFile 不以 POSIX mode 位推断权限。
    if (process.platform === "win32") expect(readKeyFile(f).warnings).toEqual([]);
    else expect(readKeyFile(f).warnings[0]).toMatch(/644，比 600 宽/);
    writeFileSync(f, "\n");
    expect(() => readKeyFile(f)).toThrow(/是空的/);
    writeFileSync(f, "sk-line-one\nsk-line-two\n");
    const e = (() => {
      try {
        readKeyFile(f);
        return null;
      } catch (x) {
        return x as Error;
      }
    })();
    expect(e?.message).toMatch(/空白字符/);
    expect(e?.message).not.toContain("sk-line");
    expect(() => readKeyFile(join(root, "missing"))).toThrow(/ENOENT/);
  });

  it("去掉密钥：换成占位符，按通道计数；找文件里的密钥原文时跳过排除的文件", () => {
    const s = new Scrubber();
    expect(s.scrub("log", "sk-abcdefgh")).toBe("sk-abcdefgh");
    s.setSecret("sk-abcdefgh");
    expect(s.scrub("log", "a sk-abcdefgh b sk-abcdefgh")).toBe("a ‹secret:deepseek_api_key› b ‹secret:deepseek_api_key›");
    expect(s.hits).toEqual({ log: 2 });
    const root = tempRoot("opendots-m2-scan-");
    mkdirSync(join(root, "a", "b"), { recursive: true });
    writeFileSync(join(root, "a", "b", "leak.txt"), "x sk-abcdefgh y");
    writeFileSync(join(root, "a", "clean.txt"), "nothing");
    writeFileSync(join(root, "key"), "sk-abcdefgh\n");
    const r = filesContainingSecret([root], "sk-abcdefgh", { exclude: [join(root, "key")] });
    expect(r.hits).toEqual([join(root, "a", "b", "leak.txt")]);
    expect(r.scanned).toBe(2);
  });

  it("按批统计每次模型请求：会话第一次和之后的分开，带状态更新、巡检的批次认得出来，命中率 = cacheRead / 全部输入", () => {
    const session = { id: "ses1", dotId: "dot1", startedAt: "2026-01-01T00:00:00.000Z" } as DotSession;
    const user = (ordinal: number, text: string): DotMessage => ({ dotId: "dot1", sessionId: "ses1", ordinal, messageId: `m${ordinal}`, role: "user", excluded: false, createdAt: "t", message: { role: "user", content: text }, board: null });
    const asst = (ordinal: number, input: number, cacheRead: number, cost: number): DotMessage => ({
      dotId: "dot1",
      sessionId: "ses1",
      ordinal,
      messageId: `m${ordinal}`,
      role: "assistant",
      excluded: false,
      createdAt: "t",
      message: { role: "assistant", content: [], usage: { input, output: 10, cacheRead, cacheWrite: 0, cost: { total: cost } }, stopReason: "stop" },
      board: null,
    });
    const batch = (...kinds: string[]) => `<<od:Ab12:batch 2026>>\n${kinds.map((k) => `<<od:Ab12:item source=platform kind=${k} x=1>>\nbody`).join("\n")}\n<<od:Ab12:end>>`;
    expect(batchKinds(batch("user_message", "status_update", "user_message"))).toEqual(["user_message", "status_update"]);
    const msgs = [
      user(0, batch("user_message")),
      asst(1, 1000, 0, 0.001),
      { ...user(2, "toolResult"), role: "toolResult", message: { role: "toolResult", content: [{ type: "text", text: "{}" }] } },
      asst(3, 100, 900, 0.0002),
      user(4, batch("work_order_result", "status_update")),
      asst(5, 200, 1800, 0.0003),
      user(6, batch("patrol")),
      asst(7, 50, 1950, 0.0001),
    ];
    const reqs = extractDotRequests([{ id: "dot1", name: "总管", role: "chief" }], [session], msgs);
    expect(reqs.map((r) => [r.requestIndex, r.firstOfSession, r.batchIndex, r.requestInBatch, r.statusUpdate, r.patrol])).toEqual([
      [0, true, 0, 0, false, false],
      [1, false, 0, 1, false, false],
      [2, false, 1, 0, true, false],
      [3, false, 2, 0, false, true],
    ]);
    expect(reqs[2]!.hitRate).toBeCloseTo(0.9);
    expect(statusUpdateCacheProbes(reqs).map((r) => r.ordinal)).toEqual([5]);
    expect(aggregate(reqs)).toMatchObject({ requests: 4, input: 1350, cacheRead: 4650, costUsd: 0.0016 });
    expect(hitRate(0, 0, 0)).toBeNull();
    const rounds = patrolRounds(reqs, [{ kind: "patrol", dotId: "dot1", sessionId: "ses1", attrs: { patrol: "0" }, status: "delivered" }]);
    expect(rounds).toHaveLength(1);
    expect(rounds[0]).toMatchObject({ seqs: ["0"], usage: { requests: 1, costUsd: 0.0001 } });
  });
});

describe("验收脚本的干跑", () => {
  it("走完两步：联网查资料（经本机假的 DeepSeek 搜索）→ 下单 → Agent 改仓库 → 交回结果 → 触发巡检；请求自动处理；报告写好、密钥哪里都没有", async () => {
    const root = tempRoot("opendots-m2-dry-");
    const lines: string[] = [];
    const scrubber = new Scrubber();
    const r = await runDryAcceptance({ root, print: (l) => lines.push(l), scrubber });
    // 入口脚本传进去的去密钥工具读到了密钥：未捕获的异常打印前也会去掉它
    expect(scrubber.scrub("probe", `x ${r.fakeKey} y`)).toBe("x ‹secret:deepseek_api_key› y");
    const failed = r.checks.filter((c) => !c.ok);
    expect(r.failure, r.summary).toBeNull();
    expect(failed.filter((c) => !c.soft), r.summary).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.codexErrors).toEqual([]);

    // 搜索经真的 deepseek 来源发到本机假服务器：带着假密钥，请求体照 Search API
    expect(r.searchRequests.length).toBeGreaterThan(0);
    expect(r.searchRequests[0]).toMatchObject({ method: "POST", url: "/v1/tools/search", bearerOk: true, body: { query: "SemVer 2.0.0 pre-release hyphen", count: 8, need_content: false } });

    // 请求自动处理：信息搜集批准、Agent 审批拒绝、Dot 的提问答"按你的判断办"、新 Dot 不建
    const approvals = r.report.approvals as { kind: string; optionId: string | null; text: string | null; outcome: string }[];
    const byKind = (k: string) => approvals.filter((x) => x.kind === k);
    expect(byKind("info_approval").map((x) => x.optionId)).toEqual(["approve"]);
    expect(byKind("agent_approval").map((x) => x.optionId)).toEqual(["decline"]);
    expect(byKind("dot_question").map((x) => x.text)).toEqual([ANSWER_TEXT]);
    expect(byKind("dot_proposal").map((x) => x.optionId)).toEqual(["decline"]);
    expect(approvals.every((x) => x.outcome === "已受理")).toBe(true);
    expect(r.agentDecisions).toEqual(["decline"]);

    // 报告：两张单都完成、有巡检那一轮的用量、每次请求的用量、信息搜集的用量和外发次数
    const report = JSON.parse(readFileSync(r.reportFile, "utf8")) as Record<string, any>;
    expect(report.mode).toBe("dry");
    expect(report.workOrders.map((w: { status: string }) => w.status)).toEqual(["completed", "completed"]);
    expect(report.workOrders[0].timeline.map((t: { status: string }) => t.status)).toEqual(["submitted", "working", "completed"]);
    expect(report.patrol.rounds.length).toBeGreaterThan(0);
    expect(report.infoTasks).toHaveLength(1);
    expect(report.infoTasks[0]).toMatchObject({ status: "completed", searches: 1, searchesSent: 1, outbound: 1, sourceUrls: ["https://semver.org/"] });
    expect(report.usage.perDot.map((d: { role: string }) => d.role).sort()).toEqual(["chief", "specialist"]);
    expect(report.usage.perRequest.length).toBeGreaterThan(4);
    expect(report.totals.searchesSent).toBe(1);
    expect(report.note.text).toContain("https://semver.org/");
    expect(report.steps.map((s: { step: string }) => s.step)).toEqual(["密钥", "建项目和 Dot", "第一步", "第二步（巡检）", "第二张任务单"]);

    // 密钥：报告、日志、数据目录里都没有（脚本自己查过一遍，这里再从外面查一遍）
    expect(r.checks.find((c) => c.name === "数据目录、项目、日志里没有密钥原文")?.ok).toBe(true);
    expect(r.checks.find((c) => c.name === "平台子进程和 Codex 的环境变量、命令行里没有密钥")?.ok).toBe(true);
    // 花费保护写进了设置，检查按每个 Dot 算
    expect(report.settings.runaway.dailyCostUsd).toBe(2);
    expect(report.settings.info.maxCostUsd).toBe(0.3);
    expect(report.settings.patrol.intervalMin).toBe(5);
    expect(report.totals.perDot.map((d: { dotName: string }) => d.dotName).sort()).toEqual(["仓库管家", "总管"]);
    expect(r.checks.some((c) => c.name.startsWith("每个 Dot 的花费") && c.ok)).toBe(true);
    const leak = filesContainingSecret([root], r.fakeKey, { exclude: [r.keyFile] });
    expect(leak.hits).toEqual([]);
    expect(leak.scanned).toBeGreaterThan(5);
    expect(lines.join("\n")).not.toContain(r.fakeKey);
    expect(r.summary).toContain("结论：通过");
  });
});
