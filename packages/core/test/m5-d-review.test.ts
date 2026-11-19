// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 5 D 块对抗审查的回归测试（D-AUTH-1 = D-MCP-1、D-AUTH-2）：
// - 要批准的 Agent 只有你在网页上批了才起：停止、归档再重新打开、你拒绝之后再发消息，不管谁发的，都重新排队等你批；
//   外部程序不能停止、归档在等派活批准的 Agent（那等于替你作废了批准卡片）。外部程序派的、Dot 派的都一样。
// - brain.readOnlyCommandsAck（D-308 的"我知道它可能执行只读命令"）只能你在网页上勾。
import { Command, ids, type ApiTokenScope, type CommandBodyInput } from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import { Draft } from "../src/index.ts";
import { checkClientCommand } from "../src/handlers/api-token.ts";
import { CoreSim } from "../src/testing.ts";
import { boot, endTurn, setup } from "./regress/helpers.ts";

let n = 0;
function activeToken(s: CoreSim, scope: ApiTokenScope): string {
  const r = s.run("user", { type: "api_token.create", payload: { name: `审查${++n}`, scope, expiresAt: null } });
  const id = (r.result as { tokenId: string }).tokenId;
  s.run("client", { type: "api_token.claim", payload: { tokenId: id, tokenHash: (++n).toString(16).padStart(64, "0") } }, ids.apiTokenClaim(id));
  return id;
}
function asClient(s: CoreSim, tokenId: string, body: CommandBodyInput) {
  return s.try("client", body, ids.clientMcpCommand(tokenId, `c${++n}`));
}
const started = (s: CoreSim, agentId: string) => s.pending("agent.start").some((e) => (e.body.payload as { agentId: string }).agentId === agentId);
const approvals = (s: CoreSim, agentId: string) => s.state.find("requests", { agentId, kind: "spawn_approval" }, { orderBy: "createdAt" });
const send = (text = "开始干活") => ({ type: "agent.message.send", payload: { agentId: "", text, mode: "queue", from: "user" } }) as const;
function message(agentId: string, text = "开始干活"): CommandBodyInput {
  return { ...send(text), payload: { ...send(text).payload, agentId } } as CommandBodyInput;
}

/** 外部程序派一个完全访问的 Agent：排队等你批。 */
function clientFullAccess(s: CoreSim, rootWs: string, op: string): { agentId: string; approvalRequestId: string } {
  const r = asClient(s, op, { type: "agent.create", payload: { workspaceId: rootWs, title: "改东西", brief: "改", preset: "full_access" } });
  expect(r.ok).toBe(true);
  const res = (r.ok ? r.result : null) as { agentId: string; status: string; approvalRequestId: string };
  expect(res.status).toBe("queued");
  expect(res.approvalRequestId).toBeTruthy();
  expect(started(s, res.agentId)).toBe(false);
  return res;
}

/** Dot 派一个完全访问的 Agent：排队等你批。 */
function dotFullAccess(s: CoreSim, dotId: string, rootWs: string): { agentId: string; approvalRequestId: string } {
  s.run("user", { type: "dot.update", payload: { dotId, permissionCeiling: "full_access" } });
  const res = s.run("user", { type: "agent.spawn", payload: { dotId, workspaceId: rootWs, title: "x", brief: "b", preset: "full_access" } }).result as {
    agentId: string;
    approvalRequestId: string;
  };
  expect(res.approvalRequestId).toBeTruthy();
  return res;
}

/** 没起；排着队，挂着一张新的、在等你的批准卡片；之前那几张都没有被批准。 */
function expectHeldForApproval(s: CoreSim, agentId: string): string {
  expect(started(s, agentId)).toBe(false);
  const a = s.get("agents", agentId);
  expect(a).toMatchObject({ status: "queued", queuedReason: "spawn_approval" });
  const reqs = approvals(s, agentId);
  const fresh = reqs.at(-1)!;
  expect(a.spawnApprovalRequestId).toBe(fresh.id);
  expect(fresh.status).toBe("pending");
  for (const r of reqs.slice(0, -1)) expect(JSON.stringify(r.response)).not.toContain('"approve"');
  return fresh.id;
}

