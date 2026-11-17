// SPDX-License-Identifier: GPL-3.0-or-later
// 集成阶段 core 的补漏：index.ts 的导出、巡检到点的纯计算、新开会话失败告诉总 Dot、进程意外退出算连续失败、
// 收尾两条路上清空 errorStreak、停止超时的 Agent 归档、Draft.find 的条数限制、停滞检测等停止时的检查点、
// 总 Dot 不核对巡检间隔、Dot 名字不能有换行、info_result 截断的说明、info_mcp_changed、glob 太复杂、
// 重启摘要里"通知了几个 Dot"。
import { describe, expect, it } from "vitest";
import { ids } from "@opendots/contracts";
import * as core from "../src/index.ts";
import { Draft } from "../src/draft.ts";
import { patrolDueAt } from "../src/patrol.ts";
import { CoreSim, MODEL, boot, deliveries, endTurn, report, setup, spawn } from "./regress/helpers.ts";
import { accept, createOrder, deliveriesOf, setupA } from "./m2-a-helpers.ts";
import { claim, infoSetup, infoStart, result, runEffect, settle, task, tryStart, usage } from "./m2-d-helpers.ts";

const MIN = 60_000;

let mutations = 0;
function mutate(s: CoreSim, fn: (d: Draft) => void): void {
  const d = new Draft(s.state, { now: s.now, newId: (k) => s.newId(k) });
  fn(d);
  s.state.apply(d.output(), `cmd:mutate:core-int:${++mutations}`, s.now);
}

function startAgent(s: CoreSim, dotId: string, ws: string, extra: Record<string, unknown> = {}): string {
  const { agentId } = spawn(s, dotId, ws, extra);
  boot(s, agentId);
  return agentId;
}

let procNo = 0;
/** 登记 Agent 现在这一代的进程，返回进程编号。 */
function started(s: CoreSim, agentId: string): string {
  const a = s.get("agents", agentId);
  const processId = `prc_ci${++procNo}`;
  s.run("process", {
    type: "process.started",
    payload: { processId, ownerKind: "agent", ownerId: agentId, agentId, generation: a.generation, pid: 100 + procNo, startedAtOs: "x", commandLine: "codex", container: "cg" },
  });
  return processId;
}

function crash(s: CoreSim, processId: string) {
  return s.run("process", { type: "process.exited", payload: { processId, exitCode: 1, terminateReason: null } });
}

function patrol(s: CoreSim, dotId: string) {
  const seq = s.get("dots", dotId).patrol.seq;
  return s.run(
    "watchdog",
    { type: "watchdog.fire", payload: { rule: "model_patrol", objectId: dotId, version: seq, repeat: null, extra: { activity: {} } } },
    `${ids.watchdog("model_patrol", dotId, seq)}:ci${++mutations}`,
  );
}

function worktreeNamed(s: CoreSim, dotId: string, projectId: string, name: string): string {
  const r = s.run("dot", { type: "workspace.request", payload: { dotId, projectId, kind: "worktree", shortName: name } }).result as { workspaceId: string };
  const eff = s.one("workspace.create_worktree", (e) => (e.body.payload as { workspaceId: string }).workspaceId === r.workspaceId);
  s.succeed(eff, { path: `/data/worktrees/${r.workspaceId}`, branch: `opendots/${name}`, headCommit: "base1" });
  return r.workspaceId;
}

