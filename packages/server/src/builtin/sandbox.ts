// SPDX-License-Identifier: GPL-3.0-or-later
// 内置轻量助手（D-358、D-360）：平台侧 bwrap 查找、沙箱启动计划构建、实际探测与显式降级策略。
import { constants } from "node:fs";
import { access, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  buildSandboxLaunch,
  probeSandboxLaunch,
  type SandboxLaunch,
} from "@opendots/builtin-toolhost/sandbox";
import type { ToolHostConfig } from "@opendots/builtin-toolhost/protocol";
import type { AgentPreset, RuntimeSandboxStatus } from "@opendots/contracts";

/**
 * D-360 派活批准判断：
 * - 有已验证系统沙箱且联网关着的只读/每步审批/工作区可写不用批；
 * - 有沙箱联网、没沙箱的任何档位、完全访问都要批。
 */
export function requiresDispatchApproval(input: { preset: AgentPreset; network: boolean; sandboxed: boolean }): boolean {
  if (!input.sandboxed) return true;
  if (input.preset === "full_access") return true;
  return input.network;
}

/** 仅在 Linux 查找绝对可执行 bwrap 路径；不自动安装。 */
export async function findBwrapPath(
  hostEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<string | undefined> {
  if (platform !== "linux") return undefined;
  const pathVal = hostEnv.PATH ?? hostEnv.Path ?? "";
  const dirs = [...pathVal.split(":").filter(Boolean), "/usr/bin", "/bin"];
  const seen = new Set<string>();
  for (const dir of dirs) {
    const candidate = path.posix.join(dir, "bwrap");
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // 继续尝试下一个目录
    }
  }
  return undefined;
}

export interface PrepareBuiltinLaunchInput {
  config: ToolHostConfig;
  nodePath: string;
  entryPath: string;
  hostEnv?: NodeJS.ProcessEnv;
  bwrapPath?: string | null;
  platform?: NodeJS.Platform;
  /** Linux 受管进程管理器占用 fd 3，默认使用 4 避开冲突；测试非受管场景可覆盖。 */
  firstExtraFd?: number;
  probeTimeoutMs?: number;
  /**
   * 当无法建立系统沙箱（非 Linux / 无 bwrap / bwrap 探测失败）时是否允许降级为无沙箱启动。
   * 若调用方是按“有沙箱”批出来的（allowUnconfinedFallback=false），绝不静默降级，必须返回 requiresReapproval。
   */
  allowUnconfinedFallback: boolean;
  /** 测试注入点：替换默认 build/probe 实现。 */
  buildLaunch?: typeof buildSandboxLaunch;
  probeLaunch?: typeof probeSandboxLaunch;
}

export type PrepareBuiltinLaunchResult =
  | {
      ok: true;
      launch: SandboxLaunch;
      sandboxed: boolean;
      effectiveNetwork: boolean;
      dispatchApprovalRequired: boolean;
      sandboxStatus: RuntimeSandboxStatus;
      fallbackReason: string | null;
    }
  | {
      ok: false;
      reason: string;
      requiresReapproval: boolean;
      sandboxStatus: RuntimeSandboxStatus;
    };

/**
 * 构造并显式探测工具宿主启动计划：
 * - 只有 probeSandboxLaunch 通过的计划才会返回 sandboxed=true；
 * - 探测失败或无 bwrap 时，仅在 allowUnconfinedFallback=true 时构造 mode="none" 的明确降级计划，
 *   否则拒绝静默放宽并要求调用方按无沙箱策略重新批准。
 */
export async function prepareBuiltinLaunch(input: PrepareBuiltinLaunchInput): Promise<PrepareBuiltinLaunchResult> {
  const platform = input.platform ?? process.platform;
  const firstExtraFd = input.firstExtraFd ?? (platform === "linux" ? 4 : 3);
  const build = input.buildLaunch ?? buildSandboxLaunch;
  const probe = input.probeLaunch ?? probeSandboxLaunch;
  const bwrapPath =
    input.bwrapPath === null
      ? undefined
      : input.bwrapPath ?? (await findBwrapPath(input.hostEnv ?? process.env, platform));

  const candidate = await build(input.config, {
    nodePath: input.nodePath,
    entryPath: input.entryPath,
    bwrapPath,
    platform,
    firstExtraFd,
  });

  if (candidate.mode === "bwrap") {
    const probed = await probe(candidate, { timeoutMs: input.probeTimeoutMs });
    if (probed.ok) {
      const sandboxStatus: RuntimeSandboxStatus = { mode: "bwrap", available: true, reason: null };
      return {
        ok: true,
        launch: probed.launch,
        sandboxed: true,
        effectiveNetwork: probed.launch.effectiveNetwork,
        dispatchApprovalRequired: requiresDispatchApproval({
          preset: input.config.preset,
          network: input.config.network,
          sandboxed: true,
        }),
        sandboxStatus,
        fallbackReason: null,
      };
    }

    const reason = probed.reason;
    const sandboxStatus: RuntimeSandboxStatus = { mode: "none", available: false, reason };
    if (!input.allowUnconfinedFallback) {
      return { ok: false, reason, requiresReapproval: true, sandboxStatus };
    }
    const unconfined = await build(input.config, {
      nodePath: input.nodePath,
      entryPath: input.entryPath,
      bwrapPath: undefined,
      platform,
      firstExtraFd,
    });
    return {
      ok: true,
      launch: unconfined,
      sandboxed: false,
      effectiveNetwork: true,
      dispatchApprovalRequired: true,
      sandboxStatus,
      fallbackReason: reason,
    };
  }

  // 非 Linux 或无 bwrap：candidate 已经是 mode="none"。
  const reason = candidate.reason ?? "没有可用的系统沙箱，命令按无系统沙箱策略审批";
  const sandboxStatus: RuntimeSandboxStatus = { mode: "none", available: false, reason };
  if (!input.allowUnconfinedFallback) {
    return { ok: false, reason, requiresReapproval: true, sandboxStatus };
  }
  return {
    ok: true,
    launch: candidate,
    sandboxed: false,
    effectiveNetwork: true,
    dispatchApprovalRequired: true,
    sandboxStatus,
    fallbackReason: reason,
  };
}

