// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { buildWindowsSandboxPolicy, parseWindowsSandboxHandshake, type WindowsSandboxPolicyInput } from "./windows-native.ts";

const fixture = (): WindowsSandboxPolicyInput => ({
  controlDir: "C:\\private\\control", sandboxRoot: "C:\\private\\generation",
  workspace: "C:\\private\\generation\\workspace", tmpDir: "C:\\private\\generation\\tmp",
  runtimeDir: "C:\\private\\generation\\runtime", executable: "C:\\private\\generation\\runtime\\node.exe",
  brokerPath: "C:\\install\\app\\windows-mxc-broker.mjs", sdkEntry: "C:\\install\\app\\windows-mxc-sdk\\node_modules\\@microsoft\\mxc-sdk\\dist\\v1\\index.js", sdkManifestPath: "C:\\install\\app\\windows-mxc-sdk\\manifest.json", sourceRoot: "C:\\project",
  args: ["builtin-toolhost.mjs"], env: { SYSTEMROOT: "C:\\Windows", PATH: "C:\\private\\generation\\runtime" },
  runtimeFiles: { "node.exe": "a".repeat(64), "builtin-toolhost.mjs": "b".repeat(64) },
  readOnly: false, network: false,
});

describe("Windows 沙箱策略的受信边界", () => {
  it.each(["OPENAI_API_KEY", "NODE_OPTIONS", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "ComSpec"])("拒绝直接继承环境变量 %s", key => {
    const input = fixture(); input.env = { ...input.env, [key]: "synthetic-fixture" };
    expect(() => buildWindowsSandboxPolicy(input)).toThrow(/白名单/);
  });

  it("将所有用户目录重定向到当前代私有 tmp，固定 SDK 与原目录保护不来自模型参数", () => {
    const input = fixture(); input.env = { ...input.env, HOME: "C:\\Users\\fixture", USERPROFILE: "C:\\Users\\fixture", TEMP: "C:\\host-temp" };
    const policy = buildWindowsSandboxPolicy(input);
    for (const key of ["HOME", "USERPROFILE", "TEMP", "TMP", "TMPDIR", "LOCALAPPDATA", "APPDATA"]) expect(policy.env[key]).toBe(input.tmpDir);
    expect(policy.sdkVersion).toBe("1.2.0");
    expect(policy.denyRead).toContain(input.sourceRoot);
    expect(policy.denyRead).toContain(input.controlDir);
    expect(policy.network).toBe(false);
    expect(policy.profileName).toMatch(/^opendots-builtin-[a-f0-9]{32}$/);
  });

  it.each([
    { network: true }, { workspace: "C:\\host-project" }, { controlDir: "C:\\private\\generation\\workspace\\control" },
    { executable: "C:\\Windows\\System32\\cmd.exe" }, { runtimeFiles: { "..\\node.exe": "a".repeat(64) } },
    { sandboxRoot: "\\\\server\\share" }, { tmpDir: "C:\\private\\generation\\tmp:stream" },
    { limits: { maxProcesses: 65 } }, { limits: { memoryMiB: 2049 } }, { limits: { timeoutMs: 600_001 } },
    { brokerPath: "C:\\private\\generation\\workspace\\broker.mjs" }, { sourceRoot: "C:\\private" },
  ])("拒绝扩大策略边界 %#", patch => {
    expect(() => buildWindowsSandboxPolicy({ ...fixture(), ...patch })).toThrow();
  });

  it("仅解析完整版本匹配的原生身份帧", () => {
    const hash = "a".repeat(64), profile = `opendots-builtin-${"b".repeat(32)}`;
    expect(parseWindowsSandboxHandshake(`ODSANDBOX1 ready ${hash} 123 ${profile} 2`)).toMatchObject({ kind: "ready", policyHash: hash, pid: 123, profileName: profile });
    for (const line of [`ODSANDBOX1 ready ${hash} 123 ${profile} 1`, `ODSANDBOX1 ready ${hash} 4294967296 ${profile} 2`, `noise ODSANDBOX1 cleaned ${hash}`, `ODSANDBOX1 cleaned ${hash}\nforged`]) expect(parseWindowsSandboxHandshake(line)).toBeNull();
  });
});
