// SPDX-License-Identifier: GPL-3.0-or-later
// 维护中页（m5-spec 10.3、10.4、10.8、11.2）：关口是 maintenance 时整页显示。两种情况：
// - 正在搬数据目录：每秒查 GET /data-dir（关口不挡它），显示从哪到哪、进度条、阶段，停下、复制、核对时能取消
//   （进度条和设置里搬家对话框的是同一个，settings/DataDirSettings.tsx 的 RelocationProgress）；
// - 没在搬：OpenDots 正在启动（接着做上次停下的事）。
// 搬完（或者没搬成）服务在同一个进程、同一个端口重启，中间有几秒连不上。连不上时按最后一次看到的阶段说（审查 F-01）：
// - 切换、重启阶段：已经搬到新位置，正在用新位置重启；没搬成（failed）：正在原地重启；
// - 出了收拾不了的意外（exiting）：OpenDots 已经退出，要你重新启动它；
// - 别的阶段（停下、复制、核对、放主密钥）：只说和服务断开了、搬家还没完成，数据还在原来的位置；
// 连不上超过 30 秒再补一句：一直连不上的话 OpenDots 可能已经退出了，重新启动它。
// 连上以后关口变回 open，gate.ts 的 useGateReopen 整个网页重新拉（自动重连，不用刷新页面）。
import { useState } from "react";
import type { ActiveRelocation, DataDirView } from "../../api/dataDir.ts";
import { useDataDir } from "../../api/dataDir.ts";
import { BrandMark } from "../../components/icons.tsx";
import { Card } from "../../components/Layout.tsx";
import { PHASE_TEXT } from "../settings/dataDir.ts";
import { RelocationProgress } from "../settings/DataDirSettings.tsx";

export type MaintenanceState =
  | { kind: "relocating"; r: ActiveRelocation }
  | { kind: "restarting"; failed: boolean; to: string }
  /** 搬家还没完成就断开了（停下、复制、核对、放主密钥的阶段）：数据还在 from。 */
  | { kind: "disconnected"; from: string; phase: ActiveRelocation["phase"] }
  /** 出了收拾不了的意外，服务退出了（或者正在退出）：不会自己重启。 */
  | { kind: "exited"; error: string | null }
  | { kind: "starting" }
  | { kind: "offline" };

/** 连不上多久以后补一句"可能已经退出了"。 */
export const LONG_OFFLINE_MS = 30_000;

/**
 * 维护中页显示什么。view 是最后一次拿到的 GET /data-dir（连不上的时候还留着），error 是最近一次的错误。
 * 连不上时按最后一次看到的阶段说：只有切换、重启阶段才算已经搬到新位置；没搬成的在原地重启；别的阶段只说断开了、还没搬完。
 */
export function maintenanceState(view: DataDirView | undefined, error: unknown): MaintenanceState {
  const r = view?.relocation?.active ? view.relocation : null;
  if (r?.phase === "exiting") return { kind: "exited", error: r.error };
  if (error) {
    if (!r) return { kind: "offline" };
    if (r.phase === "failed") return { kind: "restarting", failed: true, to: r.from };
    if (r.phase === "switching" || r.phase === "restarting") return { kind: "restarting", failed: false, to: r.to };
    return { kind: "disconnected", from: r.from, phase: r.phase };
  }
  if (r) return { kind: "relocating", r };
  return { kind: "starting" };
}

export const maintenanceText = {
  relocating: "正在搬数据目录",
  restarting: "正在重启",
  disconnected: "和服务断开了",
  exited: "OpenDots 已经退出",
  starting: "OpenDots 正在启动",
  offlineTitle: "连不上 OpenDots",
  quiescing: "正在停下 Dot、Agent 和定时任务。在跑的 Agent 记为“已中断”，搬完后 Dot 会收到通知，由它决定让哪些接着做；Dot 和定时任务搬完接着跑。",
  stopped: "Dot、Agent 和定时任务都停下了。在跑的 Agent 记为“已中断”，搬完后 Dot 会收到通知，由它决定让哪些接着做；Dot 和定时任务搬完接着跑。",
  startingBody: "OpenDots 正在启动，接着做上次停下的事，马上就好。",
  offline: "连不上 OpenDots 服务，每秒重试一次。如果你关掉了 OpenDots，重新启动它。",
  reconnect: "连上后这个页面会自动刷新，不用关掉它。",
  longOffline: "一直连不上的话，OpenDots 可能已经退出了：重新启动它。",
  longOfflineMoving: "一直连不上的话，OpenDots 可能已经退出了：重新启动它，启动时会按搬家记录补完或撤回。",
} as const;