/**
 * 条目探测（runtime.probe）时使用的系统沙箱自检：不调用模型、不依赖具体工作区，在隔离临时目录里做一次真实 bwrap 探测。
 */
export async function probeBuiltinSandbox(opts: {
  nodePath: string;
  entryPath: string;
  hostEnv?: NodeJS.ProcessEnv;
  bwrapPath?: string | null;
  platform?: NodeJS.Platform;
  probeBaseDir?: string;
  timeoutMs?: number;
  /** Opt-in preview additionally verifies the managed Linux computer-task mount layout. */
  hostPreview?: boolean;
}): Promise<RuntimeSandboxStatus> {
  const platform = opts.platform ?? process.platform;
  if (platform !== "linux") {
    return {
      mode: "none",
      available: false,
      reason: `${platform} 没有系统沙箱，命令按档位逐条审批`,
    };
  }
  const bwrapPath =
    opts.bwrapPath === null
      ? undefined
      : opts.bwrapPath ?? (await findBwrapPath(opts.hostEnv ?? process.env, platform));
  if (!bwrapPath) {
    return {
      mode: "none",
      available: false,
      reason: "未检测到可执行 bwrap（bubblewrap），将按无系统沙箱策略逐条审批命令",
    };
  }

  const baseParent = opts.probeBaseDir ?? tmpdir();
  await mkdir(baseParent, { recursive: true });
  const base = await mkdtemp(path.join(baseParent, "opendots-bwrap-probe-"));
  try {
    const hostWorkRoot = opts.hostPreview ? path.join(base, "host-work") : undefined;
    const envRoot = hostWorkRoot ? path.join(hostWorkRoot, "000000000000", "env-1") : base;
    const root = path.join(envRoot, "work");
    const tmp = path.join(envRoot, "tmp");
    const output = path.join(hostWorkRoot ? envRoot : tmp, "output");
    const data = path.join(base, "protected");
    const secret = path.join(data, "secret");
    await mkdir(root, { recursive: true });
    await mkdir(tmp, { recursive: true });
    await mkdir(output, { recursive: true });
    await mkdir(data, { recursive: true });
    await writeFile(secret, "probe-secret", { mode: 0o600 });

    const candidate = await buildSandboxLaunch(
      {
        root,
        tmpDir: tmp,
        outputDir: output,
        ...(hostWorkRoot ? { hostWorkRoot } : {}),
        preset: hostWorkRoot ? "full_access" : "workspace_write",
        network: !!hostWorkRoot,
        sandboxed: false,
        denyRead: [secret],
        denyWrite: [data],
        env: { PATH: opts.hostEnv?.PATH ?? "/usr/bin:/bin" },
        commandTimeoutMs: 600_000,
        maxOutputBytes: 8 * 1024 * 1024,
      },
      {
        nodePath: opts.nodePath,
        entryPath: opts.entryPath,
        bwrapPath,
        platform,
        firstExtraFd: 4,
      },
    );
    if (candidate.mode !== "bwrap") {
      return { mode: "none", available: false, reason: candidate.reason ?? "bwrap 不可用" };
    }
    const res = await probeSandboxLaunch(candidate, { timeoutMs: opts.timeoutMs ?? 15_000 });
    return res.ok
      ? { mode: "bwrap", available: true, reason: null }
      : { mode: "none", available: false, reason: res.reason };
  } catch (err) {
    return {
      mode: "none",
      available: false,
      reason: `bwrap 探测失败：${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    await rm(base, { recursive: true, force: true }).catch(() => {});
  }
}
