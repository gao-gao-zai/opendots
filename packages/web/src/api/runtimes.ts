// SPDX-License-Identifier: GPL-3.0-or-later
// 外部智能体条目（m4-spec 11.1）：读条目、读官方 ACP 注册表、加改删、重新检测、安装。
// 条目的快照由事件流（runtime.updated、runtime.deleted）改缓存，见 cacheUpdates.ts；GET /system 的 runtimes 跟着一起改。
// 安装是异步的：命令只是排上，结果只在内存里（GET /runtimes/:id/install），没有事件，装的时候轮询它。
import { useCallback, useEffect, useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import type { AgentRuntime, DotToolCheck } from "@opendots/contracts";
import { ApiRequestError } from "./client.ts";
import type { ApiClient } from "./client.ts";
import type { CommandSpec, InputOf } from "./commands.ts";
import { qk } from "./keys.ts";
import type { ListPage } from "./keys.ts";
import { useServices } from "./services.ts";

const e = encodeURIComponent;

/** 官方 ACP 注册表的一个智能体（服务端 runtimes/acp-registry.ts 的 AcpRegistryEntry，contracts 里没有）。 */
export interface AcpRegistryEntry {
  id: string;
  name: string;
  version: string;
  description: string;
  repository: string | null;
  website: string | null;
  authors: string[];
  license: string;
  licenseUrl: string | null;
  icon: string | null;
  distribution: {
    npx?: { package: string; args?: string[]; env?: Record<string, string> };
    uvx?: { package: string; args?: string[]; env?: Record<string, string> };
    binary?: Record<string, { archive: string; sha256?: string | null; cmd: string; args?: string[]; env?: Record<string, string> }>;
  };
}

/** 最近一次安装的结果（服务端 effects/runtimes.ts 的 RuntimeInstallOutcome）。 */
export interface RuntimeInstallLast {
  ok: boolean;
  message: string | null;
  /** 注册表的二进制包没有 sha256：要你确认一次，再带 confirmNoChecksum 重新安装（D-271）。 */
  needsChecksumConfirm: boolean;
  finishedAt: string;
}

export interface RuntimeInstallInfo {
  runtimeId: string;
  last: RuntimeInstallLast | null;
}

export function useRuntimes() {
  const { api } = useServices();
  return useQuery({ queryKey: qk.runtimes(), queryFn: () => api.get<ListPage<AgentRuntime>>("/runtimes") });
}

/** 大脑会自己带进 Dot 上下文的用户级说明文件（服务端 http/runtimes.ts，m5-spec 2.16，D-314）。 */
export interface RuntimeUserInstructions {
  runtimeId: string;
  /** Codex 条目：CODEX_HOME 里生效的 AGENTS.override.md 或 AGENTS.md；别的条目、没有文件的为 null。 */
  userInstructions: { path: string; file: string } | null;
}

/** Dot 表单选了 Codex 条目时拉（文件随时会改：不缓存太久，切回窗口时重拉）。 */
export function useRuntimeUserInstructions(runtimeId: string | null) {
  const { api } = useServices();
  return useQuery({
    queryKey: qk.runtimeUserInstructions(runtimeId ?? ""),
    queryFn: () => api.get<RuntimeUserInstructions>(`/runtimes/${e(runtimeId ?? "")}/user-instructions`),
    enabled: !!runtimeId,
    staleTime: 10_000,
    refetchOnWindowFocus: true,
    retry: false,
  });
}

/** 只在打开"从注册表添加"时拉（m4-spec 4.7）；服务端缓存 10 分钟，这边也不重复拉。 */
export function useAcpRegistry(enabled: boolean) {
  const { api } = useServices();
  return useQuery({
    queryKey: qk.acpRegistry(),
    queryFn: () => api.get<ListPage<AcpRegistryEntry>>("/acp-registry"),
    enabled,
    staleTime: 10 * 60_000,
    retry: false,
  });
}

export const runtimeCommands = {
  create: (b: InputOf<"runtime.create">): CommandSpec => ({ method: "POST", path: "/runtimes", body: b }),
  update: (runtimeId: string, b: Omit<InputOf<"runtime.update">, "runtimeId">): CommandSpec => ({
    method: "PATCH",
    path: `/runtimes/${e(runtimeId)}`,
    body: b,
  }),
  remove: (runtimeId: string): CommandSpec => ({ method: "DELETE", path: `/runtimes/${e(runtimeId)}` }),
  probe: (runtimeId: string): CommandSpec => ({ method: "POST", path: `/runtimes/${e(runtimeId)}/probe`, body: {} }),
  install: (runtimeId: string, confirmNoChecksum: boolean): CommandSpec => ({
    method: "POST",
    path: `/runtimes/${e(runtimeId)}/install`,
    body: { confirmNoChecksum } satisfies Omit<InputOf<"runtime.install">, "runtimeId">,
  }),
};

// ---------- 重新核对 Codex 的自带工具（m5-spec 3.3） ----------

/** POST /runtimes/:id/dot-tool-check 的响应（服务端 http/runtimes.ts）：存下的结论，有不过的就是不过的那一份。 */
export interface DotToolRecheckResult {
  runtimeId: string;
  dotToolCheck: DotToolCheck;
}

/** 不是命令（不带 commandId）：服务端按各个 Codex 大脑的 Dot 用的模型重跑核对，等核对完才回。 */
export const runtimeCalls = {
  dotToolRecheck: (api: ApiClient, runtimeId: string) => api.post<DotToolRecheckResult>(`/runtimes/${e(runtimeId)}/dot-tool-check`),
};

/** "重新核对"：结论同时随 runtime.updated 进缓存；回来以后条目列表和 /system 再重拉一次，免得漏了事件。 */
export function useDotToolRecheck(runtimeId: string) {
  const { api, queryClient } = useServices();
  return useMutation<DotToolRecheckResult, Error, void>({
    mutationFn: () => runtimeCalls.dotToolRecheck(api, runtimeId),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: qk.runtimes() });
      void queryClient.invalidateQueries({ queryKey: qk.system() });
    },
  });
}

