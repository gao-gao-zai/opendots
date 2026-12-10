// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 58（m2-spec 9.2）：你直接新建 Agent。新开 worktree 再建 Agent，完全访问不用批准；汇报、出错、受限、停止、
// 工作区初始化失败变成给你的通知，不投给任何 Dot；提问进收件箱；空闲后可以归档，占名额时归档被拒；
// 你建的 Agent 正在 running 时重启，重启摘要里写着它，平台照常启动（6.1、6.2、6.4、7.8）。
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Scenario, git, type FakeAgentSession, type TurnScript } from "../src/index.ts";
import { pairBrowser } from "./helpers/g5-agents-info2.ts";
import { mockSandboxOptions } from "./helpers/mock-sandbox.ts";

vi.setConfig({ testTimeout: 120_000 });

let s: Scenario | null = null;
const scratch: string[] = [];
afterEach(async () => {
  await s?.close();
  s = null;
  for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** 按任务简报里的记号分派脚本（[[report]] 之类）；重启前后共用同一个。 */
function byTag(plans: Record<string, (sess: FakeAgentSession) => Promise<void> | void>): TurnScript {
  return async (sess, turn) => {
    for (const [tag, plan] of Object.entries(plans)) {
      if (turn.text.includes(`[[${tag}]]`)) return plan(sess);
    }
  };
}

const LONG_TAIL = `${"安装步骤的细节。".repeat(100)}【汇报结尾】`;

const SCRIPT = byTag({
  report: async (sess) => {
    sess.message("改好了。");
    await sess.submitReport({ status: "done", summary: `汇报：README 里补上了安装步骤。${LONG_TAIL}` });
    sess.endTurn("completed");
  },
  error: (sess) => {
    sess.message("编译中……");
    sess.endTurn("failed", { kind: "other", message: "编译器崩溃了：段错误" });
  },
  limit: (sess) => {
    sess.message("额度用完了。");
    sess.endTurn("failed", { kind: "usage_limit", message: "You've hit your usage limit." });
  },
  ask: (sess) => {
    const r = sess.request({ kind: "agent_question", title: "升级依赖？", body: "要不要顺便把依赖升级到最新版？" });
    void r.answered.then(async () => {
      await sess.submitReport({ status: "done", summary: "按你的回答办好了" });
      sess.endTurn("completed");
    });
  },
  // 一直在跑（占着名额），由测试来停或重启。
  long: (sess) => sess.message("还在干活……"),
});

function rootWs(sc: Scenario): string {
  return sc.find("workspaces", { kind: "project_root" })[0]!.id;
}

/** 你直接建一个 Agent（agent.create，没有 Dot）。 */
async function create(sc: Scenario, title: string, tag: string, extra: Record<string, unknown> = {}): Promise<string> {
  const out = (await sc.run("user", {
    type: "agent.create",
    payload: { workspaceId: rootWs(sc), title, brief: `${title}。[[${tag}]] 完成后用 submit_report 汇报。`, preset: "workspace_write", ...extra },
  })) as { agentId: string };
  return out.agentId;
}

function updatesOf(sc: Scenario, agentId: string) {
  return sc.find("notifications", { kind: "agent_update", agentId });
}

/** 没有投给任何 Dot：这个 Agent 没有一条投递，Dot 也没被唤醒过。 */
function expectNoDot(sc: Scenario, agentId: string): void {
  expect(sc.get("agents", agentId).dotId).toBeNull();
  expect(sc.find("deliveries", { agentId })).toHaveLength(0);
  expect(sc.find("deliveries", { dotId: sc.dotId })).toHaveLength(0);
  expect(sc.model.requests).toHaveLength(0);
}

describe("场景 58：你直接新建 Agent", () => {
  it("场景 58：新开 worktree 再建 Agent，完全访问不用批准；交回汇报变成给你的通知；空闲后能归档，占名额时归档被拒", async () => {
    s = await Scenario.create({ http: true, script: SCRIPT });
    const sc = s;
    const web = await pairBrowser(sc);

    // 新开 worktree（你直接建的，不用批准）。
    const wsRes = await web.post("/workspaces", { commandId: "web:ws-1", projectId: sc.projectId, shortName: "try-it" });
    expect(wsRes.status).toBe(200);
    const { workspaceId } = ((await wsRes.json()) as { result: { workspaceId: string } }).result;
    await sc.until("worktree 建好", () => sc.get("workspaces", workspaceId).status === "ready");
    const ws = sc.get("workspaces", workspaceId);
    expect(ws.kind).toBe("worktree");
    expect(ws.branch).toBe("opendots/adhoc-try-it");
    expect(existsSync(ws.path)).toBe(true);
    expect(git(sc.repo, "branch", "--list", "opendots/adhoc-try-it")).toContain("opendots/adhoc-try-it");
    expect(sc.find("requests", { kind: "workspace_request" })).toHaveLength(0);

    // 在里面建一个完全访问、联网的 Agent：不用批准，直接启动。
    const agRes = await web.post("/agents", {
      commandId: "web:agent-1",
      workspaceId,
      title: "写说明",
      brief: "写说明。[[report]] 完成后用 submit_report 汇报。",
      preset: "full_access",
      network: true,
    });
    expect(agRes.status).toBe(200);
    const agentId = ((await agRes.json()) as { result: { agentId: string } }).result.agentId;
    await sc.until("Agent 交回汇报", () => sc.get("agents", agentId).status === "completed");
    expect(sc.find("requests", { kind: "spawn_approval" })).toHaveLength(0);
    expect(sc.get("agents", agentId).spawnApprovalRequestId).toBeNull();
    const sess = sc.codex.session(agentId)!;
    expect(sess.input.preset).toBe("full_access");
    expect(sess.input.network).toBe(true);
    expect(sess.input.cwd).toBe(ws.path);

    // 汇报变成给你的通知，不投给任何 Dot。
    const notes = updatesOf(sc, agentId);
    expect(notes).toHaveLength(1);
    expect(notes[0]!.title).toBe("Agent「写说明」交回了汇报");
    expect(notes[0]!.body).toContain("汇报：README 里补上了安装步骤");
    // 正文只取汇报的前 500 字（6.2），中间消息"改好了。"丢掉，不另发通知。
    expect(notes[0]!.body).not.toContain("【汇报结尾】");
    expect(notes[0]!.body).toMatch(/\n…（已截断，共 \d+ 字）$/);
    expect(notes[0]!.body.length).toBeLessThan(560);
    expect(notes[0]!.dotId).toBeNull();
    const listed = await web.get("/notifications?status=unread");
    const items = ((await listed.json()) as { items: { kind: string; agentId: string | null }[] }).items;
    expect(items.filter((n) => n.kind === "agent_update").map((n) => n.agentId)).toEqual([agentId]);
    expectNoDot(sc, agentId);

    // 占着名额的归档被拒。
    const busy = await create(sc, "长任务", "long");
    await sc.until("长任务在跑", () => sc.get("agents", busy).status === "running");
    const rejected = await web.post(`/agents/${busy}/archive`, { commandId: "web:archive-busy" });
    expect(rejected.status).toBe(409);
    const err = ((await rejected.json()) as { error: { code: string; message: string } }).error;
    expect(err.code).toBe("invalid_state");
    expect(err.message).toBe("Agent 处于 running，还占着并发名额：请先停止它");
    expect(sc.get("agents", busy).status).toBe("running");

    // 空闲后可以归档。
    const ok = await web.post(`/agents/${agentId}/archive`, { commandId: "web:archive-idle" });
    expect(ok.status).toBe(200);
    await sc.settle();
    expect(sc.get("agents", agentId).status).toBe("archived");
    expectNoDot(sc, agentId);
    expectNoDot(sc, busy);
  });

  it("场景 58：出错、受限、停止、工作区初始化失败都变成给你的通知，不投给任何 Dot", async () => {
    const bin = mkdtempSync(join(tmpdir(), "opendots-s58-bin-"));
    scratch.push(bin);
    // 只验证命令失败通知，显式使用没有隔离的假 runner。
    s = await Scenario.create({ script: SCRIPT, app: mockSandboxOptions(bin) });
    const sc = s;

    const broken = await create(sc, "编译", "error");
    await sc.until("编译出错", () => updatesOf(sc, broken).length > 0);
    const errNote = updatesOf(sc, broken);
    expect(errNote).toHaveLength(1);
    expect(errNote[0]!.title).toBe("Agent「编译」出错了");
    expect(errNote[0]!.body).toContain("编译器崩溃了：段错误");
    expectNoDot(sc, broken);

    const stopped = await create(sc, "长任务", "long");
    await sc.until("长任务在跑", () => sc.get("agents", stopped).status === "running");
    await sc.run("user", { type: "agent.stop", payload: { agentId: stopped, by: "user", reason: "不做了" } });
    await sc.until("Agent 已停止", () => sc.get("agents", stopped).status === "stopped");
    const stopNote = updatesOf(sc, stopped);
    expect(stopNote.map((n) => n.title)).toEqual(["Agent「长任务」已停止"]);
    expectNoDot(sc, stopped);

    // 工作区初始化失败：在等它的 Agent 转为 failed，你收到通知。
    await sc.approveCommand("init", "prepare", process.platform === "win32" ? "[Console]::Error.WriteLine('依赖装不上'); exit 3" : "echo 依赖装不上 >&2; exit 3");
    const wsOut = (await sc.run("user", { type: "workspace.create", payload: { projectId: sc.projectId, shortName: "broken-init" } })) as { workspaceId: string };
    const waiting = (await sc.run("user", {
      type: "agent.create",
      payload: { workspaceId: wsOut.workspaceId, title: "装依赖", brief: "装依赖。[[report]]", preset: "workspace_write" },
    })) as { agentId: string; status: string; queuedReason: string | null };
    expect(waiting.status).toBe("queued");
    expect(waiting.queuedReason).toBe("workspace_not_ready");
    await sc.until("初始化失败", () => sc.get("workspaces", wsOut.workspaceId).status === "init_failed");
    const failed = sc.get("agents", waiting.agentId);
    expect(failed.status).toBe("failed");
    expect(failed.failReason).toContain("工作区初始化失败");
    expect(sc.codex.session(waiting.agentId)).toBeNull();
    const initNote = updatesOf(sc, waiting.agentId);
    expect(initNote).toHaveLength(1);
    expect(initNote[0]!.body).toContain(`工作区 ${wsOut.workspaceId} 初始化失败`);
    expect(initNote[0]!.body).toContain("Agent 已转为 failed");
    expect(initNote[0]!.body).toContain("依赖装不上");
    expect(sc.find("notifications", { kind: "init_failed" })).toHaveLength(1);
    expectNoDot(sc, waiting.agentId);

    // 受限（放在最后：账号受限后同一账号的新 Agent 都会排队）。
    const limited = await create(sc, "重构", "limit");
    await sc.until("Agent 受限", () => sc.get("agents", limited).status === "limited");
    const limNote = updatesOf(sc, limited);
    expect(limNote).toHaveLength(1);
    expect(limNote[0]!.title).toBe("Agent「重构」额度受限");
    expectNoDot(sc, limited);
  });

  it("场景 58：提问进收件箱，你在网页上回答后送回 Agent；不投给任何 Dot", async () => {
    s = await Scenario.create({ http: true, script: SCRIPT });
    const sc = s;
    const web = await pairBrowser(sc);
    const agentId = await create(sc, "升级", "ask");
    await sc.until("Agent 在等回答", () => sc.find("requests", { agentId, status: "pending" }).length === 1);
    const req = sc.one("requests", { agentId, status: "pending" });
    expect(req.kind).toBe("agent_question");
    expect(req.dotId).toBeNull();
    expect(req.body).toContain("要不要顺便把依赖升级到最新版？");

    const inbox = await web.get("/requests?status=pending");
    expect(inbox.status).toBe(200);
    const items = ((await inbox.json()) as { items: { id: string; kind: string; agentId: string | null; dotId: string | null }[] }).items;
    expect(items.map((r) => [r.id, r.kind, r.agentId, r.dotId])).toEqual([[req.id, "agent_question", agentId, null]]);

    const res = await web.post(`/requests/${encodeURIComponent(req.id)}/respond`, { commandId: "web:answer-1", text: "升级吧" });
    expect(res.status).toBe(200);
    // 脚本收到回答后才经 MCP 交汇报（不在 FakeCodex 的 idle 里）：订阅事件等它，再 settle。
    await sc.waitFor("回答送回、Agent 交回汇报", () => sc.get("agents", agentId).status === "completed");
    await sc.settle();
    const sess = sc.codex.session(agentId)!;
    expect(sess.responses).toHaveLength(1);
    expect(sess.responses[0]!.response).toMatchObject({ kind: "answer", text: "升级吧" });
    expect(sc.get("requests", req.id).answeredBy).toBe("user");
    expectNoDot(sc, agentId);
  });

  it("场景 58：你建的 Agent 正在 running 时重启：重启摘要里写着它，平台照常启动", async () => {
    s = await Scenario.create({ script: SCRIPT });
    const agentId = await create(s, "长任务", "long");
    await s.until("长任务在跑", () => s!.get("agents", agentId).status === "running");
    expect(s.codex.session(agentId)).not.toBeNull();

    s = await s.restart({ crash: true, script: SCRIPT });
    const sc = s;
    await sc.settle();
    expect(sc.events("runtime.reconciled")).toHaveLength(2);
    expect(sc.get("agents", agentId).status).toBe("interrupted");
    const summary = sc.one("notifications", { kind: "restart_summary" });
    expect(summary.title).toBe("OpenDots 已重启");
    expect(summary.body).toContain(`你直接管的 Agent「长任务」（${agentId}）：\n被中断：\n- 「长任务」（${agentId}）`);
    // 只有给你的摘要，不投给任何 Dot。
    expect(summary.body.split("\n")[0]).toContain("通知了 0 个 Dot。");
    expect(sc.find("deliveries", {})).toHaveLength(0);
    expect(sc.find("notifications", { kind: "agent_update", agentId })).toHaveLength(0);

    // 平台照常启动：你还能继续建 Agent、它照常跑完。
    const next = await create(sc, "写说明", "report");
    await sc.until("新建的 Agent 交回汇报", () => sc.get("agents", next).status === "completed");
    expect(updatesOf(sc, next).map((n) => n.title)).toEqual(["Agent「写说明」交回了汇报"]);
    expect(sc.model.requests).toHaveLength(0);
  });
});