describe("index.ts 的导出", () => {
  it("信息搜集的文字版、日花费、巡检到点的纯计算、看板都能从包入口拿到", () => {
    expect(typeof core.formatInfoResult).toBe("function");
    expect(typeof core.infoCostOf).toBe("function");
    expect(typeof core.patrolDueAt).toBe("function");
    expect(typeof core.patrolIntervalMs).toBe("function");
    expect(typeof core.runStartOf).toBe("function");
    expect(typeof core.buildBoard).toBe("function");
    expect(typeof core.diffBoard).toBe("function");
  });

  it("formatInfoResult 和 info_read 的文字版同一个格式", () => {
    expect(core.formatInfoResult(result({ sources: [{ n: 1, kind: "url", ref: "https://example.com/opendots", title: "" }] }))).toBe(
      [
        "结论：\nOpenDots 是一个多 Agent 编排平台",
        "发现：\n1. 它用 Codex 跑 Agent（来源 [1]）",
        "来源：\n[1] （无标题） — https://example.com/opendots（网页）",
        "没查到的：\n- 没查到发布时间",
      ].join("\n\n"),
    );
    expect(core.formatInfoResult(result({ findings: [{ claim: "没注来源", sourceRefs: [] }], sources: [], gaps: [] }))).toBe(
      "结论：\nOpenDots 是一个多 Agent 编排平台\n\n发现：\n1. 没注来源（没有注明来源）",
    );
  });
});

describe("patrolDueAt：看门狗和决策函数共用的到点判断（5.2）", () => {
  it("运行满一个间隔才到点；Dot 自己的间隔优先；总 Dot、没有运行中的 Agent 都不到点", () => {
    const { s, dotId, rootWs } = setup();
    const dot = () => s.get("dots", dotId);
    expect(patrolDueAt(s.state, dot(), Date.parse(s.now), 15)).toBe("没有运行中的 Agent");
    const a = startAgent(s, dotId, rootWs);
    s.advance(14 * MIN);
    expect(patrolDueAt(s.state, dot(), Date.parse(s.now), 15)).toBe("还没到巡检时间");
    s.advance(MIN);
    const due = patrolDueAt(s.state, dot(), Date.parse(s.now), 15);
    expect(typeof due === "string" ? due : due.agents.map((x) => x.id)).toEqual([a]);
    expect(core.patrolIntervalMs({ patrolIntervalMin: 30 }, 15)).toBe(30 * MIN);
    expect(core.patrolIntervalMs({ patrolIntervalMin: null }, 15)).toBe(15 * MIN);
    expect(patrolDueAt(s.state, { ...dot(), patrolIntervalMin: 30 }, Date.parse(s.now), 15)).toBe("还没到巡检时间");
    expect(patrolDueAt(s.state, { ...dot(), role: "chief" }, Date.parse(s.now), 15)).toBe("总 Dot 不巡检");
  });
});

describe("专业 Dot 新开会话失败：告诉下单的总 Dot（3.5）", () => {
  it("rotate 失败转 error：总 Dot 收到一条 pending 的平台通知", () => {
    const a = setupA();
    const wo = createOrder(a.s, a.chief, a.spec);
    accept(a.s, a.spec, wo);
    a.s.run("user", { type: "dot.session.start_new", payload: { dotId: a.spec } });
    const rot = a.s.one("dot.session.rotate", (e) => (e.body.payload as { dotId: string }).dotId === a.spec);
    a.s.fail(rot, "磁盘满了");
    expect(a.s.get("dots", a.spec)).toMatchObject({ status: "error", rotating: false });
    const health = deliveriesOf(a.s, a.chief, "platform_notice").filter((x) => x.attrs.dot === a.spec && x.attrs.work_orders);
    expect(health).toHaveLength(1);
    expect(health[0]).toMatchObject({ status: "pending", source: "platform", attrs: { work_orders: wo } });
  });
});

describe("进程意外退出算一轮失败（5.4）", () => {
  it("running 时进程退出：连续失败的轮次加一，到 3 轮提醒一次；同一个错误也记进 errorStreak", () => {
    const { s, dotId, rootWs } = setup();
    const a = startAgent(s, dotId, rootWs);
    mutate(s, (d) => d.update("agents", a, { failedTurnStreak: 2, errorStreak: { signature: "error:agent 进程意外退出", count: 2, warned: false } }));
    crash(s, started(s, a));
    expect(s.get("agents", a)).toMatchObject({ status: "failed", failedTurnStreak: 3, errorStreak: { count: 3, warned: true } });
    const rules = deliveries(s, dotId, "watchdog").map((x: { attrs: Record<string, string> }) => x.attrs.rule);
    expect(rules).toContain("turn_failures");
    expect(rules).toContain("repeated_error");
    expect(deliveries(s, dotId, "agent_error")).toHaveLength(1);
  });
});

