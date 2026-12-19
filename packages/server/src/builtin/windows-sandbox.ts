// SPDX-License-Identifier: GPL-3.0-or-later
// Only builtin uses this launcher. Model credentials stay in the platform process.
import { createHash } from "node:crypto";
import { access } from "node:fs/promises";
import path from "node:path";
import type { ManagedChild, RuntimeSandboxStatus } from "@opendots/contracts";
import { isRecord, type ToolHostConfig } from "@opendots/builtin-toolhost/protocol";
import { validateHostEnvironment } from "../agents/host-environment.ts";
import { resolveCommand } from "../process/resolve.ts";
import { ApprovalBinder } from "./approvals.ts";
import { ToolHostClient, ToolHostRpcError } from "./client.ts";
import { collectProtectedPaths, ensureBuiltinAgentDirs, resolveToolHostEntry } from "./env.ts";
import { BuiltinHostLaunchError, ManagedToolHost, type LaunchManagedToolHostInput, type ManagedToolHostDeps } from "./host-manager.ts";
import {
  cleanupWindowsSandbox, createWindowsSandboxProvider, parseWindowsSandboxHandshake, revalidateWindowsSandboxPolicy,
  stageWindowsRuntime, windowsSandboxArgv, writeWindowsSandboxPolicy,
  resolveWindowsMxcFiles,
  probeWindowsSandbox,
  type WrittenWindowsSandboxPolicy,
} from "./windows-native.ts";
import { createWindowsTemporaryBase, prepareWindowsWorkspace } from "./windows-workspace.ts";

function unavailable(reason: string): BuiltinHostLaunchError {
  const status: RuntimeSandboxStatus = { mode: "windows_mxc", available: false, reason };
  return new BuiltinHostLaunchError("unprobed_sandbox", reason, status);
}

/** Source TS must never be loaded with platform modules or dependencies inside the sandbox. */
export async function windowsToolHostBundle(entry: string): Promise<string> {
  const bundle = /\.mjs$/i.test(entry) ? entry : path.resolve(path.dirname(entry), "..", "dist", "builtin-toolhost.mjs");
  try { await access(bundle); } catch {
    throw unavailable("Windows 内置沙箱缺少独立工具宿主，请先构建 @opendots/builtin-toolhost 或修复安装");
  }
  return bundle;
}

/** The first native ready frame precedes untrusted execution. Later stderr is never proof of cleanup. */
function nativeHandshake(child: ManagedChild, policy: WrittenWindowsSandboxPolicy, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    let buffer = "";
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error); else resolve();
    };
    const timer = setTimeout(() => finish(unavailable("Windows MXC 身份握手超时，拒绝执行")), timeoutMs);
    child.onStderr(chunk => {
      if (settled) return;
      buffer += chunk;
      if (buffer.length > 64 * 1024) { finish(unavailable("Windows 沙箱握手输出超限")); return; }
      for (;;) {
        const newline = buffer.indexOf("\n");
        if (newline < 0) break;
        const line = buffer.slice(0, newline).replace(/\r$/, "");
        buffer = buffer.slice(newline + 1);
        const frame = parseWindowsSandboxHandshake(line);
        if (frame?.kind === "error") { finish(unavailable(`Windows 沙箱拒绝启动：${frame.reason}`)); return; }
        if (frame?.kind === "ready") {
          finish(frame.policyHash === policy.policyHash && frame.profileName === policy.profileName
            ? undefined : unavailable("Windows 沙箱身份与当前策略不符"));
          return;
        }
      }
    });
    void child.exited.then(() => finish(unavailable("Windows 沙箱在身份确认前退出")), error => finish(new Error(String(error))));
  });
}

export async function launchWindowsManagedToolHost(deps: ManagedToolHostDeps, input: LaunchManagedToolHostInput): Promise<ManagedToolHost> {
  try { return await launchWindowsToolHost(deps, input); }
  catch (error) {
    if (error instanceof BuiltinHostLaunchError) throw error;
    throw new BuiltinHostLaunchError("init_failed", `Windows 内置沙箱准备失败：${String(error)}`, { mode: "windows_mxc", available: false, reason: String(error) });
  }
}

