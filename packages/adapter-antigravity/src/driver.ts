// SPDX-License-Identifier: GPL-3.0-or-later
import { randomUUID } from "node:crypto";
import { lstat, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { tmpdir } from "node:os";
import {
  antigravityCapabilities,
  type AgentDriver,
  type AgentRuntime,
  type AgentSession,
  type DriverProbe,
  type OpenSessionInput,
  type ProcessManager,
} from "@opendots/contracts";
import {
  checkReportServer,
  silentAdapterLogger,
  type AdapterLogger,
  type ProbeSpawn,
  type ReportCheck,
  type RuntimeProbeOutcome,
} from "@opendots/adapter-acp";
import { AntigravityOpenError } from "./errors.ts";
import { planAntigravityLaunch } from "./launch.ts";
import { probeAntigravityRuntime, type SandboxTestResult } from "./probe.ts";
import { AntigravitySession, describeAntigravityOpenError } from "./session.ts";

export interface AntigravityDriverDeps {
  processes: ProcessManager;
  runtime: AgentRuntime;
  logger?: AdapterLogger;
  timers?: { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout };
  tmpRoot?: string;
  baseEnv?: NodeJS.ProcessEnv;
  probeEnv?: Record<string, string>;
  probeSpawn?: ProbeSpawn;
  openTimeoutMs?: number;
  probeTimeoutMs?: number;
  checkReport?: (spec: OpenSessionInput["mcpServers"][number]) => Promise<ReportCheck>;
  exists?: (p: string) => boolean;
  execVersion?: (command: string, env: Record<string, string>, cwd: string) => Promise<{ version: string | null; stderr: string }>;
  runSandboxSelfTest?: (ctx: { command: string; tmpDir: string; env: Record<string, string>; cwd: string }) => Promise<SandboxTestResult>;
}

async function ensureRealDirectory(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const stat = await lstat(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new AntigravityOpenError(`Antigravity 状态目录必须是常规目录：${dir}`);
  }
}

export function createAntigravityDriver(
  deps: AntigravityDriverDeps,
): AgentDriver & { probeOutcome(): Promise<RuntimeProbeOutcome> } {
  const logger = deps.logger ?? silentAdapterLogger;
  const timers = deps.timers ?? { setTimeout, clearTimeout };
  const openTimeoutMs = deps.openTimeoutMs ?? 120_000;
  const runtime = deps.runtime;
  const capabilities = antigravityCapabilities();

  async function openSession(input: OpenSessionInput): Promise<AgentSession> {
    if (!runtime.enabled || runtime.machineId !== null || input.executionKind === "host") {
      throw new AntigravityOpenError("Antigravity 仅支持已启用的本机项目 Agent");
    }
    const plan = planAntigravityLaunch(runtime, input, {
      baseEnv: deps.baseEnv,
      tmpRoot: deps.tmpRoot ?? tmpdir(),
      exists: deps.exists,
    });

    await mkdir(plan.cwd, { recursive: true });
    if (plan.customStateParent) await ensureRealDirectory(dirname(plan.stateRoot));
    await ensureRealDirectory(plan.stateRoot);
    await ensureRealDirectory(plan.homeDir);
    await ensureRealDirectory(plan.geminiDir);
    await ensureRealDirectory(plan.cliDir);
    await ensureRealDirectory(dirname(plan.env.APPDATA!));
    await ensureRealDirectory(plan.env.APPDATA!);
    await ensureRealDirectory(plan.env.LOCALAPPDATA!);
    await mkdir(plan.env.TMPDIR!, { recursive: true });
    const pendingSettings = `${plan.settingsFile}.${randomUUID()}.tmp`;
    try {
      await writeFile(pendingSettings, plan.settingsContent, { encoding: "utf8", mode: 0o600, flag: "wx" });
      await rename(pendingSettings, plan.settingsFile);
    } finally {
      await rm(pendingSettings, { force: true });
    }

    const child = await deps.processes.spawn({
      machine: { kind: "local" },
      owner: { kind: "agent", id: input.agentId },
      agentId: input.agentId,
      generation: input.generation,
      command: plan.command,
      args: plan.args,
      cwd: plan.cwd,
      env: plan.env,
    });

    const session = new AntigravitySession({
      agentId: input.agentId,
      generation: input.generation,
      child,
      logger,
      sandboxActive: plan.sandboxActive,
      auth: plan.auth,
      timers,
      terminateAfterCancel: () => deps.processes.terminate(child.processId, "stop"),
    });

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = timers.setTimeout(
        () => reject(new AntigravityOpenError(`打开 Antigravity 会话超时（${openTimeoutMs} 毫秒）`, session.stderrText())),
        openTimeoutMs,
      );
    });
    const exited = child.exited.then(() =>
      Promise.reject(new AntigravityOpenError("Antigravity 进程提前退出", session.stderrText())),
    );

    try {
      const opening = session.open({
        input: { ...input, denyRead: [...input.denyRead, plan.customStateParent ? dirname(plan.stateRoot) : plan.stateRoot] },
        checkReport: deps.checkReport ?? ((s) => checkReportServer(s)),
      });
      opening.catch(() => {});
      exited.catch(() => {});
      await Promise.race([opening, timeout, exited]);
      return session;
    } catch (e) {
      await deps.processes.terminate(child.processId, "stop").catch(() => {});
      throw new AntigravityOpenError(describeAntigravityOpenError(e, session.stderrText()), session.stderrText());
    } finally {
      if (timer) timers.clearTimeout(timer);
    }
  }

  async function probeOutcome(): Promise<RuntimeProbeOutcome> {
    const res = await probeAntigravityRuntime({
      runtime,
      tmpRoot: deps.tmpRoot,
      logger,
      probeEnv: deps.probeEnv,
      probeSpawn: deps.probeSpawn,
      probeTimeoutMs: deps.probeTimeoutMs,
      execVersion: deps.execVersion,
      runSandboxSelfTest: deps.runSandboxSelfTest,
    });
    return res.outcome;
  }

  async function probe(): Promise<DriverProbe> {
    const res = await probeAntigravityRuntime({
      runtime,
      tmpRoot: deps.tmpRoot,
      logger,
      probeEnv: deps.probeEnv,
      probeSpawn: deps.probeSpawn,
      probeTimeoutMs: deps.probeTimeoutMs,
      execVersion: deps.execVersion,
      runSandboxSelfTest: deps.runSandboxSelfTest,
    });
    return res.probe;
  }

  return {
    kind: "antigravity",
    capabilities,
    probe,
    probeOutcome,
    openSession,
  };
}
