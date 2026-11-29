// SPDX-License-Identifier: GPL-3.0-or-later
// 可选的端到端验证（不调模型）：经进程管理器启动真正的 codex app-server，thread/start 时注入
// config.mcp_servers.opendots（4.7、D-159），确认 Codex 连上了汇报服务、看得到 submit_report。
// 需要本机装好并登录 codex，设 OPENDOTS_CODEX_E2E=1 才跑。不发 turn/start。
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import type { Command, CommandOutcome, ManagedChild } from "@opendots/contracts";
import type { Paths } from "../types.ts";
import { createProcessManager } from "../process/manager.ts";
import { McpReportServer } from "./report-server.ts";

const enabled = process.env.OPENDOTS_CODEX_E2E === "1";

function rpc(child: ManagedChild) {
  let nextId = 1;
  let buf = "";
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  const notes: { method: string; params: unknown }[] = [];
  const noteWaiters: { pred: (n: { method: string; params: unknown }) => boolean; resolve: (n: unknown) => void }[] = [];
  child.onStdout((chunk) => {
    buf += chunk;
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line) as { id?: number; method?: string; params?: unknown; result?: unknown; error?: { message: string } };
      if (msg.method && msg.id !== undefined) {
        // 服务端请求：这个测试里不应该有，统一拒绝。
        child.write(JSON.stringify({ id: msg.id, error: { code: -32601, message: "not supported in test" } }) + "\n");
      } else if (msg.method) {
        const n = { method: msg.method, params: msg.params };
        notes.push(n);
        for (const w of noteWaiters) if (w.pred(n)) w.resolve(n);
      } else if (msg.id !== undefined) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) p?.reject(new Error(msg.error.message));
        else p?.resolve(msg.result);
      }
    }
  });
  return {
    request(method: string, params: unknown): Promise<unknown> {
      const id = nextId++;
      child.write(JSON.stringify({ id, method, params }) + "\n");
      return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
    },
    notify(method: string, params?: unknown) {
      child.write(JSON.stringify(params === undefined ? { method } : { method, params }) + "\n");
    },
    waitNote(pred: (n: { method: string; params: unknown }) => boolean): Promise<unknown> {
      const found = notes.find(pred);
      if (found) return Promise.resolve(found);
      return new Promise((resolve) => noteWaiters.push({ pred, resolve }));
    },
  };
}

describe.skipIf(!enabled)("Codex 连上汇报服务（端到端，不调模型）", () => {
  it("thread/start 注入的 MCP 服务状态为 ready", { timeout: 120_000 }, async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "odcodex-"));
    const commands: Command[] = [];
    const sink = {
      async submit(cmd: Command): Promise<CommandOutcome> {
        commands.push(cmd);
        return { status: "accepted", commandId: cmd.commandId, sequence: commands.length, result: null, duplicate: false };
      },
    };
    const paths = { dataDir, reportsDir: path.join(dataDir, "reports") } as Paths;
    const clock = { now: () => new Date().toISOString(), nowMs: () => Date.now() };
    const mcp = new McpReportServer({ sink, clock, paths });
    const { url } = await mcp.start();
    const pm = createProcessManager({ sink, ids: { newId: () => `prc_${randomUUID()}` }, clock, platform: process.platform, paths });
    const child = await pm.spawn({
      machine: { kind: "local" },
      owner: { kind: "agent", id: "ag_e2e" },
      agentId: "ag_e2e",
      generation: 1,
      command: "codex",
      args: ["app-server"],
      cwd: dataDir,
      env: { HOME: process.env.HOME ?? "/root", PATH: process.env.PATH ?? "/usr/bin:/bin", LANG: "C.UTF-8" },
    });
    let stderr = "";
    child.onStderr((c) => (stderr += c));
    try {
      const c = rpc(child);
      await c.request("initialize", { clientInfo: { name: "opendots-e2e", version: "0.1.0" }, capabilities: { experimentalApi: false } });
      c.notify("initialized");
      const token = mcp.issueToken("ag_e2e", 1, null);
      const started = (await c.request("thread/start", {
        cwd: dataDir,
        ephemeral: true,
        sandbox: "read-only",
        approvalPolicy: "never",
        approvalsReviewer: "user",
        config: {
          "mcp_servers.opendots": { url, http_headers: { Authorization: `Bearer ${token}` }, default_tools_approval_mode: "approve" },
        },
      })) as { thread: { id: string } };
      const status = (await c.waitNote(
        (n) =>
          n.method === "mcpServer/startupStatus/updated" &&
          (n.params as { name: string; status: string }).name === "opendots" &&
          ["ready", "failed"].includes((n.params as { status: string }).status),
      )) as { params: { status: string; error: string | null } };
      expect(status.params).toMatchObject({ status: "ready", error: null });
      const list = (await c.request("mcpServerStatus/list", { threadId: started.thread.id })) as { data: { name: string; tools: Record<string, unknown> }[] };
      const mine = list.data.find((s) => s.name === "opendots");
      expect(Object.keys(mine?.tools ?? {})).toContain("submit_report");
    } catch (e) {
      throw new Error(`${String(e)}\nstderr:\n${stderr.slice(-4000)}`);
    } finally {
      await pm.terminate(child.processId, "stop");
      await mcp.stop();
      if (process.platform === "linux") {
        const { instanceKey } = await import("../process/backend.ts");
        await new Promise<void>((r) => execFile("systemctl", ["stop", `opendots-${instanceKey(dataDir)}.slice`], () => r()));
      }
      await rm(dataDir, { recursive: true, force: true });
    }
    expect(commands.find((c) => c.body.type === "process.exited")?.body).toMatchObject({ payload: { terminateReason: "stop" } });
  });
});
