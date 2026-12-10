// SPDX-License-Identifier: GPL-3.0-or-later
// Windows 编排覆盖显式使用无隔离假命令 runner；真实沙箱隔离由专用场景验证。
// 场景 24（9.4，D-139）：工作区初始化成功后 Agent 才启动；初始化失败时，Agent 转为 failed，Dot 收到"初始化失败"。
// 初始化命令在真的 codex sandbox 里跑（不调模型）。
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { Scenario, fauxAssistantMessage, fauxToolCall, lastToolResult } from "../src/index.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

/** Dot 在同一次运行里要一个 worktree、紧接着往里派 Agent（这时工作区还在建或者在初始化）。 */
function spawnRightAway(sc: Scenario, shortName: string): void {
  sc.model.script(
    fauxAssistantMessage(fauxToolCall("workspace_request", { projectId: sc.projectId, kind: "worktree", shortName })),
    (ctx) =>
      fauxAssistantMessage(
        fauxToolCall("agent_spawn", {
          title: `在 ${shortName} 里干活`,
          brief: "看看工作区，完成后用 submit_report 汇报。",
          workspaceId: lastToolResult<{ workspaceId: string }>(ctx, "workspace_request").workspaceId,
          preset: "workspace_write",
        }),
      ),
    fauxAssistantMessage("已经派出去了。"),
  );
}

/** 某个对象第一次进入某个状态时的事件序号。 */
function firstSeq(sc: Scenario, type: string, id: string, status: string): number | null {
  const e = sc.events(type).find((x) => {
    const p = x.payload as { id: string; status: string };
    return p.id === id && p.status === status;
  });
  return e?.sequence ?? null;
}

test("场景 24：初始化成功之后 Agent 才启动，启动时初始化的结果已经在工作区里", async () => {
  const seen: { agentId: string; initDone: boolean }[] = [];
  s = await Scenario.create({ mockWindowsCommands: true,
    files: { "README.md": "# demo\n", ".gitignore": ".od-init-ok\n" },
    script: async (sess) => {
      seen.push({ agentId: sess.input.agentId, initDone: existsSync(join(sess.input.cwd, ".od-init-ok")) });
      await sess.submitReport({ status: "done", summary: "看过了" });
      sess.endTurn("completed");
    },
  });
  const sc = s;
  await sc.approveCommand("init", "prepare", (process.platform === "win32" ? "New-Item .od-init-ok -ItemType File | Out-Null" : "touch .od-init-ok"));

  spawnRightAway(sc, "init-ok");
  await sc.tell("开个工作区派个 Agent");
  await sc.until("Agent 这一轮结束", () => sc.find("agents")[0]?.status === "completed");

  const agent = sc.one("agents");
  const ws = sc.get("workspaces", agent.workspaceId!);
  expect(ws.status).toBe("ready");
  const init = sc.one("checkRuns", { kind: "init", workspaceId: ws.id });
  expect(init.status).toBe("passed");

  // Agent 派出时工作区还没好：先排队（workspace_not_ready），初始化通过之后才启动。
  const queued = sc.events("agent.updated").find((e) => {
    const p = e.payload as { id: string; status: string; queuedReason: string | null };
    return p.id === agent.id && p.status === "queued" && p.queuedReason === "workspace_not_ready";
  });
  expect(queued, "Agent 应先因为工作区没好而排队").toBeTruthy();
  const ready = firstSeq(sc, "workspace.updated", ws.id, "ready")!;
  const starting = firstSeq(sc, "agent.updated", agent.id, "starting")!;
  expect(ready).not.toBeNull();
  expect(starting).toBeGreaterThan(ready);
  // 会话开出来的时候，初始化做的事已经在工作区里了。
  expect(seen).toEqual([{ agentId: agent.id, initDone: true }]);
  expect(sc.deliveries({ kind: "init_failed" })).toHaveLength(0);
});

test("场景 24：初始化失败：在等的 Agent 转为 failed、从没开过会话，Dot 收到初始化失败和输出摘要", async () => {
  s = await Scenario.create({ mockWindowsCommands: true,
    script: () => {
      throw new Error("初始化失败时不应该开会话");
    },
  });
  const sc = s;
  await sc.approveCommand("init", "prepare", (process.platform === "win32" ? "[Console]::Error.WriteLine('依赖装不上'); exit 3" : "echo 依赖装不上 >&2; exit 3"));

  spawnRightAway(sc, "init-bad");
  await sc.tell("开个工作区派个 Agent");
  await sc.until("Agent 转为 failed", () => sc.find("agents")[0]?.status === "failed");

  const agent = sc.one("agents");
  expect(agent.failReason).toContain("工作区初始化失败");
  const ws = sc.get("workspaces", agent.workspaceId!);
  expect(ws.status).toBe("init_failed");
  const init = sc.one("checkRuns", { kind: "init", workspaceId: ws.id });
  expect(init.status).toBe("failed");
  expect(init.results[0]!.exitCode).toBe(3);

  // Agent 从没启动过。
  expect(sc.codex.sessions).toHaveLength(0);
  expect(firstSeq(sc, "agent.updated", agent.id, "starting")).toBeNull();
  expect(sc.codex.errors).toEqual([]);

  // Dot 收到"初始化失败"，带着失败的 Agent 和输出摘要；你也收到通知。
  const msg = sc.one("deliveries", { kind: "init_failed" });
  expect(msg.source).toBe("platform");
  expect(msg.status).toBe("delivered");
  expect(msg.text).toContain(agent.id);
  expect(msg.text).toContain("退出码 3");
  expect(msg.text).toContain("依赖装不上");
  expect(sc.find("notifications", { kind: "init_failed" })).toHaveLength(1);

  // 工作区没修好之前，Dot 再往里派 Agent 被拒绝，并且告诉它怎么办。
  const r = await sc.dotTool<{ error?: string; message?: string }>("agent_spawn", { title: "再试一次", brief: "再试", workspaceId: ws.id, preset: "workspace_write" });
  expect(JSON.stringify(r)).toContain("工作区初始化失败");
  expect(sc.find("agents")).toHaveLength(1);
});