describe("收尾时清空 errorStreak 的另外两条路（5.4）", () => {
  /** 一轮交了 done 的汇报、结束时还有命令在跑：停在收尾第 1 步，等命令跑完。 */
  function finishingWithCommand() {
    const x = setup();
    const a = startAgent(x.s, x.dotId, x.rootWs);
    const turnId = x.s.get("agents", a).currentTurnId!;
    x.s.ingest(a, {
      type: "item.updated",
      turnId,
      item: { id: `itm:codex:${a}:c1`, nativeId: "c1", type: "command", status: "in_progress", text: null, command: "sleep 100", cwd: null, exitCode: null, output: null, files: null, requestId: null },
    });
    mutate(x.s, (d) => d.update("agents", a, { errorStreak: { signature: "error:a", count: 2, warned: false } }));
    report(x.s, a);
    endTurn(x.s, a);
    expect(x.s.get("agents", a)).toMatchObject({ status: "finishing", finishing: { step: 1 }, errorStreak: { count: 2 } });
    return { ...x, a };
  }

  it("收尾中进程退出：收尾走完就清空", () => {
    const { s, a } = finishingWithCommand();
    crash(s, started(s, a));
    expect(s.get("agents", a)).toMatchObject({ status: "completed", errorStreak: null });
  });

  it("重启对账接着收尾：收尾走完就清空", () => {
    const { s, a } = finishingWithCommand();
    s.run("startup", { type: "runtime.reconcile", payload: { startedAt: s.now, firstStart: false } });
    expect(s.get("agents", a)).toMatchObject({ status: "completed", errorStreak: null });
  });
});

describe("停止超时的 Agent 归档（4.5、6.4）", () => {
  it("没超时的拒绝；超时的记下待归档、再结束一次进程，进程退出、停止走完后自动归档", () => {
    const { s, dotId, rootWs } = setup();
    const a = startAgent(s, dotId, rootWs);
    const proc = started(s, a);
    s.run("user", { type: "agent.stop", payload: { agentId: a, by: "user" } });
    expect(s.try("user", { type: "agent.archive", payload: { agentId: a } })).toMatchObject({ ok: false, code: "invalid_state" });
    const v = s.get("agents", a).version;
    s.run("watchdog", { type: "watchdog.fire", payload: { rule: "stopping_timeout", objectId: a, version: v, repeat: null, extra: { activity: {} } } });
    expect(s.get("agents", a).stopping?.timedOut).toBe(true);
    const before = s.pending("process.terminate").length;
    const r = s.run("user", { type: "agent.archive", payload: { agentId: a } });
    expect(r.result).toEqual({ agentId: a, status: "stopping" });
    expect(s.get("agents", a)).toMatchObject({ status: "stopping", archivePending: true });
    expect(s.pending("process.terminate").length).toBe(before + 1);
    expect(deliveries(s, dotId, "user_agent_action").at(-1)!.text).toContain("停止已经超时");
    s.run("process", { type: "process.exited", payload: { processId: proc, exitCode: null, terminateReason: "stop" } });
    expect(s.get("agents", a).status).toBe("archived");
  });
});

