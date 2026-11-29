// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 2 B 块：submit_report 的说明和回复改成中性写法（m2-spec 6.3、第 11 节第 12 项）。
// 你直接建的 Agent 也看得到这些文字，汇报的读者可能是 Dot，也可能是你。
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Command, CommandOutcome } from "@opendots/contracts";
import type { Paths } from "../types.ts";
import { McpReportServer, SUBMIT_REPORT_DESCRIPTION, submitReportInput } from "./report-server.ts";

/** 写死的"Dot"（平台名 OpenDots 不算）。 */
const DOT = /(?<!Open)Dot/;

describe("submit_report 的中性写法（m2-spec 6.3）", () => {
  let dataDir: string;
  let server: McpReportServer;
  let url: string;
  const commands: Command[] = [];

  beforeAll(async () => {
    dataDir = await mkdtemp(path.join(tmpdir(), "odmcp-b-"));
    const sink = {
      async submit(cmd: Command): Promise<CommandOutcome> {
        commands.push(cmd);
        return { status: "accepted", commandId: cmd.commandId, sequence: commands.length, result: null, duplicate: false };
      },
    };
    const paths = { dataDir, reportsDir: path.join(dataDir, "reports") } as Paths;
    server = new McpReportServer({ sink, clock: { now: () => "2026-11-16T01:02:03.000Z", nowMs: () => 0 }, paths });
    ({ url } = await server.start());
  });
  afterAll(async () => {
    await server.stop();
    await rm(dataDir, { recursive: true, force: true });
  });

  async function connect(agentId: string): Promise<Client> {
    const client = new Client({ name: "test", version: "1.0.0" });
    const token = server.issueToken(agentId, 1, null);
    await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    return client;
  }

  it("工具说明和 decisionsNeeded 的说明不预设有 Dot", async () => {
    expect(SUBMIT_REPORT_DESCRIPTION).not.toMatch(DOT);
    expect(SUBMIT_REPORT_DESCRIPTION).toContain("decisionsNeeded 需要别人决定的事");
    expect(SUBMIT_REPORT_DESCRIPTION).toContain("对方先只看到前面一部分");
    expect(submitReportInput.decisionsNeeded.description).toBe("需要别人决定的事");
    // Agent 实际拿到的工具定义（开线程、恢复会话时都是这一份）。
    const client = await connect("ag_neutral");
    const { tools } = await client.listTools();
    const t = tools.find((x) => x.name === "submit_report")!;
    expect(t.description).toBe(SUBMIT_REPORT_DESCRIPTION);
    expect(JSON.stringify(t.inputSchema)).not.toMatch(DOT);
    expect((t.inputSchema.properties as Record<string, { description?: string }>).decisionsNeeded!.description).toBe("需要别人决定的事");
    await client.close();
  });

  it("长汇报的回复不预设有 Dot", async () => {
    const client = await connect("ag_neutral_long");
    const r = await client.callTool({ name: "submit_report", arguments: { status: "done", summary: "长".repeat(9000) } });
    const text = (r.content as { text: string }[])[0]!.text;
    expect(text).toMatch(/^汇报已记录。全文 \d+ 字已另存，对方会先看到前面一部分。$/);
    await client.close();
  });
});