async function launchWindowsToolHost(deps: ManagedToolHostDeps, input: LaunchManagedToolHostInput): Promise<ManagedToolHost> {
  if (input.preset === "full_access") throw unavailable("Windows 内置 Agent 沙箱不提供完全访问，拒绝放宽权限");
  if (input.network) throw unavailable("Windows 内置 Agent 沙箱当前仅支持离线，拒绝联网或无沙箱降级");
  const hostEnv = deps.hostEnv ?? process.env;
  const hostGeneration = input.hostEnvironmentGeneration;
  let hostEnvironment: { dirs: Awaited<ReturnType<typeof validateHostEnvironment>>; generation: number } | null = null;
  if (input.hostWorkRoot) {
    if (hostEnv.OPENDOTS_BUILTIN_HOST_PREVIEW !== "1" || !hostGeneration || input.allowUnconfinedFallback) {
      throw unavailable("Windows 内置电脑任务需要启用预览并提供受管环境代数");
    }
    const dirs = await validateHostEnvironment(deps.paths.dataDir, input.agentId, hostGeneration);
    if (input.root !== dirs.cwd || input.tmpDir !== dirs.tmpDir || input.outputDir !== dirs.outputDir || input.hostWorkRoot !== path.dirname(dirs.agentRoot)) {
      throw unavailable("Windows 内置电脑任务目录不属于当前受管环境");
    }
    hostEnvironment = { dirs, generation: hostGeneration };
  }
  const hostDirs = hostEnvironment?.dirs;
  const sourceNode = deps.nodePath ?? deps.layout?.nodeExe ?? process.execPath;
  const entry = await windowsToolHostBundle(resolveToolHostEntry({ layout: deps.layout, override: deps.entryPath }));
  if (!deps.odjobPath) throw unavailable("Windows 内置 Agent 缺少受管命令进程树启动器");
  const odjob = await deps.odjobPath();
  // A stored runtime status is advisory. Recheck the accepted native boundary,
  // protected paths, toolchain and offline enforcement before every launch.
  const actual = await probeWindowsSandbox({
    dataDir: deps.paths.dataDir, nodePath: sourceNode, entryPath: entry,
    helperPath: deps.layout?.builtinSandboxExe ?? undefined,
    odjobPath: odjob,
    brokerPath: deps.layout?.builtinSandboxBroker ?? undefined,
    sdkEntry: deps.layout?.builtinSandboxSdk ?? undefined,
    sdkManifestPath: deps.layout?.builtinSandboxSdkManifest ?? undefined, hostEnv,
    hostPreview: !!hostEnvironment,
  });
  if (!actual.available) throw unavailable(actual.reason ?? "Windows MXC 实际边界验证失败，拒绝启动");
  const hostPath = Object.entries(hostEnv).find(([name]) => name.toUpperCase() === "PATH")?.[1] ?? "";
  const gitOptions = hostEnvironment ? {} : {
    initializeGit: { executable: resolveCommand("git", { env: { PATH: hostPath }, cwd: deps.paths.dataDir, platform: "win32" }) },
  };
  // Keep platform bookkeeping under agents, but use an identity-bound short
  // scratch base: PSEC appends its own package suffix to the private TEMP path.
  const originalDirs = hostDirs ? { root: hostDirs.cwd, tmpDir: hostDirs.tmpDir, outputDir: hostDirs.outputDir }
    : await ensureBuiltinAgentDirs({ root: input.root, paths: deps.paths, agentId: input.agentId });
  const protectedPaths = await collectProtectedPaths({
    paths: deps.paths, home: deps.home, codexHome: deps.codexHome, claudeConfigDirs: deps.claudeConfigDirs,
    env: hostEnv, platform: "win32", root: originalDirs.root, tmpDir: originalDirs.tmpDir,
    hostWorkRoot: input.hostWorkRoot,
    nodePath: sourceNode, entryPath: entry, installDir: deps.layout?.installDir, appDir: deps.layout?.appDir,
    extraDenyRead: deps.extraDenyRead, extraDenyWrite: deps.extraDenyWrite,
    warn: (message, metadata) => deps.logger?.warn(message, metadata),
  });
  const privateBase = await createWindowsTemporaryBase();
  const workspace = await prepareWindowsWorkspace({
    sourceRoot: hostDirs?.root ?? originalDirs.root, privateBase: privateBase.path,
    privateBaseIdentity: privateBase.identity, cleanupPrivateBase: true, preset: input.preset,
    denyRead: protectedPaths.policyDenyRead, denyWrite: protectedPaths.policyDenyWrite,
    ...(hostEnvironment ? { hostEnvironment: { agentId: input.agentId, generation: hostEnvironment.generation } } : gitOptions),
  }).catch(async error => {
    await privateBase.cleanupEmpty().catch(() => {});
    throw error;
  });
  let child: ManagedChild | undefined;
  let hostRef: ManagedToolHost | undefined;
  let recoveryHelper: string | undefined;
  let recoveryPolicy: WrittenWindowsSandboxPolicy | undefined;
  let handedOff = false;
  try {
    const mxcFiles = await resolveWindowsMxcFiles({
      brokerPath: deps.layout?.builtinSandboxBroker ?? undefined,
      sdkEntry: deps.layout?.builtinSandboxSdk ?? undefined,
      sdkManifestPath: deps.layout?.builtinSandboxSdkManifest ?? undefined,
    });
    const helper = await createWindowsSandboxProvider({ dataDir: deps.paths.dataDir, helperPath: deps.layout?.builtinSandboxExe ?? undefined, hostEnv })();
    recoveryHelper = helper;
    const runtime = await stageWindowsRuntime({ runtimeDir: workspace.runtimeDir, nodePath: sourceNode, entryPath: entry, odjobPath: odjob, hostEnv, stageGit: !hostDirs });
    const requestedEnv = { ...runtime.env, HOME: workspace.tmpDir, USERPROFILE: workspace.tmpDir, TEMP: workspace.tmpDir, TMP: workspace.tmpDir, TMPDIR: workspace.tmpDir };
    const policy = await writeWindowsSandboxPolicy({
      controlDir: workspace.controlDir, sandboxRoot: workspace.sandboxRoot, workspace: workspace.root,
      tmpDir: workspace.tmpDir, runtimeDir: workspace.runtimeDir, executable: runtime.nodePath,
      args: ["--no-warnings", "--preserve-symlinks-main", "--preserve-symlinks", runtime.entryPath], env: requestedEnv, runtimeFiles: runtime.runtimeFiles,
      readOnly: input.preset === "read_only", network: false,
      ...mxcFiles, sourceRoot: hostDirs?.root ?? originalDirs.root,
      denyRead: [...protectedPaths.policyDenyRead, deps.paths.dataDir, deps.home, workspace.controlDir],
      denyWrite: [...protectedPaths.policyDenyWrite, deps.paths.dataDir, deps.home, hostDirs?.root ?? originalDirs.root, workspace.controlDir],
    });
    const env = { ...policy.policy.env };
    recoveryPolicy = policy;
    await revalidateWindowsSandboxPolicy(policy);
    const [file, ...args] = windowsSandboxArgv(helper, policy);
    // The trusted launcher receives no platform credentials either.
    child = await deps.processes.spawn({
      machine: { kind: "local" }, owner: { kind: "agent", id: input.agentId },
      agentId: input.agentId, generation: input.generation, command: file, args,
      cwd: workspace.root, env: { SYSTEMROOT: env.SYSTEMROOT!, WINDIR: env.WINDIR!, TEMP: workspace.controlDir, TMP: workspace.controlDir },
      // A core process.exited event releases workspace locks. The trusted
      // writeback and cleanup must finish before ProcessManager publishes it.
      beforeExit: async exit => { await hostRef?.beforeProcessExit(exit); },
    });
    const launched = child;
    await nativeHandshake(launched, policy, input.probeTimeoutMs ?? 30_000);
    const client = new ToolHostClient(launched, {
      onStderr: input.onStderr,
      onCleanupFailed: error => { void hostRef?.escalateTerminate("stop"); input.onCleanupFailed?.(error); },
      onProtocolError: error => { void hostRef?.escalateTerminate("stop"); input.onProtocolError?.(error); },
    });
    const dirs = { root: workspace.root, tmpDir: workspace.tmpDir, outputDir: path.join(workspace.tmpDir, "output") };
    const config: ToolHostConfig = {
      ...dirs, preset: input.preset, network: false, sandboxed: true,
      privateWindowsPaths: true,
      // Original protected files were excluded at staging. Private-path tools accept only root/tmp;
      // Native policy keeps runtime/control unwritable even for arbitrary commands.
      denyRead: [], denyWrite: [], env,
      commandTimeoutMs: input.commandTimeoutMs ?? 600_000, maxOutputBytes: input.maxOutputBytes ?? 8 * 1024 * 1024,
      odjobPath: runtime.odjobPath!,
    };
    await client.initialize(config, { timeoutMs: input.initializeTimeoutMs ?? 30_000 });
    const policyDigest = createHash("sha256").update(`${policy.policyHash}\0${workspace.policyDigest}`).digest("hex");
    hostRef = new ManagedToolHost({
      agentId: input.agentId, generation: input.generation, preset: input.preset, network: false,
      sandboxed: true, effectiveNetwork: false,
      sandboxStatus: { mode: "windows_mxc", available: true, reason: null }, fallbackReason: null,
      dirs, processes: deps.processes, child: launched, client, approvals: deps.approvals ?? new ApprovalBinder(),
      shutdownTimeoutMs: input.shutdownTimeoutMs ?? 10_000, exitGraceMs: input.exitGraceMs ?? 5_000, logger: deps.logger,
      hooks: {
        policyDigest,
        afterTool: async (tool, result) => {
          const mutates = tool === "write" || tool === "edit" || tool === "patch" || tool === "run";
          if (!mutates || (!hostDirs && input.preset === "read_only")) return;
          try {
            // Failed or cancelled commands can leave incomplete artifacts. Keep the private copy without publishing it.
            let outputName: string | null = null;
            if (hostDirs && tool === "run") {
              if (!isRecord(result) || result.reason !== "completed" || result.exitCode !== 0 || result.treeCleaned !== true) {
                throw new Error("命令没有成功完成，保留私有工作副本且不发布本次改动");
              }
              if (typeof result.outputFile !== "string") throw new Error("命令结果缺少受管输出文件");
              outputName = path.win32.relative(dirs.outputDir, result.outputFile);
              if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.log$/.test(outputName)) throw new Error("命令结果输出路径不属于本次电脑任务");
            }
            const publishOutput = outputName && input.preset !== "read_only" ? outputName : undefined;
            await workspace.reconcile(undefined, publishOutput);
            if (outputName && hostDirs && input.preset !== "read_only" && isRecord(result)) {
              result.persistedOutputFile = path.win32.join(hostDirs.outputDir, outputName);
            }
          } catch (error) {
            throw new ToolHostRpcError(-32000, "workspace_conflict", `沙箱改动回写失败，已停止本代并保留工作副本 ${workspace.root}：${String(error)}`);
          }
        },
        cleanup: async (exit, preserve) => {
          // stderr from untrusted commands cannot establish that a native profile was removed.
          if (exit.code !== 0) await cleanupWindowsSandbox(helper, policy, hostEnv);
          if (!preserve) await workspace.cleanup();
        },
      },
    });
    handedOff = true;
    return hostRef;
  } catch (error) {
    if (child) {
      await deps.processes.terminate(child.processId, "stop").catch(() => {});
      await child.exited;
      // Recover only after ProcessManager has confirmed the entire tree is gone.
      // Preserve staged changes and the control record for diagnosis of a failed initialization.
      if (recoveryHelper && recoveryPolicy) {
        try { await cleanupWindowsSandbox(recoveryHelper, recoveryPolicy, hostEnv); }
        catch (cleanupError) {
          deps.logger?.warn("Windows 内置沙箱初始化后的身份清理失败，保留恢复记录", { controlDir: workspace.controlDir, error: String(cleanupError) });
        }
      }
      deps.logger?.warn("Windows 内置沙箱初始化失败，保留工作副本与恢复记录", { controlDir: workspace.controlDir });
    } else if (!handedOff) await workspace.cleanup();
    if (error instanceof BuiltinHostLaunchError) throw error;
    throw new BuiltinHostLaunchError("init_failed", `Windows 内置沙箱启动失败：${String(error)}`, { mode: "windows_mxc", available: false, reason: String(error) });
  }
}
