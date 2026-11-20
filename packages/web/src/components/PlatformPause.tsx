// SPDX-License-Identifier: GPL-3.0-or-later
// 全局暂停（m6-spec 4.7、10.2）：暂停着的时候每页顶上一条横幅，带"继续"；设置 → 常规里有"暂停所有工作"按钮，和托盘是同一个命令。
// 暂停的标记读 GET /system 的 paused（老的后台没有这一项，当作没暂停、也不给按钮）。platform.paused、platform.resumed 事件
// 由 api/cacheUpdates.ts 就地改它再重拉；命令成功后这里也马上改、再重拉一次（事件流断着的时候也对）；失败了（锁定时 423、
// 已经继续过了 409）照常显示服务端的说法，同时重拉一次，横幅不会停在旧的状态上。
// 只读模式（锁定后"先只看看"）下按钮照常置灰（lib/readOnly.ts），横幅放在只读的上下文里。
import { useEffect } from "react";
import type { QueryClient } from "@tanstack/react-query";
import type { CommandResponse, PlatformPause, SystemInfo } from "@opendots/contracts";
import { commands, useCommand } from "../api/commands.ts";
import { qk } from "../api/keys.ts";
import { useSystem } from "../api/queries.ts";
import { useServices } from "../api/services.ts";
import { Button } from "./Button.tsx";
import { ErrorBox } from "./ui.tsx";

/**
 * 暂停管什么、管不住什么（第 4.7 节"照实写"：Codex、dsh 的打断只结束这一轮，已经在跑的命令会跑完，可能还在改文件，
 * 第 14 节第 6 题）。
 */
const PAUSE_EFFECT = "Dot 不处理消息，排队的 Agent 和信息搜集不启动。Codex、dsh 已经在跑的命令会跑完，可能还在改文件。";

/**
 * 点下去马上会怎样（第 4.7 节第 2、3 点和"继续"那一条，core 的 handlers/platform.ts）：在一轮里的 Agent 走平台的打断，
 * 会话留着；正在跑的信息搜集停下；继续时被打断的不自动续跑、停下的不重跑，由 Dot 处理汇报时决定。
 */
const PAUSE_NOW = "正在跑的 Agent 这一轮会被打断（会话留着），正在跑的信息搜集会停下；继续以后它们不会自己接着跑：Dot 派的由 Dot 处理汇报时决定，你直接建的要你再发消息。";

export const pauseText = {
  /** 第 10.2 节的横幅（加上第 14 节第 6 题的"可能还在改文件"）。 */
  banner: `已暂停：${PAUSE_EFFECT}`,
  /** 常规页按钮旁的话（没暂停的时候）：先写点下去马上会怎样，再写横幅上的那句。 */
  before: `暂停后：${PAUSE_NOW}${PAUSE_EFFECT}`,
  /** 常规页暂停那一节的一条：停不下的命令怎么办（和 Agent 页"停止"确认框的说法一样，pages/agents/AgentDetail.tsx）。 */
  stopHint: "要马上停下这些命令，到 Agent 页对它点“停止”：会结束它的进程，这一轮做到一半的也停下。",
  section: "全局暂停",
  pause: "暂停所有工作",
  pausing: "正在暂停……",
  resume: "继续",
  resuming: "正在继续……",
} as const;

/** 现在暂停着没有：null 没暂停；undefined 不知道（还没拿到 GET /system，或者老的后台没有这一项）。 */
export function pauseOf(system: Pick<SystemInfo, "paused"> | undefined): PlatformPause | null | undefined {
  return system?.paused;
}

/** platform.pause 的结果里的标记（core 的 handlers/platform.ts：{paused, alreadyPaused, ...}）；认不出为 undefined。 */
export function pausedFromResult(res: CommandResponse): PlatformPause | undefined {
  const p = (res.result as { paused?: unknown } | undefined)?.paused;
  return p && typeof p === "object" && typeof (p as { since?: unknown }).since === "string" ? (p as PlatformPause) : undefined;
}

/**
 * 命令做完以后 GET /system 的 paused：给了值就先就地改（缓存里有才改；命令的回执在提交之后才回，这时服务端已经是这个状态），
 * 然后重拉一次（正在飞的旧请求被取消重发）。没给值（命令失败了）只重拉。
 */
export function refreshPause(queryClient: QueryClient, paused?: PlatformPause | null): void {
  if (paused !== undefined) {
    const old = queryClient.getQueryData<SystemInfo>(qk.system());
    if (old) queryClient.setQueryData<SystemInfo>(qk.system(), { ...old, paused });
  }
  void queryClient.invalidateQueries({ queryKey: qk.system() });
}

function useRefreshPause(): (paused?: PlatformPause | null) => void {
  const { queryClient } = useServices();
  return (paused) => refreshPause(queryClient, paused);
}

/** 暂停、继续两个命令。暂停的状态变了就清掉上一次的错误（比如"平台没有暂停"在横幅消失以后不再留着）。 */
export function usePlatformPauseCommands(paused: PlatformPause | null | undefined) {
  const refresh = useRefreshPause();
  const pause = useCommand(() => commands.platformPause(), { onSuccess: (res) => refresh(pausedFromResult(res)) });
  const resume = useCommand(() => commands.platformResume(), { onSuccess: () => refresh(null) });
  const { reset: resetPause } = pause;
  const { reset: resetResume } = resume;
  const state = paused === undefined ? "unknown" : paused === null ? "running" : "paused";
  useEffect(() => {
    resetPause();
    resetResume();
  }, [state, resetPause, resetResume]);
  return {
    pause,
    resume,
    runPause: () => pause.mutate(undefined, { onError: () => refresh() }),
    runResume: () => resume.mutate(undefined, { onError: () => refresh() }),
  };
}

/** 横幅本身（纯展示，测试直接渲染）。 */
export function PauseBannerView({ pending, error, onResume }: { pending: boolean; error: unknown; onResume: () => void }) {
  return (
    <div className="ro-banner pause-banner" role="status">
      <span className="st st-wait" aria-hidden="true" />
      <div className="ro-text">
        {pauseText.banner}
        {error ? <ErrorBox error={error} /> : null}
      </div>
      <Button size="sm" variant="primary" disabled={pending} onClick={onResume}>
        {pending ? pauseText.resuming : pauseText.resume}
      </Button>
    </div>
  );
}

/** 每页顶上的横幅：暂停着才有。 */
export function PlatformPauseBanner() {
  const system = useSystem();
  const paused = pauseOf(system.data);
  const { resume, runResume } = usePlatformPauseCommands(paused);
  if (!paused) return null;
  return <PauseBannerView pending={resume.isPending} error={resume.error} onResume={runResume} />;
}