export function restartingText(s: { failed: boolean; to: string }): string {
  return s.failed ? `没搬成，正在原来的位置 ${s.to} 重启。` : `已经搬到 ${s.to}，正在用新位置重启。`;
}

/** 搬家还没完成就断开了。 */
export function disconnectedText(s: { from: string; phase: ActiveRelocation["phase"] }): string {
  return `和服务断开了，搬家还没完成（最后看到的是"${PHASE_TEXT[s.phase]}"）：数据还在原来的位置 ${s.from}。OpenDots 重启后会撤回这次搬家，接着用原来的位置。`;
}

export function exitedText(error: string | null): string {
  return `搬家出了收拾不了的意外${error ? `（${error}）` : ""}，OpenDots 已经退出，不会自己重启。重新启动它：启动时会按搬家记录补完或撤回。`;
}

function titleOf(state: MaintenanceState): string {
  switch (state.kind) {
    case "relocating":
      return maintenanceText.relocating;
    case "restarting":
      return maintenanceText.restarting;
    case "disconnected":
      return maintenanceText.disconnected;
    case "exited":
      return maintenanceText.exited;
    case "starting":
      return maintenanceText.starting;
    case "offline":
      return maintenanceText.offlineTitle;
  }
}

/** 等着的一行：圆点加文字。 */
function Waiting({ dot, text }: { dot: "run" | "wait" | "err"; text: string }) {
  return (
    <p className="maintenance-wait" role="status">
      <span className={`st st-${dot}`} aria-hidden="true" />
      {text}
    </p>
  );
}

export function MaintenanceView({ state, longOffline = false }: { state: MaintenanceState; longOffline?: boolean }) {
  const moving = state.kind === "restarting" || state.kind === "disconnected";
  return (
    <div className="gate">
      <Card className="maintenance-card">
        <h1>
          <BrandMark />
          {titleOf(state)}
        </h1>
        {state.kind === "relocating" && (
          <>
            <p>{state.r.phase === "quiescing" ? maintenanceText.quiescing : maintenanceText.stopped}</p>
            <RelocationProgress r={state.r} />
          </>
        )}
        {state.kind === "restarting" && <Waiting dot="run" text={restartingText(state)} />}
        {state.kind === "disconnected" && <Waiting dot="wait" text={disconnectedText(state)} />}
        {state.kind === "exited" && <Waiting dot="err" text={exitedText(state.error)} />}
        {state.kind === "starting" && <Waiting dot="run" text={maintenanceText.startingBody} />}
        {state.kind === "offline" && <Waiting dot="wait" text={maintenanceText.offline} />}
        {longOffline && state.kind !== "exited" && <p className="notice">{moving ? maintenanceText.longOfflineMoving : maintenanceText.longOffline}</p>}
        {state.kind !== "relocating" && <p className="small muted">{maintenanceText.reconnect}</p>}
      </Card>
    </div>
  );
}

export function MaintenancePage() {
  const dd = useDataDir({ poll: true });
  const [mountedAt] = useState(() => Date.now());
  // 连不上时查询会先重试几次才报 error；failureReason 第一次失败就有，成功后清掉
  const error = dd.failureReason ?? dd.error;
  // 每秒重试一次，每次失败都会重画：按最后一次连上的时间（没连上过按打开这一页的时间）算连不上多久了
  const lastOk = dd.dataUpdatedAt || mountedAt;
  const longOffline = !!error && Date.now() - lastOk > LONG_OFFLINE_MS;
  return <MaintenanceView state={maintenanceState(dd.data, error)} longOffline={longOffline} />;
}