// ---------- 安装 ----------

export type InstallPhase =
  | { kind: "idle" }
  | { kind: "running" }
  /** 没有 sha256，等你确认。 */
  | { kind: "confirm"; message: string | null }
  | { kind: "failed"; message: string }
  | { kind: "done"; message: string | null };

/**
 * 轮询到的结果算不算这一次的：比的是 finishedAt 有没有变（服务端时钟和浏览器的不一定对得上，不拿本地时间比）。
 * 还没有新结果返回 null。
 */
export function installOutcome(prevFinishedAt: string | null, last: RuntimeInstallLast | null): InstallPhase | null {
  if (!last || last.finishedAt === prevFinishedAt) return null;
  if (last.ok) return { kind: "done", message: last.message };
  if (last.needsChecksumConfirm) return { kind: "confirm", message: last.message };
  return { kind: "failed", message: last.message ?? "安装失败" };
}

const POLL_MS = 1500;
/** npm 装大包、下载二进制可能要很久；等这么久还没结果就不等了（安装本身不受影响）。 */
const POLL_GIVE_UP_MS = 30 * 60_000;

function errorText(err: unknown): string {
  if (err instanceof ApiRequestError || err instanceof Error) return err.message;
  return String(err);
}

/**
 * 点"安装"：先记下上一次结果的 finishedAt，发 runtime.install，然后每 1.5 秒读一次 GET /runtimes/:id/install，
 * 直到出现新的结果。要确认校验和的，phase 变成 confirm，你确认后 start(true) 重新发。页面关掉就不再轮询。
 */
export function useRuntimeInstall(runtimeId: string) {
  const { api } = useServices();
  const [phase, setPhase] = useState<InstallPhase>({ kind: "idle" });
  const alive = useRef(true);
  const timer = useRef<number | null>(null);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      if (timer.current !== null) window.clearTimeout(timer.current);
    };
  }, []);

  const read = useCallback(
    async () => (await api.get<RuntimeInstallInfo>(`/runtimes/${e(runtimeId)}/install`)).last,
    [api, runtimeId],
  );

  const start = useCallback(
    async (confirmNoChecksum = false) => {
      setPhase({ kind: "running" });
      let prev: string | null;
      try {
        prev = (await read())?.finishedAt ?? null;
        const s = runtimeCommands.install(runtimeId, confirmNoChecksum);
        await api.command(s.method, s.path, s.body);
      } catch (err) {
        if (alive.current) setPhase({ kind: "failed", message: errorText(err) });
        return;
      }
      const deadline = Date.now() + POLL_GIVE_UP_MS;
      const poll = async () => {
        timer.current = null;
        if (!alive.current) return;
        let next: InstallPhase | null = null;
        try {
          next = installOutcome(prev, await read());
        } catch {
          // 读失败（断线）就下一轮再读
        }
        if (!alive.current) return;
        if (next) setPhase(next);
        else if (Date.now() > deadline) setPhase({ kind: "failed", message: "等了 30 分钟还没装完，不再等了。装好后点“重新检测”" });
        else timer.current = window.setTimeout(() => void poll(), POLL_MS);
      };
      timer.current = window.setTimeout(() => void poll(), POLL_MS);
    },
    [api, read, runtimeId],
  );

  const dismiss = useCallback(() => setPhase({ kind: "idle" }), []);
  return { phase, start, dismiss };
}
