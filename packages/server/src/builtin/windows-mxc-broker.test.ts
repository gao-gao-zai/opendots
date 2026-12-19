// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import type { ProbeOutput } from "@microsoft/mxc-sdk/v1";
import { buildWindowsSandboxPolicy } from "./windows-native.ts";
import { requireWindowsMxcCapabilities, safeWindowsMxcError, windowsMxcRequest } from "./windows-mxc-broker.ts";

const fixture = () => buildWindowsSandboxPolicy({
  controlDir: "C:\\private\\control", sourceRoot: "C:\\project", sandboxRoot: "C:\\private\\generation", workspace: "C:\\private\\generation\\workspace", tmpDir: "C:\\private\\generation\\tmp", runtimeDir: "C:\\private\\generation\\runtime", executable: "C:\\private\\generation\\runtime\\node.exe",
  brokerPath: "C:\\install\\app\\windows-mxc-broker.mjs", sdkEntry: "C:\\install\\app\\windows-mxc-sdk\\node_modules\\@microsoft\\mxc-sdk\\dist\\v1\\index.js", sdkManifestPath: "C:\\install\\app\\windows-mxc-sdk\\manifest.json",
  args: ["--preserve-symlinks-main", "C:\\private\\generation\\runtime\\builtin-toolhost.mjs"], env: { SYSTEMROOT: "C:\\Windows", PATH: "C:\\private\\generation\\runtime" }, runtimeFiles: { "node.exe": "a".repeat(64), "builtin-toolhost.mjs": "b".repeat(64) }, readOnly: false, network: false,
  denyRead: ["C:\\private", "C:\\Users\\fixture"],
});
const probe = (): ProbeOutput => ({ tier: "base-container", needsDaclAugmentation: false, warnings: [], probes: {
  baseContainerApiPresent: true, nativeCaptureAvailable: false, guardedCaptureAvailable: false, bfscfgPresent: false, bfsCompiledIn: false, baseContainerSupportsDenyPaths: true, baseContainerSupportsEnumeratePaths: true, baseContainerSupportsIngressHostLoopbackAllow: true, baseContainerSupportsIdentitylessLoopbackProxy: true, isolationSessionAvailable: false, hyperlightAvailable: false,
  uiCapabilities: { canBlockClipboardRead: true, canBlockClipboardWrite: true, canBlockInputInjection: true, canBlockInputMethodChanges: true, canBlockExternalUiObjects: true, canBlockGlobalUiNamespace: true, canBlockDesktopSwitching: true, canBlockLogoffOrShutdown: true, canBlockSystemParameterChanges: true, canBlockDisplaySettingsChanges: true },
} });

describe("builtin Windows MXC trusted broker", () => {
  it("保留父目录拒读策略，以具体私有路径授权；不会继承宿主环境或网络", () => {
    const policy = fixture(); const request = windowsMxcRequest(policy);
    expect(request.filesystem?.deniedPaths).toEqual(expect.arrayContaining(["C:\\private", "C:\\Users\\fixture", policy.sourceRoot, policy.brokerPath]));
    expect(request.filesystem?.readwritePaths).toEqual([policy.tmpDir, policy.workspace]);
    expect(request.environment).toEqual(policy.env); expect(request.inheritDefaultEnvironment).toBe(false);
    expect(request.network).toEqual({ egress: { default: "deny" }, ingress: { default: "deny", hostLoopback: "deny" } });
    expect(request.containment?.type).toBe("processcontainer");
    expect(request.ui).toEqual({ disable: false, clipboard: "none", allowInputInjection: false });
  });
  it("read_only 不将工作副本列入显式可写路径", () => {
    const policy = { ...fixture(), readOnly: true }; const request = windowsMxcRequest(policy);
    expect(request.filesystem?.readwritePaths).toEqual([policy.tmpDir]); expect(request.filesystem?.readonlyPaths).toContain(policy.workspace);
  });
  it("直接篡改 network 或私有环境在 SDK 之前拒绝", () => {
    const policy = fixture(); expect(() => windowsMxcRequest({ ...policy, network: true } as never)).toThrow(/network/);
    expect(() => windowsMxcRequest({ ...policy, env: { ...policy.env, LOCALAPPDATA: "C:\\Users\\fixture" } })).toThrow(/private-environment/);
  });
  it("只接受原生 base-container，不回退到修改宿主 ACL 的旧实现", () => {
    expect(() => requireWindowsMxcCapabilities(probe())).not.toThrow();
    for (const tier of [undefined, "appcontainer-bfs", "appcontainer-dacl"] as const) expect(() => requireWindowsMxcCapabilities({ ...probe(), tier })).toThrow();
    expect(() => requireWindowsMxcCapabilities({ ...probe(), needsDaclAugmentation: true })).toThrow();
    expect(() => requireWindowsMxcCapabilities({ ...probe(), error: "synthetic incompatible OS" })).toThrow();
  });
  it("缺失 deny-path 或任一 UI 隔离能力时拒绝", () => {
    const value = probe(); value.probes.baseContainerSupportsDenyPaths = false; expect(() => requireWindowsMxcCapabilities(value)).toThrow();
    for (const key of Object.keys(probe().probes.uiCapabilities) as (keyof ProbeOutput["probes"]["uiCapabilities"])[]) {
      const value = probe(); value.probes.uiCapabilities[key] = false; expect(() => requireWindowsMxcCapabilities(value)).toThrow(/ui-capabilities/);
    }
  });
  it("拒绝原因不透传 SDK message、details、stack 或未知 code", () => {
    expect(safeWindowsMxcError({ code: "backend_unavailable", message: "synthetic-secret", details: { env: "synthetic-secret" }, stack: "synthetic-secret" })).toBe("mxc-backend_unavailable");
    expect(safeWindowsMxcError({ code: "contains-secret", message: "synthetic-secret" })).toBe("mxc-execution-failed");
    expect(safeWindowsMxcError(new Error("mxc-ui-capabilities-unavailable"))).toBe("mxc-ui-capabilities-unavailable");
    expect(safeWindowsMxcError(new Error("mxc-synthetic-secret"))).toBe("mxc-execution-failed");
  });
});
