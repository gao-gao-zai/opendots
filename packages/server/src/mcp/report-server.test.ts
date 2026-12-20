// SPDX-License-Identifier: GPL-3.0-or-later
// 用 SDK 的客户端走真实的 HTTP 测汇报服务：令牌、工具定义、命令编号、长汇报另存、拒绝的情况。
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Command, CommandOutcome } from "@opendots/contracts";
import type { Paths } from "../types.ts";
import { McpReportServer } from "./report-server.ts";
import { REPORT_TEXT_LIMIT, reportTextLength, truncateReport } from "./report-text.ts";

function setup(dataDir: string) {
  const commands: Command[] = [];
  let reject: string | null = null;
  const sink = {
    async submit(cmd: Command): Promise<CommandOutcome> {
      const dup = commands.some((c) => c.commandId === cmd.commandId);
      commands.push(cmd);
      if (reject) return { status: "rejected", commandId: cmd.commandId, code: "invalid_state", message: reject, duplicate: dup };
      return { status: "accepted", commandId: cmd.commandId, sequence: commands.length, result: null, duplicate: dup };
    },
  };
  const paths = { dataDir, reportsDir: path.join(dataDir, "reports") } as Paths;
  const server = new McpReportServer({ sink, clock: { now: () => "2026-11-15T01:02:03.000Z", nowMs: () => 0 }, paths });
  return { server, commands, setReject: (r: string | null) => (reject = r) };
}

async function connect(url: string, token: string): Promise<Client> {
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return client;
}

const initBody = JSON.stringify({
  jsonrpc: "2.0",
  id: 0,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "1" } },
});

