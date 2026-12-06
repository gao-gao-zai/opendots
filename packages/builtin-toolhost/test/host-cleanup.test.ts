// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { ToolError } from "../src/protocol.ts";
import { ToolHost } from "../src/host.ts";

const runner = vi.hoisted(() => ({ run: vi.fn(), close: vi.fn(async () => {}) }));
vi.mock("../src/commands.ts", () => ({ createCommandRunner: () => runner }));

it("清理未确认时封闭本代宿主，并持续报告关闭失败", async () => {
  const base = await mkdtemp(join(tmpdir(), "od-host-cleanup-"));
  const root = join(base, "work"), tmpDir = join(base, "private"); await mkdir(root); await mkdir(tmpDir);
  const messages: Record<string, unknown>[] = [], host = new ToolHost((m) => messages.push(m));
  const call = (id: number, method: string, params?: unknown) => host.handle({ jsonrpc: "2.0", id, method, params });
  try {
    await call(1, "initialize", { protocolVersion: 1, config: { root, tmpDir, outputDir: join(tmpDir, "output"), preset: "full_access", sandboxed: false, network: false, denyRead: [], denyWrite: [], env: {} } });
    expect(messages.at(-1)).toHaveProperty("result");
    runner.run.mockRejectedValueOnce(new ToolError("cleanup_failed", "仍有后代进程"));
    await call(2, "tool.call", { name: "run", arguments: { command: "anything" } });
    expect(messages.at(-1)).toMatchObject({ error: { data: { code: "cleanup_failed" } } });
    await call(3, "tool.call", { name: "list", arguments: {} });
    expect(messages.at(-1)).toMatchObject({ error: { data: { code: "not_ready" } } });
    await expect(host.close()).rejects.toMatchObject({ code: "cleanup_failed" });
    await expect(host.close()).rejects.toMatchObject({ code: "cleanup_failed" });
    await call(4, "shutdown");
    expect(messages.at(-1)).toMatchObject({ error: { data: { code: "cleanup_failed" } } });
    expect(runner.run).toHaveBeenCalledTimes(1);
  } finally { await host.close().catch(() => {}); await rm(base, { recursive: true, force: true }); }
});
