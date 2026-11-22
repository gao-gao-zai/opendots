// SPDX-License-Identifier: GPL-3.0-or-later
// A 块单元测试共用的布置：一个项目、两个专业 Dot、一个总 Dot，会话都是新版工具集（m2-spec 3.6）。
import { TOOLSET_VERSION, type CommandBodyInput, type Delivery, type WorkOrder } from "@opendots/contracts";
import { renderBatch } from "../src/envelope.ts";
import { CoreSim, MODEL, boot, endTurn, report } from "./regress/helpers.ts";

export { CoreSim, MODEL };

let nonces = 0;

/** 建一个 Dot 并给它开好第一个会话。toolsetVersion 小于 TOOLSET_VERSION 时是 M1 留下的旧会话。 */
export function createDot(s: CoreSim, payload: Record<string, unknown>, toolsetVersion = TOOLSET_VERSION): string {
  const dotId = (s.run("user", { type: "dot.create", payload: { workflowPolicy: "off", model: MODEL, ...payload } as never }).result as { dotId: string }).dotId;
  const rot = s.one("dot.session.rotate", (e) => (e.body.payload as { dotId: string }).dotId === dotId);
  s.run("runtime", {
    type: "dot.session.rotated",
    payload: { dotId, oldSessionId: null, newSession: { nonce: `nonce${String(++nonces).padStart(4, "0")}`, systemPrompt: "sys", tools: [], toolsetVersion } },
  });
  s.succeed(rot);
  return dotId;
}

export function setupA(opts: { oldSpec2?: boolean } = {}) {
  const s = new CoreSim();
  const prj = s.run("user", {
    type: "project.create",
    payload: { name: "demo", rootPath: "/tmp/demo", isGitRepo: true, defaultBranch: "main" },
  }).result as { projectId: string; workspaceId: string };
  const spec = createDot(s, { name: "前端", charter: "做前端", projectIds: [prj.projectId] });
  const spec2 = createDot(s, { name: "后端", charter: "做后端", projectIds: [prj.projectId] }, opts.oldSpec2 ? 1 : TOOLSET_VERSION);
  const chief = createDot(s, { name: "总管", charter: "统筹", role: "chief", permissionCeiling: "read_only" });
  return { s, projectId: prj.projectId, rootWs: prj.workspaceId, spec, spec2, chief };
}

export type A = ReturnType<typeof setupA>;

export function deliveriesOf(s: CoreSim, dotId: string, kind?: string): Delivery[] {
  return s.state.find("deliveries", { dotId }, { orderBy: "createdAt" }).filter((x) => !kind || x.kind === kind);
}

export function notificationsOf(s: CoreSim, kind: string) {
  return s.state.find("notifications", { kind: kind as never }, { orderBy: "createdAt" });
}

/** 总 Dot 下单，返回单号。 */
export function createOrder(s: CoreSim, chief: string, to: string, extra: Record<string, unknown> = {}): string {
  const r = s.run("dot", {
    type: "work_order.create",
    payload: { dotId: chief, toDotId: to, title: "加登录页", description: "照设计稿做", acceptanceCriteria: "能登录", ...extra } as never,
  });
  return (r.result as { workOrderId: string }).workOrderId;
}

export function tryCreate(s: CoreSim, chief: string, to: string, extra: Record<string, unknown> = {}, commandId?: string) {
  return s.try(
    "dot",
    { type: "work_order.create", payload: { dotId: chief, toDotId: to, title: "加登录页", description: "照设计稿做", acceptanceCriteria: "能登录", ...extra } as never },
    commandId,
  );
}

export function update(s: CoreSim, dotId: string, workOrderId: string, patch: Record<string, unknown>) {
  return s.try("dot", { type: "work_order.update", payload: { dotId, workOrderId, ...patch } as never });
}

export function accept(s: CoreSim, dotId: string, workOrderId: string): void {
  const r = update(s, dotId, workOrderId, { status: "working" });
  if (!r.ok) throw new Error(`接受失败：${r.code} ${r.message}`);
}

/** 你交代的单（origin=user）。 */
export function openOrder(s: CoreSim, dotId: string, extra: Record<string, unknown> = {}): string {
  return (s.run("dot", { type: "work_order.open", payload: { dotId, title: "你交代的事", ...extra } as never }).result as { workOrderId: string }).workOrderId;
}

export function wo(s: CoreSim, id: string): WorkOrder {
  return s.get("workOrders", id);
}

/** 在这张单上派一个 Agent，跑完一轮、交过汇报，返回 Agent 编号和这一轮的编号。 */
export function agentWithReport(s: CoreSim, dotId: string, workspaceId: string, workOrderId: string | null): { agentId: string; turnId: string } {
  const r = s.run("dot", {
    type: "agent.spawn",
    payload: { dotId, workOrderId, workspaceId, title: "看代码", brief: "读一遍", preset: "read_only" },
  });
  const agentId = (r.result as { agentId: string }).agentId;
  boot(s, agentId);
  const turnId = s.get("agents", agentId).currentTurnId!;
  report(s, agentId);
  endTurn(s, agentId);
  return { agentId, turnId };
}

/** 让 Dot 的会话里多一条批次消息（模拟 DotRuntime 送进去的一批），返回它的序号。 */
export function appendBatch(s: CoreSim, dotId: string, deliveries: Delivery[], role = "user"): number {
  const dot = s.get("dots", dotId);
  const sid = dot.currentSessionId!;
  const sess = s.get("dotSessions", sid);
  const last = s.state.find("dotMessages", { sessionId: sid }, { orderBy: "ordinal", desc: true, limit: 1 })[0];
  const ordinal = last ? last.ordinal + 1 : 0;
  const content = renderBatch(sess.nonce, "2026-01-01 08:00 +08:00", deliveries);
  s.run("runtime", {
    type: "dot.message.append",
    payload: { dotId, sessionId: sid, ordinal, role, message: { role, content }, deliveryIds: deliveries.map((x) => x.id) },
  });
  return ordinal;
}

/** 一条模拟的助手消息（工具调用所在的那条），返回它的序号。 */
export function appendAssistant(s: CoreSim, dotId: string): number {
  const sid = s.get("dots", dotId).currentSessionId!;
  const last = s.state.find("dotMessages", { sessionId: sid }, { orderBy: "ordinal", desc: true, limit: 1 })[0];
  const ordinal = last ? last.ordinal + 1 : 0;
  s.run("runtime", { type: "dot.message.append", payload: { dotId, sessionId: sid, ordinal, role: "assistant", message: { role: "assistant", content: "好" } } });
  return ordinal;
}

export function dotCmdId(s: CoreSim, dotId: string, ordinal: number, idx = 0): string {
  return `cmd:dot:${s.get("dots", dotId).currentSessionId!}:${ordinal}:${idx}`;
}

export function body(type: string, payload: Record<string, unknown>): CommandBodyInput {
  return { type, payload } as never;
}
