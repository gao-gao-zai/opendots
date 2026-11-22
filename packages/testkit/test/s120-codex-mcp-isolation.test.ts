// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 120（m5-spec 12.4，第 2.5、3.4、3.5 节）：
// - 两个路径的凭据表分开：Agent 的凭据（汇报服务 /mcp 的令牌）打 /dot-mcp 被拒，Dot 的凭据打汇报服务 /mcp 被拒；
//   各自打自己的路径照常（对照）。
// - 你的 Codex 配置里有一个关不掉的 MCP 服务（假状态里它不是 disabled）→ 开线程后的自检不过，驱动关掉会话，Dot 进入 error，写明服务名。
import { expect, test, vi } from "vitest";
import { McpClientStandIn } from "../src/index.ts";
import { rootWs } from "./m4-rules-helpers.ts";
import { FakeDotAppServer, codexDotScenario, createCodexDot, settleAll, type ToolCallOutcome } from "./m5-codex-dot-s2-harness.ts";

vi.setConfig({ testTimeout: 120_000 });

const IDLE_STOP_MS = 30 * 60_000;

async function canConnect(url: string, token: string): Promise<{ ok: boolean; tools: string[]; error: string | null }> {
  const c = new McpClientStandIn({ url, bearerToken: token });
  try {
    await c.connect();
    return { ok: true, tools: await c.listToolNames(), error: null };
  } catch (e) {
    return { ok: false, tools: [], error: String((e as Error).message ?? e) };
  } finally {
    await c.close();
  }
}

test("120 Agent 的凭据打 /dot-mcp、Dot 的凭据打汇报服务都被拒；你配的 MCP 服务关不掉 → Dot 进入 error，写明服务名", async () => {
  const h = new FakeDotAppServer();
  const sc = await codexDotScenario(h);
  try {
    const dotId = await createCodexDot(sc);
    // Dot 派一个 Agent（拿到 Agent 的汇报凭据）。
    let spawned: ToolCallOutcome | null = null;
    h.onTurn(async (t) => {
      spawned = await t.callTool("agent_spawn", { title: "读 README", brief: "读一下 README，用 submit_report 汇报。", target: { kind: "workspace", workspaceId: rootWs(sc) }, preset: "read_only" });
      t.say("派好了。");
      t.usage();
      t.end();
    });
    await sc.tell("派个 Agent 读一下 README");
    await h.until("agent_spawn 返回", () => spawned !== null);
    await settleAll(sc, h);
    expect(spawned!.isError).toBe(false);
    const agent = sc.find("agents", {}).find((a) => a.title === "读 README")!;
    const agentSession = await sc.codex.waitSession(agent.id);
    const agentMcp = agentSession.input.mcpServers[0]!;
    const reportUrl = sc.app.mcp.url;
    const dotMcpUrl = reportUrl.replace(/\/mcp$/, "/dot-mcp");
    expect(agentMcp.url).toBe(reportUrl);
    const dotToken = h.lastProc.token!;
    expect(dotToken).toBeTruthy();
    expect(h.lastProc.mcpStatus?.runtimeStatus).toBe("connected");

    // 对照：各自打自己的路径照常。
    const dotOwn = await canConnect(dotMcpUrl, dotToken);
    expect(dotOwn.ok).toBe(true);
    expect(dotOwn.tools).toContain("agent_spawn");
    expect(dotOwn.tools).not.toContain("submit_report");
    const agentOwn = await canConnect(reportUrl, agentMcp.bearerToken);
    expect(agentOwn.ok).toBe(true);
    expect(agentOwn.tools).toContain("submit_report");
    // 串用被拒。
    const agentOnDot = await canConnect(dotMcpUrl, agentMcp.bearerToken);
    expect(agentOnDot.ok).toBe(false);
    expect(agentOnDot.error).toMatch(/401|会话已结束|Unauthorized/i);
    const dotOnReport = await canConnect(reportUrl, dotToken);
    expect(dotOnReport.ok).toBe(false);
    expect(dotOnReport.error).toContain("令牌无效或已过期");

    // 你的 Codex 配置里的 github 关不掉（线程里的状态不是 disabled）：下一次开线程（空闲停掉后恢复）自检不过，Dot 进入 error。
    await sc.advance(IDLE_STOP_MS);
    await settleAll(sc, h);
    expect(h.procs[0]!.exited).toBe(true);
    h.userServerStatus.github = "connected";
    await sc.tell("再看看");
    await settleAll(sc, h);
    expect(h.procs).toHaveLength(2);
    const p2 = h.procs[1]!;
    // 线程里确实下发了关掉它（enabled = false），对方还是没关。
    const resume = p2.requests("thread/resume")[0]!;
    expect((resume.params!.config as { mcp_servers: Record<string, unknown> }).mcp_servers).toMatchObject({ github: { enabled: false } });
    expect(p2.requests("mcpServerStatus/list").length).toBeGreaterThanOrEqual(1);
    // 自检不过：不发批，驱动关掉会话（退订、结束进程），凭据作废。
    expect(p2.requests("turn/start")).toHaveLength(0);
    expect(p2.requests("thread/unsubscribe")).toHaveLength(1);
    await h.until("第二个进程结束", () => p2.exited);
    const dot = sc.get("dots", dotId);
    expect(dot.status).toBe("error");
    expect(dot.errorMessage).toContain("github");
    expect(dot.errorMessage).toContain("其他 MCP 服务仍未关闭");
    expect(sc.find("notifications", { kind: "dot_error" }).filter((n) => n.dotId === dotId)).toHaveLength(1);
    expect((await canConnect(dotMcpUrl, p2.token!)).ok).toBe(false);
    expect(sc.deliveries().at(-1)!.status).toBe("pending");
  } finally {
    await sc.close();
  }
});
