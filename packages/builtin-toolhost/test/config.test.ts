// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdtemp, mkdir, rm, symlink, access } from "node:fs/promises";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { parseToolHostConfig } from "../src/config.ts";
import { parseToolCall, requiresApproval } from "../src/protocol.ts";
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });
async function fixture() {
  const base = await mkdtemp(path.join(tmpdir(), "od-toolhost-config-")); roots.push(base);
  const root = path.join(base, "work"), tmpDir = path.join(base, "private");
  await mkdir(root); await mkdir(tmpDir);
  return { protocolVersion: 1, config: { root, tmpDir, outputDir: path.join(tmpDir, "output"), preset: "workspace_write", sandboxed: false, network: false, denyRead: [] as string[], denyWrite: [] as string[], env: { PATH: "/usr/bin:/bin" } as Record<string,string>, commandTimeoutMs: 120_000 } };
}
describe("工具宿主初始化", () => {
  it("解析明确路径、受限环境和默认限额，不复制平台环境", async () => {
    const config = await parseToolHostConfig(await fixture());
    expect(config.commandTimeoutMs).toBe(120_000); expect(config.maxOutputBytes).toBe(8 * 1024 * 1024);
    expect(config.env).toEqual({ PATH: "/usr/bin:/bin" }); expect(config.sandboxed).toBe(false);
  });
  it("拒绝未经协商的协议版本", async () => {
    const input = await fixture(); input.protocolVersion = 2;
    await expect(parseToolHostConfig(input)).rejects.toThrow("protocolVersion");
  });
  it("拒绝凭据环境变量，失败时不创建输出目录", async () => {
    const input = await fixture(); input.config.env = { OPENAI_API_KEY: "synthetic-value" };
    await expect(parseToolHostConfig(input)).rejects.toMatchObject({ code: "invalid_params" });
    await expect(access(input.config.outputDir)).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("接受 MXC 固定的 SystemDrive 和私有 AppData 环境", async () => {
    const input = await fixture();
    input.config.env = { SYSTEMROOT: "C:\\Windows", SYSTEMDRIVE: "C:", LOCALAPPDATA: input.config.tmpDir, APPDATA: input.config.tmpDir };
    expect((await parseToolHostConfig(input)).env).toEqual(input.config.env);
  });
  it("拒绝不同大小写的重复环境键", async () => {
    const input = await fixture(); input.config.env = { PATH: "/bin", Path: "/other" };
    await expect(parseToolHostConfig(input)).rejects.toMatchObject({ code: "invalid_params" });
  });
  it("拒绝私有临时目录外的输出目录", async () => {
    const input = await fixture(); input.config.outputDir = input.config.root;
    await expect(parseToolHostConfig(input)).rejects.toThrow("tmpDir");
  });
  it("输出目录软链接不能逃出私有临时目录", async () => {
    const input = await fixture(); await symlink(input.config.root, input.config.outputDir, process.platform === "win32" ? "junction" : "dir");
    await expect(parseToolHostConfig(input)).rejects.toThrow("tmpDir");
  });
  it("命令时限不能超过十分钟", async () => {
    const input = await fixture(); input.config.commandTimeoutMs = 600_001;
    await expect(parseToolHostConfig(input)).rejects.toMatchObject({ code: "invalid_params" });
  });
  it("未指定平台上限时允许显式申请到十分钟", async () => {
    const input = await fixture();
    const { commandTimeoutMs: _limit, ...config } = input.config;
    expect((await parseToolHostConfig({ ...input, config })).commandTimeoutMs).toBe(600_000);
  });
});
describe("逐请求审批", () => {
  it("无沙箱受限三档逐条批准，完全访问沿用派活批准", () => {
    for (const preset of ["read_only", "ask", "workspace_write"] as const) expect(requiresApproval({ preset, sandboxed: false }, "run")).toBe(true);
    expect(requiresApproval({ preset: "full_access", sandboxed: false }, "run")).toBe(false);
  });
  it("有沙箱时 ask 的写工具和命令仍逐条批准", () => {
    for (const name of ["write", "edit", "patch", "run"] as const) expect(requiresApproval({ preset: "ask", sandboxed: true }, name)).toBe(true);
    expect(requiresApproval({ preset: "ask", sandboxed: true }, "find")).toBe(false);
    expect(requiresApproval({ preset: "workspace_write", sandboxed: true }, "run")).toBe(false);
    expect(requiresApproval({ preset: "ask", sandboxed: false }, "read")).toBe(false);
  });
  it("工具参数中的 approved 不构成传输层批准", () => { expect(parseToolCall({ name: "run", arguments: { command: "true", approved: true } }).approved).toBeUndefined(); });
  it("拒绝非布尔批准及未知工具", () => {
    expect(() => parseToolCall({ name: "run", arguments: {}, approved: "yes" })).toThrow();
    expect(() => parseToolCall({ name: "initialize", arguments: {} })).toThrow();
  });
});
