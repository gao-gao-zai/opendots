// SPDX-License-Identifier: GPL-3.0-or-later
// Trusted builtin-only process. Never forward SDK diagnostics or inherited host environment.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { finished } from "node:stream/promises";
import type { ContainerRequest, ProbeOutput } from "@microsoft/mxc-sdk/v1";
import { windowsJoin } from "../process/quote.ts";
import type { WindowsSandboxPolicy } from "./windows-native.ts";

const UI_REQUIREMENTS = ["canBlockClipboardRead", "canBlockClipboardWrite", "canBlockInputInjection", "canBlockInputMethodChanges", "canBlockExternalUiObjects", "canBlockGlobalUiNamespace", "canBlockDesktopSwitching", "canBlockLogoffOrShutdown", "canBlockSystemParameterChanges", "canBlockDisplaySettingsChanges"] as const;

/** A successful advisory probe never substitutes for the actual spawn checks. */
export function requireWindowsMxcCapabilities(probe: ProbeOutput): void {
  if (probe.error || probe.tier !== "base-container" || probe.needsDaclAugmentation !== false || !probe.probes.baseContainerApiPresent || !probe.probes.baseContainerSupportsDenyPaths) {
    throw new Error("mxc-native-capabilities-unavailable");
  }
  if (UI_REQUIREMENTS.some(key => probe.probes.uiCapabilities[key] !== true)) throw new Error("mxc-ui-capabilities-unavailable");
}

/** Whitelisted request; no arbitrary SDK options, fallback backend or proxy can enter it. */
export function windowsMxcRequest(policy: Readonly<WindowsSandboxPolicy>): ContainerRequest {
  if (policy.version !== 2 || policy.sdkVersion !== "1.2.0" || policy.network !== false) throw new Error("mxc-policy-version-or-network-refused");
  const sys = policy.env.SYSTEMROOT;
  if (!sys || !/^[a-z]:\\/i.test(sys)) throw new Error("mxc-system-root-missing");
  for (const key of ["HOME", "USERPROFILE", "TEMP", "TMP", "TMPDIR", "LOCALAPPDATA", "APPDATA"]) if (policy.env[key] !== policy.tmpDir) throw new Error("mxc-private-environment-required");
  const readonlyPaths = [policy.runtimeDir, sys, ...(policy.readOnly ? [policy.workspace] : [])];
  return {
    containment: { type: "processcontainer", config: { ui: { isolation: "container", desktopSystemControl: false, systemSettings: "none", ime: false } } },
    command: windowsJoin([policy.executable, ...policy.args]), containerName: policy.profileName,
    workingDirectory: policy.workspace, environment: { ...policy.env }, inheritDefaultEnvironment: false,
    filesystem: { readonlyPaths, readwritePaths: [policy.tmpDir, ...(!policy.readOnly ? [policy.workspace] : [])], deniedPaths: [...new Set([...policy.denyRead, ...policy.denyWrite])] },
    network: { egress: { default: "deny" }, ingress: { default: "deny", hostLoopback: "deny" } },
    // PowerShell needs Win32k; other UI permissions remain denied explicitly.
    ui: { disable: false, clipboard: "none", allowInputInjection: false },
    timeoutMs: policy.limits.timeoutMs,
  };
}

/** SDK error messages/details can contain command lines, paths and environment values. */
export function safeWindowsMxcError(error: unknown): string {
  const codes = new Set(["malformed_request", "unsupported_containment", "unsupported_phase", "backend_unavailable", "policy_validation", "backend_error"]);
  const internal = new Set(["mxc-native-capabilities-unavailable", "mxc-ui-capabilities-unavailable", "mxc-policy-version-or-network-refused", "mxc-system-root-missing", "mxc-private-environment-required", "mxc-invalid-launch", "mxc-policy-hash-mismatch", "mxc-workload-identity-unavailable", "mxc-output-cleanup-failed"]);
  const code = error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : "";
  if (codes.has(code)) return `mxc-${code}`;
  if (error instanceof Error && internal.has(error.message)) return error.message;
  return "mxc-execution-failed";
}

export async function runWindowsMxcBroker(policyPath: string, expectedHash: string): Promise<number> {
  if (process.platform !== "win32" || !/^[a-f0-9]{64}$/.test(expectedHash)) throw new Error("mxc-invalid-launch");
  const bytes = await readFile(policyPath);
  if (bytes.length > 4 * 1024 * 1024 || createHash("sha256").update(bytes).digest("hex") !== expectedHash) throw new Error("mxc-policy-hash-mismatch");
  const policy = JSON.parse(bytes.toString("utf8")) as WindowsSandboxPolicy;
  const request = windowsMxcRequest(policy);
  const sdk = await import(pathToFileURL(policy.sdkEntry).href) as typeof import("@microsoft/mxc-sdk/v1");
  const probe = sdk.probe(request);
  requireWindowsMxcCapabilities(probe);
  const workload = await sdk.spawn(request);
  if (!Number.isSafeInteger(workload.id) || workload.id <= 0 || workload.id > 0xffffffff || !workload.standardInput || !workload.standardOutput || !workload.standardError) { workload.kill(); workload.dispose(); throw new Error("mxc-workload-identity-unavailable"); }
  // Both workload pipes are still unconsumed. This trusted frame is always first.
  process.stderr.write(`ODSANDBOX1 ready ${expectedHash} ${workload.id} ${policy.profileName} 2\n`);
  let result: Awaited<ReturnType<typeof workload.wait>>;
  try {
    process.stdin.pipe(workload.standardInput!);
    workload.standardOutput!.pipe(process.stdout, { end: false });
    workload.standardError!.pipe(process.stderr, { end: false });
    const outputDone = Promise.all([finished(workload.standardOutput!, { cleanup: true }), finished(workload.standardError!, { cleanup: true })]);
    void outputDone.catch(() => {});
    result = await workload.wait();
    let timer: NodeJS.Timeout | undefined;
    try { await Promise.race([outputDone, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("mxc-output-cleanup-failed")), 5000); })]); }
    finally { clearTimeout(timer); }
    // SDK wait/free is not proof of Job-empty. The native resource wrapper and
    // outer ProcessManager finish the entire generation before releasing locks.
    return result.timedOut ? 124 : result.exitCode;
  } finally {
    process.stdin.unpipe(); process.stdin.pause();
    workload.kill(); workload.dispose();
  }
}

export async function windowsMxcBrokerMain(argv: readonly string[]): Promise<number> {
  if (argv.length !== 3 || argv[0] !== "--policy") {
    process.stderr.write("ODSANDBOX1 error mxc-invalid-launch\n"); return 200;
  } else {
    try { return await runWindowsMxcBroker(argv[1]!, argv[2]!); }
    catch (error) { process.stderr.write(`ODSANDBOX1 error ${safeWindowsMxcError(error)}\n`); return 200; }
  }
}