describe("Draft.find：这条命令改过的行和 limit（m1-spec 5.1）", () => {
  it("前几条被改得不再匹配时，照样补足 limit 条", () => {
    const s = new CoreSim();
    for (let i = 0; i < 5; i++) {
      mutate(s, (d) =>
        d.put("notifications", { id: `ntf_${i}`, kind: "dot_error", status: "unread", dotId: null, agentId: null, workOrderId: null, title: `t${i}`, body: "", createdAt: d.now, readAt: null }),
      );
      s.advance(1000);
    }
    const d = new Draft(s.state, { now: s.now, newId: (k) => s.newId(k) });
    d.update("notifications", "ntf_0", { status: "read", readAt: s.now });
    d.update("notifications", "ntf_1", { status: "read", readAt: s.now });
    expect(d.find("notifications", { status: "unread" }, { orderBy: "createdAt", limit: 2 }).map((x) => x.id)).toEqual(["ntf_2", "ntf_3"]);
    expect(d.find("notifications", { status: "unread" }, { orderBy: "createdAt", desc: true, limit: 2 }).map((x) => x.id)).toEqual(["ntf_4", "ntf_3"]);
    expect(d.find("notifications", { status: "read" }, { orderBy: "createdAt", limit: 1 }).map((x) => x.id)).toEqual(["ntf_0"]);
  });
});

describe("停滞检测：进程意外退出后的检查点提交还没出来，这次不计数（5.3）", () => {
  it("结果出来后的下一次巡检算进展", () => {
    const { s, dotId, rootWs, projectId } = setup();
    const wo = (s.run("dot", { type: "work_order.open", payload: { dotId, title: "补齐登录接口" } }).result as { workOrderId: string }).workOrderId;
    // 另一个一直在跑的 Agent，让巡检照常到点。
    startAgent(s, dotId, rootWs, { title: "别的活", preset: "read_only" });
    const ws = worktreeNamed(s, dotId, projectId, "w1");
    const a = startAgent(s, dotId, ws, { workOrderId: wo });
    s.advance(15 * MIN);
    crash(s, started(s, a));
    expect(s.get("agents", a).status).toBe("failed");
    expect(s.pending("checkpoint.commit")).toHaveLength(1);
    patrol(s, dotId);
    expect(s.get("workOrders", wo).stall).toEqual({ count: 0, level: 0, lastCheckedAt: null, lastErrorSignature: null });
    expect(deliveries(s, dotId, "patrol").at(-1)!.text).toContain("有一轮刚结束，结果还没出来，这次不计数");
    s.succeed(s.one("checkpoint.commit"), { commit: "c1", skipped: null, head: "c1", excludedLarge: [], excludedArtifacts: [] });
    s.advance(15 * MIN);
    patrol(s, dotId);
    expect(deliveries(s, dotId, "patrol").at(-1)!.text).toContain("自上次巡检有新的检查点提交 1 个");
  });
});

describe("停滞检测：合并成功算进展（5.3）", () => {
  it("自上次巡检有挂在这张单上的合并转成 merged：计数清零；更早的合并不算", () => {
    const { s, dotId, rootWs, projectId } = setup();
    const wo = (s.run("dot", { type: "work_order.open", payload: { dotId, title: "补齐登录接口" } }).result as { workOrderId: string }).workOrderId;
    startAgent(s, dotId, rootWs, { workOrderId: wo });
    const merge = (id: string) =>
      mutate(s, (d) =>
        d.put("merges", {
          id,
          projectId,
          dotId,
          workOrderId: wo,
          sourceBranch: "opendots/auth",
          targetBranch: "main",
          status: "merged",
          oldTarget: "base1",
          mergeCommit: "m1",
          tree: null,
          conflictFiles: [],
          checkRunId: null,
          tempWorkspaceId: null,
          checkedOutAt: null,
          attempt: 1,
          checkSkip: null,
          message: null,
          createdAt: d.now,
          updatedAt: d.now,
        }),
      );
    s.advance(15 * MIN);
    patrol(s, dotId);
    expect(s.get("workOrders", wo).stall).toMatchObject({ count: 1 });
    s.advance(MIN);
    merge("mrg_1");
    s.advance(14 * MIN);
    patrol(s, dotId);
    expect(s.get("workOrders", wo).stall).toMatchObject({ count: 0, level: 0 });
    expect(deliveries(s, dotId, "patrol").at(-1)!.text).toContain("自上次巡检有合并成功 1 次");
    s.advance(15 * MIN);
    patrol(s, dotId);
    expect(s.get("workOrders", wo).stall).toMatchObject({ count: 1 });
  });
});