describe("McpReportServer", () => {
  let dataDir: string;
  let s: ReturnType<typeof setup>;
  let url: string;

  beforeAll(async () => {
    dataDir = await mkdtemp(path.join(tmpdir(), "odmcp-"));
    s = setup(dataDir);
    ({ url } = await s.server.start());
  });
  afterAll(async () => {
    await s.server.stop();
    await rm(dataDir, { recursive: true, force: true });
  });

  it("只监听 127.0.0.1 的 /mcp", () => {
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
  });

  it("没有令牌或令牌不对时 401", async () => {
    const post = (headers: Record<string, string>) =>
      fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: initBody });
    const none = await post({});
    expect(none.status).toBe(401);
    expect(none.headers.get("www-authenticate")).toMatch(/^Bearer/);
    expect((await post({ authorization: "Bearer nope" })).status).toBe(401);
    expect((await post({ authorization: `Basic ${s.server.issueToken("ag_x", 1, null)}` })).status).toBe(401);
    const ok = await post({ authorization: `Bearer ${s.server.issueToken("ag_x", 1, null)}` });
    expect(ok.status).toBe(200);
    // 网页里的跨站请求一律拒绝。
    expect((await post({ authorization: `Bearer ${s.server.issueToken("ag_x", 1, null)}`, origin: "http://evil.example" })).status).toBe(403);
    // SDK 的客户端也拿到 401。
    await expect(connect(url, "bad")).rejects.toThrow();
  });

  it("汇报与只读手册使用同一进程认证，查询手册不提交命令", async () => {
    const client = await connect(url, s.server.issueToken("ag_tools", 1, null));
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(["submit_report", "read_guide"]);
    expect(tools[1]?.annotations?.readOnlyHint).toBe(true);
    const count = s.commands.length;
    const page = await client.callTool({ name: "read_guide", arguments: { chapter: "settings", query: "maxConcurrentAgents" } });
    expect(page.content).toEqual([expect.objectContaining({ text: expect.stringContaining("maxConcurrentAgents") })]);
    expect(s.commands).toHaveLength(count);
    const t = tools[0]!;
    expect(t.annotations).toMatchObject({ destructiveHint: false, openWorldHint: false });
    expect(t.description).toMatch(/汇报/);
    expect(t.inputSchema.required).toEqual(["status", "summary"]);
    expect(Object.keys(t.inputSchema.properties ?? {}).sort()).toEqual(["changes", "decisionsNeeded", "openIssues", "status", "summary"]);
    await client.close();
  });

  it("提交汇报：命令编号带 Agent、代次和请求编号，actor 是 mcp", async () => {
    const token = s.server.issueToken("ag_1", 3, null);
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(s.server.issueToken("ag_1", 3, null)).toBe(token);
    const client = await connect(url, token);
    const r = await client.callTool({ name: "submit_report", arguments: { status: "done", summary: "改好了", changes: "src/a.ts" } });
    expect(r.isError).toBeFalsy();
    expect((r.content as { text: string }[])[0]!.text).toMatch(/汇报已记录/);
    const cmd = s.commands.at(-1)!;
    expect(cmd.commandId).toMatch(/^cmd:mcp:ag_1:3:\d+$/);
    expect(cmd).toMatchObject({
      actor: "mcp",
      issuedAt: "2026-11-15T01:02:03.000Z",
      body: {
        type: "agent.report.submit",
        payload: {
          agentId: "ag_1",
          generation: 3,
          report: { status: "done", summary: "改好了", changes: "src/a.ts", openIssues: "", decisionsNeeded: "" },
          fullTextFile: null,
        },
      },
    });
    await client.close();

    // 重连后的会话加上会话序号，不会和前面的请求编号撞上。
    const again = await connect(url, token);
    await again.callTool({ name: "submit_report", arguments: { status: "partial", summary: "再交一次" } });
    expect(s.commands.at(-1)!.commandId).toMatch(/^cmd:mcp:ag_1:3:s1\.\d+$/);
    await again.close();
  });

  it("参数不合法时返回错误，不提交命令", async () => {
    const client = await connect(url, s.server.issueToken("ag_bad", 1, null));
    const before = s.commands.length;
    const r = await client.callTool({ name: "submit_report", arguments: { status: "great", summary: 1 } });
    expect(r.isError).toBe(true);
    expect(s.commands.length).toBe(before);
    await client.close();
  });

  it("超过 8000 字的汇报：全文另存，命令里是截短的", async () => {
    const client = await connect(url, s.server.issueToken("ag_long", 1, null));
    const summary = "长".repeat(9000);
    const r = await client.callTool({ name: "submit_report", arguments: { status: "done", summary, decisionsNeeded: "要不要合并？" } });
    expect((r.content as { text: string }[])[0]!.text).toMatch(/已另存/);
    const cmd = s.commands.at(-1)!;
    if (cmd.body.type !== "agent.report.submit") throw new Error();
    const p = cmd.body.payload;
    expect(p.fullTextFile).toBe(path.join(dataDir, "reports", "ag_long", `g1-${cmd.commandId.split(":").at(-1)}.md`));
    expect(reportTextLength(p.report)).toBeLessThanOrEqual(REPORT_TEXT_LIMIT);
    expect(p.report.decisionsNeeded).toBe("要不要合并？");
    const text = await readFile(p.fullTextFile!, "utf8");
    expect(text).toContain(summary);
    expect(text).toContain("## 需要别人决定的事");
    expect(text).not.toContain("Dot");
    await client.close();
  });

  it("命令被拒绝时返回 isError 和原因", async () => {
    const client = await connect(url, s.server.issueToken("ag_rej", 1, null));
    s.setReject("没有进行中的轮次");
    const r = await client.callTool({ name: "submit_report", arguments: { status: "failed", summary: "x" } });
    s.setReject(null);
    expect(r.isError).toBe(true);
    expect((r.content as { text: string }[])[0]!.text).toBe("汇报没有被接受：没有进行中的轮次");
    await client.close();
  });

  it("作废令牌：新的一代作废旧代次；revokeAgent 之后 401", async () => {
    const old = s.server.issueToken("ag_rev", 1, null);
    const client = await connect(url, old);
    const fresh = s.server.issueToken("ag_rev", 2, null);
    expect(fresh).not.toBe(old);
    await expect(client.callTool({ name: "submit_report", arguments: { status: "done", summary: "旧进程" } })).rejects.toThrow();
    const c2 = await connect(url, fresh);
    s.server.revokeAgent("ag_rev");
    await expect(c2.callTool({ name: "submit_report", arguments: { status: "done", summary: "x" } })).rejects.toThrow();
    await expect(connect(url, fresh)).rejects.toThrow();
  });

  it("别的令牌拿不到这个会话", async () => {
    const t1 = s.server.issueToken("ag_s1", 1, null);
    const t2 = s.server.issueToken("ag_s2", 1, null);
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${t1}` },
      body: initBody,
    });
    const sid = res.headers.get("mcp-session-id")!;
    expect(sid).toBeTruthy();
    const other = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${t2}`, "mcp-session-id": sid },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(other.status).toBe(404);
  });
});

describe("truncateReport", () => {
  it("短的字段保持完整，长的平分剩下的额度", () => {
    const r = { status: "done" as const, summary: "a".repeat(10000), changes: "b".repeat(5000), openIssues: "short", decisionsNeeded: "" };
    const t = truncateReport(r, 1000);
    expect(reportTextLength(t)).toBeLessThanOrEqual(1000);
    expect(t.openIssues).toBe("short");
    expect(t.summary.length).toBe(t.changes.length);
    expect(t.summary).toMatch(/已截断/);
    expect(truncateReport({ ...r, summary: "x", changes: "y" }, 1000)).toEqual({ ...r, summary: "x", changes: "y" });
  });
});
