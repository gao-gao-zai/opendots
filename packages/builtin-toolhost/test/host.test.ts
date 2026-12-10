// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdtemp, mkdir, rm, readFile, access } from "node:fs/promises";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { ToolHost } from "../src/host.ts";
import type { ToolHostConfig } from "../src/protocol.ts";

interface Response { id: unknown; result?: unknown; error?: { code: number; data?: { code: string } } }
const roots: string[] = [], hosts: ToolHost[] = [];
afterEach(async () => { await Promise.all(hosts.splice(0).map((host) => host.close())); await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });
async function setup(preset: ToolHostConfig["preset"] = "ask") {
  const base = await mkdtemp(path.join(tmpdir(), "od-toolhost-rpc-")); roots.push(base);
  const root = path.join(base, "work"), tmpDir = path.join(base, "private"); await mkdir(root); await mkdir(tmpDir);
  const config: ToolHostConfig = { root, tmpDir, outputDir: path.join(tmpDir, "output"), preset, sandboxed: false, network: false, denyRead: [], denyWrite: [], env: { PATH: "/usr/bin:/bin", HOME: base }, commandTimeoutMs: 2000, maxOutputBytes: 1024 * 1024 };
  const messages: Response[] = [], host = new ToolHost((message) => messages.push(message as unknown as Response)); hosts.push(host);
  const call = (id: number, method: string, params?: unknown) => host.handle({ jsonrpc: "2.0", id, method, params });
  await call(1, "initialize", { protocolVersion: 1, config });
  expect(messages.at(-1)).toMatchObject({ id: 1, result: { protocolVersion: 1 } });
  return { host, call, config, messages };
}
describe("工具宿主私有协议", () => {
  it("未初始化拒绝执行工具", async () => {
    const messages: Response[] = [], host = new ToolHost((m) => messages.push(m as unknown as Response)); hosts.push(host);
    await host.handle({ jsonrpc: "2.0", id: 1, method: "tool.call", params: { name: "write", arguments: { path: "a", content: "x" } } });
    expect(messages[0]?.error?.data?.code).toBe("not_ready");
  });
  it("不能通过重新初始化扩大权限", async () => {
    const { call, config, messages } = await setup("read_only");
    await call(2, "initialize", { protocolVersion: 1, config: { ...config, preset: "full_access" } });
    expect(messages.at(-1)?.error?.data?.code).toBe("already_initialized");
    await call(3, "tool.call", { name: "write", arguments: { path: "forbidden", content: "x" }, approved: true });
    expect(messages.at(-1)?.error).toBeDefined(); await expect(access(path.join(config.root, "forbidden"))).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("工具参数不能冒充批准，真实批准只适用一次请求", async () => {
    const { call, config, messages } = await setup();
    await call(2, "tool.call", { name: "write", arguments: { path: "note", content: "no", approved: true } });
    expect(messages.at(-1)?.error?.data?.code).toBe("approval_required");
    await expect(access(path.join(config.root, "note"))).rejects.toMatchObject({ code: "ENOENT" });
    await call(3, "tool.call", { name: "write", arguments: { path: "note", content: "allowed" }, approved: true });
    expect(messages.at(-1)?.error).toBeUndefined(); expect(await readFile(path.join(config.root, "note"), "utf8")).toBe("allowed");
    await call(4, "tool.call", { name: "write", arguments: { path: "note", content: "not allowed again" } });
    expect(messages.at(-1)?.error?.data?.code).toBe("approval_required"); expect(await readFile(path.join(config.root, "note"), "utf8")).toBe("allowed");
  });
  it.skipIf(process.platform === "win32")("活跃调用不能交错执行，可按编号取消", async () => {
    const { call, messages } = await setup();
    const running = call(2, "tool.call", { name: "run", arguments: { command: "sleep 30" }, approved: true });
    await call(3, "tool.call", { name: "read", arguments: { path: "anything" } });
    expect(messages.at(-1)?.error?.data?.code).toBe("busy");
    await call(4, "tool.cancel", { requestId: 2 }); await running;
    expect(messages.find((m) => m.id === 4)?.result).toEqual({ cancelled: true });
    const result = messages.find((m) => m.id === 2);
    expect(result).toBeDefined();
    expect(result?.result).toMatchObject({ reason: "cancelled", treeCleaned: true });
  });
  it("shutdown 之后不再执行新调用", async () => {
    const { call, messages } = await setup();
    await call(2, "shutdown"); expect(messages.at(-1)?.result).toEqual({ closed: true });
    await call(3, "tool.call", { name: "list", arguments: {} }); expect(messages.at(-1)?.error?.data?.code).toBe("not_ready");
  });
  it("关闭与初始化竞争时不能重新回到ready", async () => {
    const { config } = await setup();
    const messages: Response[] = [], host = new ToolHost((m) => messages.push(m as unknown as Response)); hosts.push(host);
    const init = host.handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, config } });
    await host.close(); await init;
    await host.handle({ jsonrpc: "2.0", id: 2, method: "tool.call", params: { name: "list", arguments: {} } });
    expect(messages.at(-1)?.error?.data?.code).toBe("not_ready");
  });
});