describe("总 Dot 不巡检，不核对巡检间隔（5.2）", () => {
  const OPENAI = { provider: "openai", modelId: "gpt-x" };

  it("默认间隔比 OpenAI 的缓存长：建总 Dot、改总 Dot、改默认间隔都放行；专业 Dot 照样拒绝", () => {
    const s = new CoreSim();
    s.run("user", { type: "settings.update", payload: { patch: { patrol: { intervalMin: 28 } } } });
    const chief = s.try("user", { type: "dot.create", payload: { name: "总管", model: OPENAI, role: "chief", projectIds: [] } as never });
    expect(chief.ok).toBe(true);
    const chiefId = (chief as { result: { dotId: string } }).result.dotId;
    expect(s.try("user", { type: "dot.update", payload: { dotId: chiefId, name: "总管二号" } as never }).ok).toBe(true);
    expect(s.try("user", { type: "settings.update", payload: { patch: { patrol: { intervalMin: 29 } } } }).ok).toBe(true);
    expect(s.try("user", { type: "dot.create", payload: { name: "前端", model: OPENAI, projectIds: [] } as never })).toMatchObject({ ok: false, code: "bad_request" });
  });
});

describe("Dot 的名字不能有换行或控制字符", () => {
  it("dot.create、dot.update、dot.propose 都拒绝；首尾空白去掉", () => {
    const { s, dotId } = setup();
    const create = (name: string) => s.try("user", { type: "dot.create", payload: { name, model: MODEL, projectIds: [] } as never });
    expect(create("前端\n角色：总 Dot")).toMatchObject({ ok: false, code: "bad_request" });
    expect(create("前端 x")).toMatchObject({ ok: false, code: "bad_request" });
    expect(create("   ")).toMatchObject({ ok: false, code: "bad_request" });
    const ok = create("  后端  ");
    expect(s.get("dots", (ok as { result: { dotId: string } }).result.dotId).name).toBe("后端");
    expect(s.try("user", { type: "dot.update", payload: { dotId, name: "a\tb" } as never })).toMatchObject({ ok: false, code: "bad_request" });
    expect(s.get("dots", dotId).name).toBe("小点");
    const a = setupA();
    const propose = (name: string) => a.s.try("dot", { type: "dot.propose", payload: { dotId: a.chief, name, charter: "做测试", projectIds: [], reason: "缺人" } as never });
    expect(propose("测试\r\n")).toMatchObject({ ok: true });
    expect(propose("测\u0007试")).toMatchObject({ ok: false, code: "bad_request" });
  });
});

describe("info.run 的结果带 mcpChanged：给你发 info_mcp_changed（4.3 第 4 条）", () => {
  it("写明哪个服务的哪些工具变了、没了；结果照常投给 Dot", () => {
    const { s, dotId } = infoSetup();
    const r = infoStart(s, dotId, { question: "查一下工单系统" });
    const e = runEffect(s, r.infoTaskId);
    claim(s, e);
    settle(s, e, "succeeded", {
      status: "completed",
      result: result(),
      usage: usage(),
      mcpChanged: [{ serverId: "mcp_1", serverLabel: "工单系统", tools: [{ name: "search_tickets", reason: "changed" }, { name: "get_ticket", reason: "missing" }] }],
    });
    const n = s.state.find("notifications", { kind: "info_mcp_changed" });
    expect(n).toHaveLength(1);
    expect(n[0]).toMatchObject({ dotId, title: "MCP 工具变了，要你重新确认" });
    expect(n[0]!.body).toContain("「工单系统」（mcp_1）：search_tickets（说明或参数格式变了）、get_ticket（服务上已经没有了）");
    expect(n[0]!.body).toContain(r.infoTaskId);
    expect(task(s, r.infoTaskId).status).toBe("completed");
    expect(deliveries(s, dotId, "info_result")).toHaveLength(1);
  });

  it("没有变化不发", () => {
    const { s, dotId } = infoSetup();
    const r = infoStart(s, dotId);
    const e = runEffect(s, r.infoTaskId);
    claim(s, e);
    settle(s, e, "succeeded", { status: "completed", result: result(), usage: usage(), mcpChanged: [] });
    expect(s.state.find("notifications", { kind: "info_mcp_changed" })).toHaveLength(0);
  });
});

