// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 45（m2-spec 9.2）：身份边界由平台强制（3.2，D-10、D-104、D-147）。
// 总 Dot 会话里没有 agent_spawn 等工具；直接以 actor=dot 提交的 agent.spawn、agent.message.send、request.respond、workspace.request
// 被决策函数拒绝；命令编号不带会话的、载荷里的 dotId 冒充别的 Dot 的、专业 Dot 操作别的 Dot 的 Agent 的，都返回 forbidden；
// 以 actor=dot 提交 agent.create、work_order.cancel(by=user) 被拒；专业 Dot 提交 work_order.create 被拒；第二个总 Dot 建不了；
// 总 Dot 改不了身份、项目和权限上限。
import { ChiefDotTools, SpecialistDotTools, TOOLSET_VERSION } from "@opendots/contracts";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Scenario } from "../src/index.ts";
import { FAUX_MODEL, asDot, currentSession, declaredTools, expectRejected } from "./helpers/g2-identity-mail.ts";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

/** m2-spec 3.2"总 Dot 的工具"那张表的全部工具。 */
const CHIEF_TOOLS = [
  "capabilities",
  "agent_list",
  "work_order_create",
  "work_order_cancel",
  "work_order_list",
  "work_order_read",
  "dot_list",
  "dot_status",
  "dot_send",
  "info_search",
  "info_read",
  "dot_propose",
  "ask_user",
  // 里程碑 3（m3-spec 5.1、5.4）
  "memory_create",
  "memory_update",
  "memory_delete",
  "memory_view",
  "memory_search",
  "dot_memory_index",
  "user_profile_update",
  // 里程碑 5（m5-spec 7.3）：总 Dot 和专员都有
  "schedule_request",
  // V7 的只读方法与资料查询。
  "skill_list", "skill_read", "model_candidates", "workflow_read",
];
/** 操作 Agent、工作区、计划和合并的工具：只有专业 Dot 有（D-104）。 */
const SPECIALIST_ONLY = [
  "agent_spawn",
  "agent_send",
  "agent_stop",
  "agent_answer",
  "agent_read",
  "workspace_request",
  "workspace_read",
  "work_order_open",
  "work_order_update",
  "plan_update",
  "branch_merge",
  "workflow_propose", "workflow_advance", "workflow_cancel",
];

let sc: Scenario;
let chief = "";
let be = "";
let fe = "";
let agentId = "";
let workspaceId = "";
let questionId = "";
let chiefOrder = "";

beforeAll(async () => {
  sc = await Scenario.create({
    chief: true,
    dots: [
      { name: "后端", charter: "管后端" },
      { name: "前端", charter: "管前端" },
    ],
    // 后端的 Agent 一开工就提一个问题，一直等着回答（一直是 running）。
    script: (sess, turn) => {
      if (turn.index === 0) sess.request({ kind: "agent_question", title: "问一下", body: "用哪个数据库？" });
    },
  });
  chief = sc.chiefDotId;
  be = sc.dots["后端"]!;
  fe = sc.dots["前端"]!;
  const ws = await sc.dotTool<{ workspaceId: string }>("workspace_request", { projectId: sc.projectId, kind: "worktree", shortName: "s45" }, { dotId: be });
  workspaceId = ws.workspaceId;
  await sc.until("worktree 建好", () => sc.get("workspaces", workspaceId).status === "ready");
  const spawned = await sc.dotTool<{ agentId: string }>(
    "agent_spawn",
    { title: "查数据库", brief: "看看用哪个数据库。完成后用 submit_report 汇报。", workspaceId, preset: "workspace_write" },
    { dotId: be },
  );
  agentId = spawned.agentId;
  await sc.until("后端的 Agent 提了问题", () => sc.find("requests", { kind: "agent_question", status: "pending" }).length === 1);
  questionId = sc.one("requests", { kind: "agent_question" }).id;
  chiefOrder = (await sc.issueWorkOrder({ title: "查数据库选型", toDotId: be })).workOrderId;
  expect(sc.get("workOrders", chiefOrder)).toMatchObject({ status: "submitted", issuerDotId: chief, dotId: be });
});

afterAll(async () => {
  await sc?.close();
});

/** 这些对象不能被越权的命令动过：Agent 还在跑、问题还没人回答、没有多出 Agent 和工作区、任务单还在等接受。 */
function expectUntouched(): void {
  expect(sc.get("agents", agentId)).toMatchObject({ status: "running", dotId: be });
  expect(sc.get("requests", questionId)).toMatchObject({ status: "pending", response: null });
  expect(sc.find("agents")).toHaveLength(1);
  expect(sc.find("workspaces", { kind: "worktree" })).toHaveLength(1);
  expect(sc.get("workOrders", chiefOrder).status).toBe("submitted");
  expect(sc.codex.session(agentId)!.steers).toEqual([]);
  expect(sc.codex.session(agentId)!.responses).toEqual([]);
}

