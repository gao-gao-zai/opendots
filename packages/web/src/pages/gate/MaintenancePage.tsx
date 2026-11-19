// SPDX-License-Identifier: GPL-3.0-or-later
// 维护中页（m5-spec 10.3、10.4、10.8、11.2）：关口是 maintenance 时整页显示。两种情况：
// - 正在搬数据目录：每秒查 GET /data-dir（关口不挡它），显示从哪到哪、进度条、阶段，停下、复制、核对时能取消
//   （进度条和设置里搬家对话框的是同一个，settings/DataDirSettings.tsx 的 RelocationProgress）；
// - 没在搬：解锁、确认搬家以后正在接着启动。
// 搬完（或者没搬成）服务在同一个进程、同一个端口重启，中间有几秒连不上：用最后一次拿到的进度说"正在用新位置重启"，接着每秒重试；
// 连上以后关口变回 open，gate.ts 的 useGateReopen 整个网页重新拉（自动重连，不用刷新页面）。
import type { ActiveRelocation, DataDirView } from "../../api/dataDir.ts";
import { useDataDir } from "../../api/dataDir.ts";
import { BrandMark } from "../../components/icons.tsx";
import { Card } from "../../components/Layout.tsx";
import { RelocationProgress } from "../settings/DataDirSettings.tsx";

export type MaintenanceState =
  | { kind: "relocating"; r: ActiveRelocation }
  | { kind: "restarting"; failed: boolean; to: string }
  | { kind: "starting" }
  | { kind: "offline" };

/**
 * 维护中页显示什么。view 是最后一次拿到的 GET /data-dir（连不上的时候还留着），error 是最近一次的错误。
 * 连不上时：之前看到正在搬，就是服务正在重启（搬完了用新位置，没搬成在原地）；之前没在搬，就只说连不上、正在重试。
 */
export function maintenanceState(view: DataDirView | undefined, error: unknown): MaintenanceState {
  const r = view?.relocation?.active ? view.relocation : null;
  if (error) {
    if (r) return { kind: "restarting", failed: r.phase === "failed", to: r.phase === "failed" ? r.from : r.to };
    return { kind: "offline" };
  }
  if (r) return { kind: "relocating", r };
  return { kind: "starting" };
}

export const maintenanceText = {
  relocating: "正在搬数据目录",
  restarting: "正在重启",
  starting: "OpenDots 正在启动",
  startingBody: "解锁或者确认之后，Dot、Agent 和定时任务正在接着启动，马上就好。",
  offline: "连不上 OpenDots 服务，每秒重试一次。",
  reconnect: "连上后这个页面会自动刷新，不用关掉它。",
} as const;

export function restartingText(s: { failed: boolean; to: string }): string {
  return s.failed ? `没搬成，正在原来的位置 ${s.to} 重启。` : `已经搬到 ${s.to}，正在用新位置重启。`;
}

export function MaintenanceView({ state }: { state: MaintenanceState }) {
  const title =
    state.kind === "relocating" ? maintenanceText.relocating : state.kind === "restarting" ? maintenanceText.restarting : maintenanceText.starting;
  return (
    <div className="gate">
      <Card className="maintenance-card">
        <h1>
          <BrandMark />
          {title}
        </h1>
        {state.kind === "relocating" && (
          <>
            <p>Dot、Agent 和定时任务都停下了，搬完接着跑。</p>
            <RelocationProgress r={state.r} />
          </>
        )}
        {state.kind === "restarting" && (
          <>
            <p className="maintenance-wait" role="status">
              <span className="st st-run" aria-hidden="true" />
              {restartingText(state)}
            </p>
            <p className="small muted">{maintenanceText.reconnect}</p>
          </>
        )}
        {state.kind === "starting" && (
          <>
            <p className="maintenance-wait" role="status">
              <span className="st st-run" aria-hidden="true" />
              {maintenanceText.startingBody}
            </p>
            <p className="small muted">{maintenanceText.reconnect}</p>
          </>
        )}
        {state.kind === "offline" && (
          <>
            <p className="maintenance-wait" role="status">
              <span className="st st-wait" aria-hidden="true" />
              {maintenanceText.offline}
            </p>
            <p className="small muted">{maintenanceText.reconnect}</p>
          </>
        )}
      </Card>
    </div>
  );
}

export function MaintenancePage() {
  const dd = useDataDir({ poll: true });
  // 连不上时查询会先重试几次才报 error；failureReason 第一次失败就有，成功后清掉
  return <MaintenanceView state={maintenanceState(dd.data, dd.failureReason ?? dd.error)} />;
}
