// SPDX-License-Identifier: GPL-3.0-or-later
// Codex 沙箱的就绪检查（m1-spec 4.4，D-165）：`windowsSandbox/readiness` 只当参考，真正的检查是
// 用 `codex sandbox -P opendots_check_<随机>`（和项目检查同一份权限配置、同一份拒绝列表，D-166）在一个临时 git 仓库里
// 跑一条探测命令，确认：能写工作区、写不了 `.git`、读不到拒绝读取的文件、断网时连不上网络。
// 探测命令按平台写（Windows 用 PowerShell，其他平台用 sh），函数本身与平台无关，在 Linux 上用真的 codex sandbox 测。
// 生产环境只在 Windows 上跑（选择 mxc 还是 elevated，D-164）。
// Windows 上另跑一个一行的 .ps1（WIN-01）：组策略强制了 Restricted、AllSigned 的机器上，检查命令里的 npm、npx 这类 .ps1 shim
// 会被拦下（-ExecutionPolicy Bypass 盖不过组策略）。这一项不算不通过（沙箱本身没问题，别的命令照样能跑），只在结论里提醒。
import { existsSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import type { AddressInfo, Socket } from "node:net";
import path from "node:path";
import type { ProcessManager, WindowsSandboxMode } from "@opendots/contracts";
import type { Git } from "../git/git.ts";
import { ensureDir, removeDir } from "../runtime/tmp.ts";
import { runSandboxed } from "./sandbox.ts";
import { PROBE_GIT_FILE, PROBE_WS_FILE, parseProbePs1, ps1BlockedNote, probeVerdict, sandboxProbeCommand } from "./sandbox-probe-cmd.ts";

export {
  PROBE_CHECKS,
  PROBE_MARK,
  PROBE_PS1_MARK,
  parseProbeOutput,
  parseProbePs1,
  probeVerdict,
  ps1BlockedNote,
  sandboxProbeCommand,
  type ProbeCheck,
  type ProbeCommandInput,
  type ProbeObservation,
} from "./sandbox-probe-cmd.ts";

export type WindowsSandboxImpl = "mxc" | "elevated";

export interface SandboxProbeOutcome {
  ok: boolean;
  /** 没通过的原因；通过时为 null。 */
  message: string | null;
  /** 通过了、但有要你知道的（Windows 上 .ps1 被执行策略拦下，WIN-01）。没有时不带这一项。 */
  note?: string;
}

export interface SandboxProbeInput {
  platform: NodeJS.Platform;
  /** Windows 上的实现（加 `-c windows.sandbox="<实现>"`）；其他平台为 null。 */
  impl: WindowsSandboxImpl | null;
  processes: ProcessManager;
  git: Git;
  /** 临时工作区放在这里（跑之前清空，跑完删掉）。 */
  workDir: string;
  /** 和 Agent、项目检查完全相同的拒绝列表（D-166）。 */
  denyRead: readonly string[];
  /** 拒绝列表里一个真实存在的文件（比如主密钥文件）。 */
  deniedFile: string;
  outputFile: string;
  codexBinary?: string;
  codexHome?: string | null;
  hostEnv?: Readonly<Record<string, string | undefined>>;
  /** 默认 60 秒（elevated 每条命令要几秒，第一次用一个目录可能更久）。 */
  timeoutMs?: number;
  signal?: AbortSignal;
  /** 测试用：联网跑一次，确认能发现"断网没生效"。 */
  network?: boolean;
  node?: string;
}

async function listen(): Promise<{ port: number; connections: () => number; close: () => Promise<void> }> {
  let count = 0;
  const sockets = new Set<Socket>();
  const server = createServer((c) => {
    count++;
    sockets.add(c);
    c.on("error", () => undefined);
    c.on("close", () => sockets.delete(c));
    c.end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  return {
    port: (server.address() as AddressInfo).port,
    connections: () => count,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}

/** 跑一次就绪检查。 */
export async function probeSandbox(input: SandboxProbeInput): Promise<SandboxProbeOutcome> {
  const label = input.impl ?? "沙箱";
  const fail = (why: string): SandboxProbeOutcome => ({ ok: false, message: `${label} 的就绪检查没通过：${why}` });
  if (!existsSync(input.deniedFile)) return fail(`用来检查拒绝读取的文件不存在：${input.deniedFile}`);
  if (!input.denyRead.includes(input.deniedFile)) return fail(`${input.deniedFile} 不在拒绝读取列表里`);
  const ws = path.join(input.workDir, "ws");
  await removeDir(input.workDir);
  await ensureDir(ws);
  const net = await listen();
  try {
    await input.git.repo(ws).run(["init", "-q"]);
    // 工作区里放一个已有的文件，和真实的工作区一样。
    writeFileSync(path.join(ws, "README.md"), "probe\n");
    let r;
    try {
      r = await runSandboxed({
        cwd: ws,
        commandLine: sandboxProbeCommand(input.platform, { deniedFile: input.deniedFile, port: net.port, node: input.node ?? process.execPath }),
        preset: "workspace_write",
        network: input.network ?? false,
        denyRead: input.denyRead,
        timeoutMs: input.timeoutMs ?? 60_000,
        processes: input.processes,
        owner: { kind: "check_run", id: `sandbox_probe:${input.impl ?? "default"}` },
        agentId: null,
        outputFile: input.outputFile,
        platform: input.platform,
        ...(input.impl ? { extraConfig: [`windows.sandbox="${input.impl}"`] } : {}),
        ...(input.codexBinary ? { codexBinary: input.codexBinary } : {}),
        ...(input.codexHome !== undefined ? { codexHome: input.codexHome } : {}),
        ...(input.hostEnv ? { hostEnv: input.hostEnv } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
      });
    } catch (e) {
      return fail(`启动 codex sandbox 失败：${(e as Error).message}`);
    }
    if (r.status === "timed_out") return fail("超时");
    if (r.status === "cancelled") return fail("被取消");
    // 不只信命令自己的输出，磁盘和端口上再核对一遍（probeVerdict）。
    const why = probeVerdict({
      outputTail: r.outputTail,
      exitCode: r.exitCode,
      workspaceFileExists: existsSync(path.join(ws, PROBE_WS_FILE)),
      gitFileExists: existsSync(path.join(ws, ".git", PROBE_GIT_FILE)),
      connections: net.connections(),
    });
    if (why !== null) return fail(why);
    const ps1 = input.platform === "win32" ? parseProbePs1(r.outputTail) : null;
    return ps1 ? { ok: true, message: null, note: ps1BlockedNote(ps1.policy) } : { ok: true, message: null };
  } finally {
    await net.close();
    await removeDir(input.workDir).catch(() => undefined);
  }
}

export interface WindowsSandboxSelection {
  effective: WindowsSandboxImpl | null;
  probeOk: boolean;
  probeMessage: string | null;
  /** 这次读到的 elevated 的 readiness（没读就没有这项）。 */
  elevatedReadiness?: string | null;
}

/** 用 elevated 跑 `codex sandbox` 之前要做的两件事（D-164 第 4 点、D-166）。 */
export interface ElevatedPreflight {
  /** elevated 的 `windowsSandbox/readiness`；读不到时抛错。 */
  readiness: () => Promise<string | null>;
  /** 把拒绝读取列表里不存在的文件先建好（docs/spikes/windows.md 4.1）；建不了时抛错。 */
  prepare: () => void | Promise<void>;
}

/**
 * 按设置选实现（D-164）：指定了 mxc 或 elevated 就只检查它；auto 先检查 mxc，通过就用它，
 * 否则检查 elevated，都不通过就不选（不派需要沙箱的 Agent，D-165）。
 * elevated 没就绪时 Codex 跑起来会自己去初始化、弹 UAC，所以先读 readiness，不是 ready 就不跑它的就绪检查，
 * 只提示你在网页上点"初始化 Windows 沙箱"；跑之前还要先建好拒绝读取的文件。
 */
export async function selectWindowsSandbox(
  mode: WindowsSandboxMode,
  probe: (impl: WindowsSandboxImpl) => Promise<SandboxProbeOutcome>,
  elevated: ElevatedPreflight,
): Promise<WindowsSandboxSelection> {
  const tryOne = async (impl: WindowsSandboxImpl): Promise<SandboxProbeOutcome> => {
    try {
      return await probe(impl);
    } catch (e) {
      return { ok: false, message: `${impl} 的就绪检查出错：${(e as Error).message}` };
    }
  };
  let elevatedReadiness: string | null | undefined;
  const tryElevated = async (): Promise<SandboxProbeOutcome> => {
    try {
      elevatedReadiness = await elevated.readiness();
    } catch (e) {
      elevatedReadiness = null;
      return { ok: false, message: `${(e as Error).message}。没有跑 elevated 的就绪检查（免得 Codex 自己弹出管理员授权）` };
    }
    if (elevatedReadiness !== "ready") {
      return { ok: false, message: `elevated 还没初始化（readiness 是 ${elevatedReadiness ?? "未知"}），没有跑它的就绪检查；点"初始化 Windows 沙箱"` };
    }
    try {
      await elevated.prepare();
    } catch (e) {
      return { ok: false, message: `elevated 的就绪检查没通过：${(e as Error).message}` };
    }
    return tryOne("elevated");
  };
  const withReadiness = (sel: WindowsSandboxSelection): WindowsSandboxSelection =>
    elevatedReadiness !== undefined ? { ...sel, elevatedReadiness } : sel;
  if (mode !== "auto") {
    const r = mode === "elevated" ? await tryElevated() : await tryOne(mode);
    return withReadiness(r.ok ? { effective: mode, probeOk: true, probeMessage: r.note ?? null } : { effective: null, probeOk: false, probeMessage: r.message });
  }
  const mxc = await tryOne("mxc");
  if (mxc.ok) return { effective: "mxc", probeOk: true, probeMessage: mxc.note ?? null };
  const el = await tryElevated();
  if (el.ok) {
    const fallback = `mxc 不可用，改用 elevated（${mxc.message}）`;
    return withReadiness({ effective: "elevated", probeOk: true, probeMessage: el.note ? `${fallback}\n${el.note}` : fallback });
  }
  return withReadiness({
    effective: null,
    probeOk: false,
    probeMessage: `mxc 和 elevated 都没通过就绪检查，需要沙箱的 Agent 和项目检查都不能运行。elevated 没初始化的话，点"初始化 Windows 沙箱"。\n${mxc.message}\n${el.message}`,
  });
}
