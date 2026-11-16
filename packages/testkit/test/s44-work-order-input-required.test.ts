// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 44（m2-spec 9.2；2.4、3.5，D-102）：需要补充信息。专业 Dot 转 input_required 并写待决策问题、附一份原始报告
// → 总 Dot 收到更新和转交的报告 → 用 dot_send 回复 → 专业 Dot 转回 working；
// 受阻但不需要拍板时状态保持 working，总 Dot 收到受阻原因；working 同时带受阻原因和待决策问题被拒。
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Scenario, allText, fauxAssistantMessage, fauxToolCall, lastToolResult, type TurnScript } from "../src/index.ts";
import { batchesWith, itemOf, lastRejection } from "./helpers/g1-workorders.ts";

vi.setConfig({ testTimeout: 120_000 });

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

const REPORT = {
  status: "blocked" as const,
  summary: "登录页的骨架写好了，认证方式没定，先停在这里",
  changes: "src/login.ts",
  decisionsNeeded: "用公司 SSO 还是用户名密码？",
};

/** Agent 的一轮：交一份受阻的汇报、结束。 */
const script: TurnScript = async (sess) => {
  sess.message("先写骨架");
  await sess.submitReport(REPORT);
  sess.endTurn("completed");
};

const QUESTION = "用公司 SSO 还是用户名密码？";
const ANSWER = "用公司 SSO，接 sso.example.test，不要做用户名密码";

/** 建场景，总 Dot 下单、专业 Dot 接受、派 Agent，等 Agent 交回那份受阻的汇报。 */
async function setup(): Promise<{ sc: Scenario; chief: string; be: string; woId: string; agentId: string; turnId: string }> {
  s = await Scenario.create({ chief: true, dots: [{ name: "后端", charter: "管后端" }], script });
  const sc = s;
  const be = sc.dotId;
  const wo = await sc.issueWorkOrder({ title: "加登录", description: "给网站加登录页", acceptanceCriteria: "能登录" });
  await sc.dotTool("work_order_update", { workOrderId: wo.workOrderId, status: "working" });
  const ws = await sc.dotTool<{ workspaceId: string }>("workspace_request", { projectId: sc.projectId, kind: "worktree", shortName: "login", workOrderId: wo.workOrderId });
  await sc.until("worktree 建好", () => sc.get("workspaces", ws.workspaceId).status === "ready");
  const { agentId } = await sc.dotTool<{ agentId: string }>("agent_spawn", {
    title: "写登录页",
    brief: "写登录页。完成后用 submit_report 汇报。",
    workspaceId: ws.workspaceId,
    preset: "workspace_write",
    workOrderId: wo.workOrderId,
  });
  await sc.until("Agent 交回汇报", () => sc.find("deliveries", { dotId: be, kind: "agent_report", agentId }).length === 1);
  return { sc, chief: sc.chiefDotId, be, woId: wo.workOrderId, agentId, turnId: sc.one("agentTurns", { agentId }).id };
}

