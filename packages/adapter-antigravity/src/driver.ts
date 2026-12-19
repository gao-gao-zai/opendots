// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdir, writeFile } from "node:fs/promises";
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

export function createAntigravityDriver(
  deps: AntigravityDriverDeps,
): AgentDriver & { probeOutcome(): Promise<RuntimeProbeOutcome> } {
  const logger = deps.logger ?? silentAdapterLogger;
  const timers = deps.timers ?? { setTimeout, clearTimeout };
  const openTimeoutMs = deps.openTimeoutMs ?? 120_000;
  const runtime = deps.runtime;
  const capabilities = runtime.status.capabilities ?? antigravityCapabilities();

  async function openSession(input: OpenSessionInput): Promise<AgentSession> {
    const plan = planAntigravityLaunch(runtime, input, {
      baseEnv: deps.baseEnv,
      tmpRoot: deps.tmpRoot ?? tmpdir(),
      exists: deps.exists,
    });

    await mkdir(plan.cwd, { recursive: true });
    await mkdir(plan.homeDir, { recursive: true });
    await mkdir(dirname(plan.settingsFile), { recursive: true });
    await mkdir(plan.env.APPDATA!, { recursive: true });
    await mkdir(plan.env.LOCALAPPDATA!, { recursive: true });
    await mkdir(plan.env.TMPDIR!, { recursive: true });
    await writeFile(plan.settingsFile, plan.settingsContent, { encoding: "utf8", mode: 0o600 });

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
        input,
        checkReport: deps.checkReport ?? ((s) => checkReportServer(s)),
      });
      opening.catch(() => {});
      exited.catch(() => {});
      await Promise.race([opening, timeout, exited]);
      return session;
    } catch (e) {
      try {
        child.closeStdin();
      } catch {
        // 进程可能已退出
      }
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