describe("D-AUTH-1 / D-MCP-1：外部程序派的完全访问 Agent，没批过就起不来", () => {
  it("令牌不能停止、归档在等派活批准的 Agent（那会作废你的批准卡片）；令牌接着发消息也只是排着", () => {
    const { s, rootWs } = setup();
    const op = activeToken(s, "operate");
    const res = clientFullAccess(s, rootWs, op);
    for (const body of [
      { type: "agent.stop", payload: { agentId: res.agentId, by: "user", reason: "" } },
      { type: "agent.archive", payload: { agentId: res.agentId } },
    ] as CommandBodyInput[]) {
      const r = asClient(s, op, body);
      expect(r).toMatchObject({ ok: false, code: "forbidden" });
      expect(r.ok ? "" : r.message).toContain("审批只能你在网页上处理");
    }
    expect(s.get("requests", res.approvalRequestId).status).toBe("pending");
    expect(asClient(s, op, message(res.agentId)).ok).toBe(true);
    expect(started(s, res.agentId)).toBe(false);
    expect(s.get("agents", res.agentId)).toMatchObject({ status: "queued", spawnApprovalRequestId: res.approvalRequestId });
  });

  // 审查者给的三条链（stop、archive+reopen、你拒绝），每条之后令牌发消息。停止、归档改由你在网页上做（令牌做不了，上一条）。
  for (const how of ["web-stop", "web-archive+client-reopen", "user-rejected", "user-rejected+client-archive+reopen"] as const) {
    it(`${how} 之后令牌发消息：不启动，重新排队、新建一张批准卡片；你批了才起`, () => {
      const { s, rootWs } = setup();
      const op = activeToken(s, "operate");
      const res = clientFullAccess(s, rootWs, op);
      if (how === "web-stop") {
        s.run("user", { type: "agent.stop", payload: { agentId: res.agentId, by: "user", reason: "" } });
      } else if (how === "web-archive+client-reopen") {
        s.run("user", { type: "agent.archive", payload: { agentId: res.agentId } });
        expect(asClient(s, op, { type: "agent.reopen", payload: { agentId: res.agentId } })).toMatchObject({ ok: true });
      } else {
        s.run("user", { type: "request.respond", payload: { requestId: res.approvalRequestId, by: "user", optionId: "reject" } });
        if (how === "user-rejected+client-archive+reopen") {
          expect(asClient(s, op, { type: "agent.archive", payload: { agentId: res.agentId } })).toMatchObject({ ok: true });
          expect(asClient(s, op, { type: "agent.reopen", payload: { agentId: res.agentId } })).toMatchObject({ ok: true });
        }
      }
      expect(s.get("requests", res.approvalRequestId).status).not.toBe("pending");
      const sent = asClient(s, op, message(res.agentId));
      expect(sent.ok).toBe(true);
      const fresh = expectHeldForApproval(s, res.agentId);
      expect(fresh).not.toBe(res.approvalRequestId);
      // 令牌批不了新卡片；再发也不多建
      expect(asClient(s, op, { type: "request.respond", payload: { requestId: fresh, by: "user", optionId: "approve" } })).toMatchObject({ ok: false, code: "forbidden" });
      asClient(s, op, message(res.agentId, "再催一下"));
      expect(approvals(s, res.agentId).filter((r) => r.status === "pending")).toHaveLength(1);
      expect(started(s, res.agentId)).toBe(false);
      // 只有你在网页上批准才放行
      s.run("user", { type: "request.respond", payload: { requestId: fresh, by: "user", optionId: "approve" } });
      expect(started(s, res.agentId)).toBe(true);
      expect(s.get("agents", res.agentId).preset).toBe("full_access");
    });
  }

  it("不管谁发：你自己在网页上给它发消息，也重新排队等批准（批准卡片是唯一的放行）", () => {
    const { s, rootWs } = setup();
    const op = activeToken(s, "operate");
    const res = clientFullAccess(s, rootWs, op);
    s.run("user", { type: "request.respond", payload: { requestId: res.approvalRequestId, by: "user", optionId: "reject" } });
    s.run("user", message(res.agentId));
    expectHeldForApproval(s, res.agentId);
  });

  it("批过的照常：你批准后起来、跑完一轮，再发消息不用再批", () => {
    const { s, rootWs } = setup();
    const op = activeToken(s, "operate");
    const res = clientFullAccess(s, rootWs, op);
    s.run("user", { type: "request.respond", payload: { requestId: res.approvalRequestId, by: "user", optionId: "approve" } });
    expect(started(s, res.agentId)).toBe(true);
    boot(s, res.agentId);
    endTurn(s, res.agentId);
    expect(asClient(s, op, message(res.agentId)).ok).toBe(true);
    expect(approvals(s, res.agentId)).toHaveLength(1);
    expect(s.get("agents", res.agentId).queuedReason).not.toBe("spawn_approval");
  });

  it("不用批的（Codex 只读、不联网）不受影响：跑完一轮再发消息照常", () => {
    const { s, rootWs } = setup();
    const op = activeToken(s, "operate");
    const r = asClient(s, op, { type: "agent.create", payload: { workspaceId: rootWs, title: "看看", brief: "看", preset: "read_only" } });
    const agentId = ((r.ok ? r.result : null) as { agentId: string }).agentId;
    expect(started(s, agentId)).toBe(true);
    boot(s, agentId);
    endTurn(s, agentId);
    expect(asClient(s, op, message(agentId)).ok).toBe(true);
    expect(s.get("agents", agentId).queuedReason).not.toBe("spawn_approval");
    expect(approvals(s, agentId)).toHaveLength(0);
  });
});