describe("场景 44：需要补充信息、受阻", () => {
  it("场景 44：转 input_required 写待决策问题并附原始报告 → 总 Dot 收到更新和报告 → dot_send 回复 → 专业 Dot 转回 working", async () => {
    const { sc, chief, be, woId, agentId, turnId } = await setup();

    // 总 Dot：收到"需要补充信息"那一批时，用 dot_send 回一条通知（带任务单编号）。
    let replied: { mailId: string } | null = null;
    let chiefSaw: TranscriptContext | null = null;
    sc.model.for(chief).fallback = (ctx) => {
      if (replied === null && chiefSaw === null && allText(ctx).includes("status=input_required")) {
        chiefSaw = structuredClone(ctx);
        return fauxAssistantMessage(fauxToolCall("dot_send", { toDotId: be, kind: "notice", title: "认证方式", body: ANSWER, workOrderId: woId }));
      }
      if (replied === null && chiefSaw !== null) replied = lastToolResult<{ mailId: string }>(ctx, "dot_send");
      return fauxAssistantMessage("好的。");
    };
    // 专业 Dot：看到总 Dot 的回复后把单转回 working。只看上下文里有没有这条消息：它可能是新的一批，也可能是插话。
    let back: Record<string, unknown> | null = null;
    let sentBack = false;
    const react = (ctx: TranscriptContext) => {
      if (!sentBack && allText(ctx).includes("kind=dot_mail")) {
        sentBack = true;
        return fauxAssistantMessage(fauxToolCall("work_order_update", { workOrderId: woId, status: "working", progress: "按 SSO 做" }));
      }
      if (sentBack && back === null) back = lastToolResult(ctx, "work_order_update");
      return fauxAssistantMessage("好的。");
    };
    sc.model.for(be).fallback = react;

    // ---- 专业 Dot 转 input_required：写需要什么、待决策问题，附 Agent 的原始报告 ----
    let asked: Record<string, unknown> | null = null;
    sc.model.for(be).script(
      fauxAssistantMessage(
        fauxToolCall("work_order_update", {
          workOrderId: woId,
          status: "input_required",
          inputRequired: "需要先定认证方式",
          decisionsNeeded: [QUESTION],
          forwardReports: [{ agentId }],
        }),
      ),
      (ctx) => {
        asked = lastToolResult(ctx, "work_order_update");
        return react(ctx);
      },
    );
    // 快照事件的载荷就是整张任务单。
    const inputRequiredEvent = () =>
      sc.events("work_order.updated").find((e) => {
        const w = e.payload as { id: string; status: string };
        return w.id === woId && w.status === "input_required";
      });
    await sc.tell("认证方式定不下来，问总 Dot", { dotId: be });
    await sc.settle();
    expect(asked).toEqual({ workOrderId: woId, status: "input_required" });
    // 那一刻的单：input_required，记下了问题和转交的报告。
    const ev = inputRequiredEvent();
    expect(ev).toBeDefined();
    expect(ev!.payload).toMatchObject({
      status: "input_required",
      inputRequired: "需要先定认证方式",
      decisionsNeeded: [QUESTION],
      forwardedReports: [{ agentId, turnId }],
    });

    // ---- 总 Dot 收到更新（source=dot）和转交的报告（source=agent），在同一批 ----
    const update = sc.one("deliveries", { dotId: chief, kind: "work_order_update" });
    expect(update).toMatchObject({ source: "dot", status: "delivered", attrs: { work_order: woId, from_dot: be, status: "input_required" } });
    expect(update.text).toContain("需要什么：\n需要先定认证方式");
    expect(update.text).toContain(`待你拍板的问题：\n1. ${QUESTION}`);
    const forwarded = sc.one("deliveries", { dotId: chief, kind: "forwarded_report" });
    expect(forwarded).toMatchObject({ source: "agent", status: "delivered", agentId, attrs: { agent: agentId, turn: turnId, work_order: woId, from_dot: be } });
    for (const part of [REPORT.summary, REPORT.changes, REPORT.decisionsNeeded]) expect(forwarded.text).toContain(part);
    const batch = batchesWith(sc, chief, "work_order_update", { work_order: woId, status: "input_required" });
    expect(batch).toHaveLength(1);
    expect(itemOf(batch[0]!, "work_order_update")).toMatchObject({ source: "dot", attrs: { from_dot: be, status: "input_required" } });
    expect(itemOf(batch[0]!, "forwarded_report")).toMatchObject({ source: "agent", attrs: { agent: agentId, turn: turnId } });
    expect(chiefSaw).not.toBeNull();

    // ---- 总 Dot 用 dot_send 回复：专业 Dot 收到 source=dot 的 dot_mail ----
    expect(replied).not.toBeNull();
    const mailId = replied!.mailId;
    expect(mailId).toMatch(/^dml_/);
    expect(sc.get("dotMails", mailId)).toMatchObject({ fromDotId: chief, toDotId: be, kind: "notice", workOrderId: woId, body: ANSWER, depth: 0 });
    const mail = sc.one("deliveries", { dotId: be, kind: "dot_mail" });
    expect(mail).toMatchObject({ source: "dot", status: "delivered", attrs: { from_dot: chief, mail: mailId, mail_kind: "notice", work_order: woId } });
    // 正文由平台拼：种类和标题，然后是正文（3.5、A 块 mailBody）。
    expect(mail.text).toContain(`【通知】认证方式\n\n${ANSWER}`);
    // 消息可能作为新的一批送进去，也可能作为插话；不管哪种，送进模型的都是信封里 source=dot 的一项。
    const seenByBe = sc.model.for(be).requests.map(allText).join("\n");
    expect(seenByBe).toContain(`source=dot kind=dot_mail from_dot=${chief} mail=${mailId}`);
    const mailBatches = batchesWith(sc, be, "dot_mail", { mail: mailId });
    expect(mailBatches.length).toBeGreaterThanOrEqual(1);
    expect(itemOf(mailBatches[0]!, "dot_mail")).toMatchObject({ source: "dot", attrs: { from_dot: chief, mail_kind: "notice", work_order: woId } });
    expect(itemOf(mailBatches[0]!, "dot_mail")!.text).toContain(ANSWER);

    // ---- 专业 Dot 转回 working：上一轮待拍板的问题清掉，需要补充的清掉 ----
    expect(back).toEqual({ workOrderId: woId, status: "working" });
    expect(sc.get("workOrders", woId)).toMatchObject({ status: "working", inputRequired: null, decisionsNeeded: [], progress: "按 SSO 做", blockedReason: null });
    // 转回 working 不再投给总 Dot（3.5：接受、进度、转回 working 都不投）。
    expect(sc.find("deliveries", { dotId: chief, kind: "work_order_update" })).toHaveLength(1);
  });

  it("场景 44：受阻但不需要拍板时状态保持 working，总 Dot 收到受阻原因；working 同时带受阻原因和待决策问题被拒", async () => {
    const { sc, chief, be, woId } = await setup();
    // 先让总 Dot 过一批（你问它进展），状态板的基线里就有这张 working 的单；下面的状态更新只写之后的变化。
    await sc.tell("登录那张单怎么样了", { dotId: chief });
    await sc.settle();
    const chiefRequests = sc.model.for(chief).requests.length;

    // 受阻、不需要拍板：写 blockedReason，状态保持 working。
    const blocked = await sc.dotTool("work_order_update", { workOrderId: woId, blockedReason: "等运维开通 SSO 的测试账号" });
    expect(blocked).toEqual({ workOrderId: woId, status: "working" });
    await sc.settle();
    expect(sc.get("workOrders", woId)).toMatchObject({ status: "working", blockedReason: "等运维开通 SSO 的测试账号", inputRequired: null });
    // 总 Dot 收到 work_order_update（status=working），正文是受阻原因，被唤醒、看到了。
    const update = sc.one("deliveries", { dotId: chief, kind: "work_order_update" });
    expect(update).toMatchObject({ source: "dot", status: "delivered", attrs: { work_order: woId, from_dot: be, status: "working" } });
    expect(update.text).toContain("受阻（不需要拍板）");
    expect(update.text).toContain("受阻原因：\n等运维开通 SSO 的测试账号");
    expect(sc.model.for(chief).requests.length).toBeGreaterThan(chiefRequests);
    const item = itemOf(batchesWith(sc, chief, "work_order_update", { work_order: woId }).at(-1)!, "work_order_update")!;
    expect(item).toMatchObject({ source: "dot", attrs: { work_order: woId, from_dot: be, status: "working" } });
    expect(item.text).toContain("等运维开通 SSO 的测试账号");
    // 状态板（总 Dot 的状态更新）只写"受阻"，不写专业 Dot 的原话（3.3）：原话在上面那条 source=dot 的投递里。
    const statusUpdate = itemOf(batchesWith(sc, chief, "work_order_update", { work_order: woId }).at(-1)!, "status_update");
    expect(statusUpdate).toMatchObject({ source: "platform" });
    expect(statusUpdate!.text).toContain(`任务单 ${woId} 受阻`);
    expect(statusUpdate!.text).not.toContain("等运维开通 SSO 的测试账号");

    // working 同时带受阻原因和非空的待决策问题：被拒，提示转 input_required（D-102）。单不变，总 Dot 不再收到。
    const both = await sc.dotTool<{ text?: string }>("work_order_update", {
      workOrderId: woId,
      status: "working",
      blockedReason: "等测试环境",
      decisionsNeeded: ["要不要先用假的 SSO？"],
    });
    expect(both.text).toContain("需要对方拍板的，请转 input_required");
    expect(lastRejection(sc, "work_order.update")?.code).toBe("bad_request");
    // 不写 status（保持 working）、单上已经受阻，再写待决策问题：一样被拒。
    const noStatus = await sc.dotTool<{ text?: string }>("work_order_update", { workOrderId: woId, decisionsNeeded: ["要不要先用假的 SSO？"] });
    expect(noStatus.text).toContain("需要对方拍板的，请转 input_required");
    expect(sc.get("workOrders", woId)).toMatchObject({ status: "working", blockedReason: "等运维开通 SSO 的测试账号", decisionsNeeded: [] });
    expect(sc.find("deliveries", { dotId: chief, kind: "work_order_update" })).toHaveLength(1);

    // 要对方拍板的，照提示转 input_required 就行；受阻原因随之清掉。
    const asked = await sc.dotTool("work_order_update", {
      workOrderId: woId,
      status: "input_required",
      inputRequired: "要不要先用假的 SSO",
      decisionsNeeded: ["要不要先用假的 SSO？"],
    });
    expect(asked).toEqual({ workOrderId: woId, status: "input_required" });
    expect(sc.get("workOrders", woId)).toMatchObject({ status: "input_required", blockedReason: null, decisionsNeeded: ["要不要先用假的 SSO？"] });
  });
});
