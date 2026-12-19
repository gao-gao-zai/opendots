// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it, vi } from "vitest";
import type { DriverItem } from "@opendots/contracts";
import { createBuiltinTools, type BuiltinToolsContext } from "./tools.ts";
import { ToolHostClient, type ToolHostTransport } from "./client.ts";
import type { ToolHostConfig, ToolName } from "@opendots/builtin-toolhost/protocol";

function harness(preset: BuiltinToolsContext["preset"] = "ask") {
  const items: DriverItem[] = [];
  const order: string[] = [];
  const checkTool = vi.fn(async (_tool: ToolName, _args: Record<string, unknown>, _opts?: { signal?: AbortSignal }) => { order.push("check"); });
  const callTool = vi.fn(async (_tool: ToolName, _args: Record<string, unknown>, _opts?: { approvalId?: string; signal?: AbortSignal }) => {
    order.push("call");
    return { files: [{ path: "a.ts", kind: "update", diff: "-before\n+after-secret\n" }, { path: "new.ts", kind: "add", diff: "+new\n" }] };
  });
  const requestApproval = vi.fn(async (_input: Parameters<BuiltinToolsContext["requestApproval"]>[0]) => { order.push("approval"); return { approved: true, approvalId: "approval-1" }; });
  const context = {
    agentId: "test", generation: 1, preset, root: "/work",
    host: { sandboxed: true, sandboxStatus: { mode: "bwrap", available: true }, checkTool, callTool, needsApproval: () => preset === "ask" },
    requestApproval, currentTurnId: () => "turn", emitItem: (item: DriverItem) => items.push(item), emitOutput: vi.fn(),
    onReportSubmitted: vi.fn(), redactText: (text: string) => text.replaceAll("after-secret", "[REDACTED]"),
  } as unknown as BuiltinToolsContext;
  return { tools: createBuiltinTools(context), context, items, order, checkTool, callTool, requestApproval };
}

it("find stays available in read_only, while every file mutation is hidden", () => {
  const { tools } = harness("read_only");
  expect(tools.map(tool => tool.name)).toContain("find");
  for (const name of ["write", "edit", "patch"]) expect(tools.map(tool => tool.name)).not.toContain(name);
});

it("patch preflight precedes approval and binds the entire patch, then reports every changed file and redacted diff", async () => {
  const h = harness();
  const args = { patch: "*** Begin Patch\n*** Update File: a.ts\n@@\n-before\n+after-secret\n*** Add File: new.ts\n+new\n*** End Patch" };
  const result = await h.tools.find(tool => tool.name === "patch")!.execute("patch-1", args);
  expect(h.order).toEqual(["check", "approval", "call"]);
  expect(h.requestApproval.mock.calls[0]?.[0]).toMatchObject({ tool: "patch", args });
  expect(h.callTool.mock.calls[0]).toMatchObject(["patch", args, { approvalId: "approval-1" }]);
  expect(h.items.at(-1)).toMatchObject({ type: "file_change", status: "completed", files: [{ path: "a.ts", kind: "update" }, { path: "new.ts", kind: "add" }] });
  expect(h.items.at(-1)?.output).toContain("+new");
  expect(JSON.stringify(result)).toContain("[REDACTED]");
  expect(h.items.at(-1)?.output).not.toContain("after-secret");
});

it("a hard file policy rejection returns its reason without starting approval or execution", async () => {
  const h = harness();
  h.checkTool.mockRejectedValueOnce(new Error("此路径不允许写入"));
  await expect(h.tools.find(tool => tool.name === "write")!.execute("deny", { path: "protected", content: "no" })).rejects.toThrow("此路径不允许写入");
  expect(h.requestApproval).not.toHaveBeenCalled();
  expect(h.callTool).not.toHaveBeenCalled();
  expect(h.items.at(-1)).toMatchObject({ status: "failed", text: "此路径不允许写入" });
});

it("client preflight is a private RPC and cannot carry model-supplied approval", async () => {
  const written: Array<{ id: number; method: string; params: Record<string, unknown> }> = [];
  let stdout: (line: string) => void = () => {};
  const transport: ToolHostTransport = {
    exited: new Promise(() => {}), closeStdin() {}, onStdout(listener) { stdout = listener; }, onStderr() {},
    write(line) {
      const request = JSON.parse(line);
      written.push(request);
      const result = request.method === "initialize" ? { protocolVersion: 1 } : { allowed: true };
      queueMicrotask(() => stdout(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`));
    },
  };
  const client = new ToolHostClient(transport);
  await client.initialize({} as ToolHostConfig);
  await client.checkTool("patch", { patch: "content", approved: true });
  expect(written.at(-1)).toMatchObject({ method: "tool.check", params: { name: "patch", arguments: { patch: "content" } } });
  expect(written.at(-1)?.params).not.toHaveProperty("approved");
  expect(written.at(-1)?.params.arguments).not.toHaveProperty("approved");
  expect(client.activeToolRequestId).toBeNull();
  await client.shutdown();
});