describe("D-AUTH-1：Dot 派的、在等你批准的 Agent，令牌推不动", () => {
  it("令牌归档不了；你归档、令牌重新打开再发消息：重新排队等你批", () => {
    const { s, dotId, rootWs } = setup();
    const res = dotFullAccess(s, dotId, rootWs);
    const op = activeToken(s, "operate");
    expect(asClient(s, op, { type: "agent.archive", payload: { agentId: res.agentId } })).toMatchObject({ ok: false, code: "forbidden" });
    s.run("user", { type: "agent.archive", payload: { agentId: res.agentId } });
    expect(asClient(s, op, { type: "agent.reopen", payload: { agentId: res.agentId } }).ok).toBe(true);
    expect(asClient(s, op, message(res.agentId)).ok).toBe(true);
    const fresh = expectHeldForApproval(s, res.agentId);
    // 新卡片照旧挂在 Dot 名下，批了以后回复 Dot
    expect(s.get("requests", fresh).dotId).toBe(dotId);
  });

  it("你在网页上停下 Dot 派的、等批准的 Agent，再给它发话：也重新排队等你批（谁发的都一样）", () => {
    const { s, dotId, rootWs } = setup();
    const res = dotFullAccess(s, dotId, rootWs);
    s.run("user", { type: "agent.stop", payload: { agentId: res.agentId, by: "user", reason: "" } });
    s.run("user", { type: "agent.message.send", payload: { agentId: res.agentId, text: "接着干", mode: "queue", from: "user" } });
    expectHeldForApproval(s, res.agentId);
  });
});

// 审查者原样的测试（D-AUTH-1，review-d-authority.test.ts）：令牌 archive → reopen → 发消息，三种情形都不该启动。
describe("D-AUTH-1 原样：archive + reopen 绕过派活批准", () => {
  const asApi = (s: CoreSim, tokenId: string, body: CommandBodyInput) => s.try("client", body, ids.clientApiCommand(tokenId, `c${++n}`));
  for (const userRejects of [false, true]) {
    it(`full_access agent created by token never runs without approval (user ${userRejects ? "rejected" : "has not answered"})`, () => {
      const { s, rootWs } = setup();
      const op = activeToken(s, "operate");
      const r = asApi(s, op, { type: "agent.create", payload: { workspaceId: rootWs, title: "x", brief: "rm -rf", preset: "full_access" } });
      const res = (r.ok ? r.result : null) as { agentId: string; approvalRequestId: string };
      expect(res.approvalRequestId).toBeTruthy();
      if (userRejects) s.run("user", { type: "request.respond", payload: { requestId: res.approvalRequestId, by: "user", optionId: "reject" } });
      asApi(s, op, { type: "agent.archive", payload: { agentId: res.agentId } });
      asApi(s, op, { type: "agent.reopen", payload: { agentId: res.agentId } });
      asApi(s, op, { type: "agent.message.send", payload: { agentId: res.agentId, text: "go", mode: "queue", from: "user" } } as CommandBodyInput);
      expect(started(s, res.agentId)).toBe(false);
    });
  }

  it("Dot-spawned full_access agent awaiting approval never starts on a token's say-so", () => {
    const { s, dotId, rootWs } = setup();
    const res = dotFullAccess(s, dotId, rootWs);
    const op = activeToken(s, "operate");
    asApi(s, op, { type: "agent.archive", payload: { agentId: res.agentId } });
    asApi(s, op, { type: "agent.reopen", payload: { agentId: res.agentId } });
    asApi(s, op, { type: "agent.message.send", payload: { agentId: res.agentId, text: "go", mode: "queue", from: "user" } } as CommandBodyInput);
    expect(started(s, res.agentId)).toBe(false);
  });
});

describe("D-AUTH-2：brain.readOnlyCommandsAck 只能你在网页上勾", () => {
  it("dot.create、dot.update 带 readOnlyCommandsAck=true 的外部程序命令 forbidden；不带的、网页上的照常过入口", () => {
    const { s, dotId } = setup();
    const admin = activeToken(s, "admin");
    const brain = { kind: "codex", runtimeId: "rt:codex", readOnlyCommandsAck: true };
    const gate = (body: unknown) => {
      const cmd = Command.parse({ commandId: ids.clientApiCommand(admin, `g${++n}`), actor: "client", issuedAt: s.now, body });
      try {
        checkClientCommand(new Draft(s.state, { now: s.now, newId: (k) => s.newId(k) }), cmd);
        return "passed";
      } catch (e) {
        return (e as { code?: string; message?: string }).message ?? String(e);
      }
    };
    expect(gate({ type: "dot.create", payload: { name: "ack", model: null, brain } })).toContain("brain.readOnlyCommandsAck");
    expect(gate({ type: "dot.update", payload: { dotId, model: null, brain } })).toContain("brain.readOnlyCommandsAck");
    expect(gate({ type: "dot.create", payload: { name: "ack", model: null, brain: { ...brain, readOnlyCommandsAck: false } } })).toBe("passed");
    expect(gate({ type: "dot.update", payload: { dotId, brain: { ...brain, readOnlyCommandsAck: false } } })).toBe("passed");
  });
});