describe("info.start：glob 太复杂的 paths 登记时就拒绝（4.2）", () => {
  it("花括号展开超过 32 个、相对根目录的部分超过 256 字的拒绝；正好 32 个、不是 glob 的长路径可以", () => {
    const { s, dotId } = infoSetup();
    const local = (paths: string[]) => tryStart(s, dotId, { mode: "local", paths });
    const r = local(["src/{a,b}/{c,d}/{e,f}/{g,h}/{i,j}.ts"]);
    expect(r.ok).toBe(true);
    expect(local(["src/{a,b}/{c,d}/{e,f}/{g,h}/{i,j}/{k,l}.ts"])).toMatchObject({ ok: false, code: "bad_request", message: expect.stringContaining("花括号展开后超过 32 个模式") });
    expect(local([`/tmp/demo/{a,b}/{c,d}/{e,f}/{g,h}/{i,j}/{k,l}`])).toMatchObject({ ok: false, code: "bad_request" });
    expect(local([`${"d".repeat(300)}/*.ts`])).toMatchObject({ ok: false, code: "bad_request", message: expect.stringContaining("glob 太长") });
    expect(local([`/tmp/demo/${"d".repeat(250)}/*.ts`]).ok).toBe(true);
    expect(local([`${"d".repeat(300)}/a.ts`]).ok).toBe(true);
    // {a} 没有逗号，当普通字符
    expect(local([`src/{a}/${"{x}".repeat(40)}.ts`]).ok).toBe(true);
  });
});

describe("联网信息搜集的批准请求带 sources（网页显示用）", () => {
  it("启用的搜索来源和 MCP 服务的名字合在一起", () => {
    const { s, dotId } = infoSetup({
      webRequiresApproval: true,
      searchSources: [
        { id: "s1", kind: "brave", label: "Brave", enabled: true },
        { id: "s2", kind: "tavily", label: "Tavily", enabled: false },
      ],
    });
    const r = infoStart(s, dotId);
    const req = s.get("requests", task(s, r.infoTaskId).approvalRequestId!);
    expect(req.data).toMatchObject({ searchSources: ["Brave"], mcpServers: [], sources: ["Brave"] });
  });
});

describe("重启摘要里\"通知了几个 Dot\"算上只收到 info_failed 的", () => {
  it("中断的信息搜集任务：算一个；任务单结束停下的不投递，不算", () => {
    const { s, dotId } = infoSetup();
    const r = infoStart(s, dotId);
    claim(s, runEffect(s, r.infoTaskId));
    s.run("startup", { type: "runtime.reconcile", payload: { startedAt: s.now, firstStart: false } });
    expect(s.state.find("notifications", { kind: "restart_summary" })[0]!.body).toContain("通知了 1 个 Dot。");

    const x = infoSetup();
    const r2 = infoStart(x.s, x.dotId);
    claim(x.s, runEffect(x.s, r2.infoTaskId));
    mutate(x.s, (d) => d.update("infoTasks", r2.infoTaskId, { stopRequestedBy: "work_order" }));
    x.s.run("startup", { type: "runtime.reconcile", payload: { startedAt: x.s.now, firstStart: false } });
    expect(x.s.state.find("notifications", { kind: "restart_summary" })[0]!.body).toContain("通知了 0 个 Dot。");
  });
});