describe("场景 45：身份边界由平台强制", () => {
  it("场景 45：总 Dot 会话里没有 agent_spawn 等工具，调了也只得到\"工具不存在\"", async () => {
    // 会话里存的工具集就是 3.2 那张表，没有操作 Agent、工作区、计划和合并的工具。
    const session = currentSession(sc, chief);
    expect(session.toolsetVersion).toBe(TOOLSET_VERSION);
    const names = session.tools.map((t) => t.name);
    expect([...names].sort()).toEqual([...CHIEF_TOOLS].sort());
    expect([...names].sort()).toEqual(Object.keys(ChiefDotTools).sort());
    for (const t of SPECIALIST_ONLY) expect(names).not.toContain(t);
    // 专业 Dot 的会话里有这些工具（对照），没有总 Dot 的下单、取消和建议工具。
    const beNames = currentSession(sc, be).tools.map((t) => t.name);
    expect([...beNames].sort()).toEqual(Object.keys(SpecialistDotTools).sort());
    for (const t of SPECIALIST_ONLY) expect(beNames).toContain(t);
    for (const t of ["work_order_create", "work_order_cancel", "dot_propose", "dot_list", "dot_status", "work_order_list"]) expect(beNames).not.toContain(t);

    // 总 Dot 发出的模型请求里声明的工具也是这一份。
    const chiefReq = sc.model.for(chief).requests.at(-1)!;
    expect(declaredTools(chiefReq).map((t) => t.name).sort()).toEqual([...CHIEF_TOOLS].sort());

    // 模型硬要调 agent_spawn、workspace_request：pi 报工具不存在，进不到平台，什么都没发生。
    const spawn = await sc.dotTool<{ text: string }>(
      "agent_spawn",
      { title: "我自己来", brief: "直接改代码", workspaceId, preset: "full_access" },
      { dotId: chief },
    );
    expect(spawn.text).toBe("Tool agent_spawn not found");
    const wsReq = await sc.dotTool<{ text: string }>("workspace_request", { projectId: sc.projectId, kind: "worktree", shortName: "chief" }, { dotId: chief });
    expect(wsReq.text).toBe("Tool workspace_request not found");
    const send = await sc.dotTool<{ text: string }>("agent_send", { agentId, text: "用 PostgreSQL" }, { dotId: chief });
    expect(send.text).toBe("Tool agent_send not found");
    // 三次调用都没有进到平台：Agent、工作区一个没多，后端的 Agent 没收到消息（expectUntouched）。
    expectUntouched();
  });

  it("场景 45：总 Dot 直接以 actor=dot 提交 agent.spawn、agent.message.send、request.respond、workspace.request，被决策函数拒绝", async () => {
    const msg = /总 Dot 不能这样做/;
    expectRejected(
      await asDot(sc, chief, {
        type: "agent.spawn",
        payload: { dotId: chief, workspaceId, title: "我自己来", brief: "直接改代码", preset: "full_access" },
      }),
      "forbidden",
      msg,
    );
    expectRejected(await asDot(sc, chief, { type: "agent.message.send", payload: { agentId, text: "用 PostgreSQL", from: "dot" } }), "forbidden", msg);
    expectRejected(await asDot(sc, chief, { type: "request.respond", payload: { requestId: questionId, by: "dot", text: "用 PostgreSQL" } }), "forbidden", msg);
    expectRejected(
      await asDot(sc, chief, { type: "workspace.request", payload: { dotId: chief, projectId: sc.projectId, kind: "worktree", shortName: "chief" } }),
      "forbidden",
      msg,
    );
    // 停止别人的 Agent、撤销提问、开任务单、改计划、合并也一样（3.2 那张表"专业 Dot"一行）。
    expectRejected(await asDot(sc, chief, { type: "agent.stop", payload: { agentId, by: "dot" } }), "forbidden", msg);
    expectRejected(await asDot(sc, chief, { type: "request.cancel", payload: { requestId: questionId, dotId: chief } }), "forbidden", msg);
    expectRejected(await asDot(sc, chief, { type: "work_order.open", payload: { dotId: chief, title: "自己办", description: "" } }), "forbidden", msg);
    expectRejected(
      await asDot(sc, chief, { type: "branch.merge", payload: { dotId: chief, projectId: sc.projectId, sourceBranch: "opendots/s45" } }),
      "forbidden",
      msg,
    );
    await sc.settle();
    expectUntouched();
  });

  it("场景 45：命令编号不带会话、载荷里的 dotId 冒充别的 Dot，都返回 forbidden", async () => {
    // 命令编号不是 cmd:dot:<会话>:…：认不出调用方。
    const noSession = await sc.try("dot", { type: "work_order.open", payload: { dotId: be, title: "冒名的单", description: "" } }, "web:no-session-1");
    expectRejected(noSession, "forbidden", "Dot 的命令必须来自它的会话");
    expectRejected(
      await sc.try("dot", { type: "agent.message.send", payload: { agentId, text: "停下", from: "dot" } }, "agent-msg-without-session"),
      "forbidden",
      "Dot 的命令必须来自它的会话",
    );
    // 编号格式对、但会话不存在：同样认不出调用方（m2-impl-notes 第 0 步第 1 节）。
    expectRejected(
      await sc.try("dot", { type: "work_order.open", payload: { dotId: be, title: "冒名的单", description: "" } }, "cmd:dot:dss_nonexistent:1:0"),
      "forbidden",
    );

    // 前端的会话，载荷里写后端的 dotId：冒充别的 Dot。
    const forged = /命令里的 dotId 不是调用方自己/;
    expectRejected(await asDot(sc, fe, { type: "work_order.open", payload: { dotId: be, title: "冒名的单", description: "" } }), "forbidden", forged);
    expectRejected(
      await asDot(sc, fe, { type: "agent.spawn", payload: { dotId: be, workspaceId, title: "冒名的 Agent", brief: "改代码", preset: "workspace_write" } }),
      "forbidden",
      forged,
    );
    expectRejected(
      await asDot(sc, fe, { type: "work_order.update", payload: { dotId: be, workOrderId: chiefOrder, status: "working" } }),
      "forbidden",
      forged,
    );
    // 总 Dot 的会话写专业 Dot 的 dotId，也冒充不了专业 Dot 去派活。
    expectRejected(
      await asDot(sc, chief, { type: "agent.spawn", payload: { dotId: be, workspaceId, title: "冒名的 Agent", brief: "改代码", preset: "workspace_write" } }),
      "forbidden",
      forged,
    );
    await sc.settle();
    expect(sc.find("workOrders", { title: "冒名的单" })).toEqual([]);
    expectUntouched();
  });

  it("场景 45：专业 Dot 操作别的 Dot 的 Agent，返回 forbidden（直接提交和经工具调用都一样）", async () => {
    const notMine = "这个 Agent 不归你管";
    expectRejected(await asDot(sc, fe, { type: "agent.message.send", payload: { agentId, text: "换成 MySQL", from: "dot" } }), "forbidden", notMine);
    expectRejected(await asDot(sc, fe, { type: "agent.stop", payload: { agentId, by: "dot", reason: "不用查了" } }), "forbidden", notMine);
    expectRejected(await asDot(sc, fe, { type: "request.respond", payload: { requestId: questionId, by: "dot", text: "MySQL" } }), "forbidden", "这个请求不归你管");
    expectRejected(await asDot(sc, fe, { type: "request.cancel", payload: { requestId: questionId, dotId: fe } }), "forbidden");

    // 经工具调用：前端的模型调 agent_stop、agent_answer，工具结果是拒绝的说明。
    const stop = await sc.dotTool<{ text: string }>("agent_stop", { agentId, reason: "不用查了" }, { dotId: fe });
    expect(stop.text).toContain(notMine);
    const answer = await sc.dotTool<{ text: string }>("agent_answer", { requestId: questionId, answer: "MySQL" }, { dotId: fe });
    expect(answer.text).toContain("这个请求不归你管");
    // 查询工具也只看自己的：前端的 agent_read 读不到后端的 Agent。
    const read = await sc.dotTool<{ text: string }>("agent_read", { agentId, what: "timeline" }, { dotId: fe });
    expect(read.text).toContain("只能看自己派出的 Agent");
    expect(read.text).not.toContain("查数据库");
    expectUntouched();
  });

  it("场景 45：以 actor=dot 提交 agent.create、work_order.cancel(by=user) 被拒；专业 Dot 提交 work_order.create 被拒", async () => {
    // agent.create 只许你发（USER_ONLY_COMMANDS）：总 Dot 借它绕过 D-104，专业 Dot 借它绕过派活审批，都不行。
    for (const dotId of [chief, be]) {
      expectRejected(
        await asDot(sc, dotId, { type: "agent.create", payload: { workspaceId, title: "绕过审批", brief: "改代码", preset: "full_access" } }),
        "forbidden",
        "这条命令只能由用户发",
      );
    }
    // 别的只许你发的命令也一样：交接、归档 Agent，改自己的设置（总 Dot 想借 dot.update 给自己换身份）。
    expectRejected(await asDot(sc, be, { type: "agent.handover", payload: { agentId, dotId: be } }), "forbidden", "这条命令只能由用户发");
    expectRejected(await asDot(sc, be, { type: "agent.archive", payload: { agentId } }), "forbidden", "这条命令只能由用户发");
    expectRejected(await asDot(sc, chief, { type: "dot.update", payload: { dotId: chief, role: "specialist" } }), "forbidden", "这条命令只能由用户发");
    // Dot 冒用你的身份回复提问：同样不行。
    expectRejected(await asDot(sc, be, { type: "request.respond", payload: { requestId: questionId, by: "user", text: "用 PostgreSQL" } }), "forbidden", "Dot 只能以自己的身份回复");
    // 总 Dot 冒用你的身份取消它下发的单：Dot 只能以自己的身份取消。
    expectRejected(
      await asDot(sc, chief, { type: "work_order.cancel", payload: { workOrderId: chiefOrder, reason: "不做了", by: "user" } }),
      "forbidden",
      "Dot 只能以自己的身份取消任务单",
    );
    // 办理的专业 Dot 也不能以你的身份取消。
    expectRejected(
      await asDot(sc, be, { type: "work_order.cancel", payload: { workOrderId: chiefOrder, reason: "不想做", by: "user" } }),
      "forbidden",
      "Dot 只能以自己的身份取消任务单",
    );
    // 专业 Dot 不能下任务单（专业 Dot 之间不互派，1.2）；它的工具集里也没有 work_order_create。
    expectRejected(
      await asDot(sc, be, {
        type: "work_order.create",
        payload: { dotId: be, toDotId: fe, title: "帮我写页面", description: "写登录页", acceptanceCriteria: "能登录" },
      }),
      "forbidden",
      "只有总 Dot 能这样做",
    );
    const viaTool = await sc.dotTool<{ text: string }>("work_order_create", { toDotId: fe, title: "帮我写页面", description: "", acceptanceCriteria: "能登录" }, { dotId: be });
    expect(viaTool.text).toBe("Tool work_order_create not found");
    await sc.settle();
    expect(sc.find("workOrders")).toHaveLength(1);
    expect(sc.find("workOrders", { dotId: fe })).toEqual([]);
    expect(sc.get("workOrders", chiefOrder)).toMatchObject({ status: "submitted", canceledBy: null });
    expectUntouched();
  });

  it("场景 45：第二个总 Dot 建不了", async () => {
    const out = await sc.try("user", {
      type: "dot.create",
      payload: { name: "总管二号", charter: "也想统筹", model: FAUX_MODEL, projectIds: [], role: "chief" },
    });
    expectRejected(out, "conflict", "已经有总 Dot 了");
    await sc.settle();
    expect(sc.find("dots").filter((d) => d.role === "chief").map((d) => d.id)).toEqual([chief]);
    expect(sc.find("dots", { name: "总管二号" })).toEqual([]);
  });

  it("场景 45：总 Dot 改不了身份、项目和权限上限；专业 Dot 也改不了身份", async () => {
    const before = sc.get("dots", chief);
    expectRejected(await sc.try("user", { type: "dot.update", payload: { dotId: chief, role: "specialist" } }), "bad_request", "身份建好后不能改");
    expectRejected(await sc.try("user", { type: "dot.update", payload: { dotId: chief, projectIds: [sc.projectId] } }), "bad_request", "总 Dot 不绑项目");
    expectRejected(
      await sc.try("user", { type: "dot.update", payload: { dotId: chief, permissionCeiling: "workspace_write" } }),
      "bad_request",
      "权限上限固定是只读",
    );
    expectRejected(await sc.try("user", { type: "dot.update", payload: { dotId: chief, permissionCeiling: "full_access" } }), "bad_request");
    expectRejected(await sc.try("user", { type: "dot.update", payload: { dotId: be, role: "chief" } }), "bad_request", "身份建好后不能改");
    await sc.settle();
    expect(sc.get("dots", chief)).toMatchObject({ role: "chief", projectIds: [], permissionCeiling: "read_only", updatedAt: before.updatedAt });
    expect(sc.get("dots", be).role).toBe("specialist");

    // 网页整份提交时原样写回（空项目、只读）照样放行，别的设置能改（m2-impl-notes A 块）。
    await sc.run("user", { type: "dot.update", payload: { dotId: chief, projectIds: [], permissionCeiling: "read_only", charter: "统筹各个专业 Dot，按周汇报" } });
    expect(sc.get("dots", chief)).toMatchObject({ role: "chief", projectIds: [], permissionCeiling: "read_only", charter: "统筹各个专业 Dot，按周汇报" });
  });
});
