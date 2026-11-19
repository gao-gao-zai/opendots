// SPDX-License-Identifier: GPL-3.0-or-later
// 确认搬家页（m5-spec 10.6）：库里记的数据目录和现在的不一样，原来的目录还在、里面又没有指向这里的 MOVED-TO.json，
// 这份可能是复制来的。启动停在 confirm_move 关口（HTTP 起来，命令都不收），整页问你：
// - "这是搬家，以后只用这里"：POST /data-dir/confirm-move {moved:true}，服务在原来的目录里写 MOVED-TO.json，接着启动
//   （口令模式接着是解锁卡片；接着启动时是维护中页；都由 gate.ts 每秒查 GET /system 换页）；
// - "不是，退出 OpenDots"：{moved:false}，服务什么都不改、退出；页面写明已经退出，不再重拉。
// 服务端回 409（code 不是 invalid_state）时，表示原来的目录上还有 OpenDots 在跑，现在不能认作搬家：照实写出来，说下一步怎么做。
// 页面写出"这里"是哪个目录、是怎么选中的（GET /data-dir 的 path、source）；退出那一项和退出后的页面按来源写具体怎么用回原来那份；
// "这是搬家"那一项写明原来目录里的工作区副本会停用（10.5 第 4 点，.git 改名）（审查 F-06）。
import { useState } from "react";
import { ApiRequestError } from "../../api/client.ts";
import { useConfirmMove, useDataDir } from "../../api/dataDir.ts";
import type { DataDirSource } from "../../api/dataDir.ts";
import { Button } from "../../components/Button.tsx";
import { BrandMark } from "../../components/icons.tsx";
import { Card } from "../../components/Layout.tsx";
import { ErrorBox } from "../../components/ui.tsx";
import { sourceText } from "../settings/dataDir.ts";
import { serviceExited } from "./gate.ts";

export const confirmMoveText = {
  title: "这个数据目录可能是复制来的",
  move: "这是搬家，以后只用这里",
  exit: "不是，退出 OpenDots",
  moving: "正在确认……",
  exiting: "正在退出……",
  moved: "已确认是搬家，正在接着启动……这个页面会自动换成 OpenDots。",
  exited: "OpenDots 已退出，这个数据目录什么都没改。可以关掉这个页面了。",
} as const;

/** 现在用的数据目录和它的来源。 */
export interface HereDir {
  path: string;
  source: DataDirSource;
}

/** "现在用的是 <路径>（来源：…）"。 */
export function hereText(here: HereDir): string {
  return `现在用的是 ${here.path}（来源：${sourceText(here.source).label}）。`;
}

/**
 * 要接着用原来那份，具体怎么做（按现在的数据目录是怎么选中的）。环境变量 OPENDOTS_DATA_DIR 最优先（m5-spec 10.1），
 * 所以三种来源都是用它指回原来的目录；照原样再启动还会停在这一页。
 */
export function exitSteps(source: DataDirSource | null, from: string | null): string {
  const x = from ? ` ${from}` : "原来的目录";
  const how =
    source === "env"
      ? `把环境变量 OPENDOTS_DATA_DIR 改成${x}，再启动 OpenDots`
      : source === "pointer"
        ? `启动时把环境变量 OPENDOTS_DATA_DIR 设成${x}（它比网页搬家时记下的位置优先）`
        : `启动时把环境变量 OPENDOTS_DATA_DIR 设成${x}`;
  return `要接着用原来那份：${how}。照原样再启动的话，还会停在这一页。`;
}

/** 退出那一项的说明。 */
export function exitHint(source: DataDirSource | null, from: string | null): string {
  return `什么都不改，OpenDots 退出。${exitSteps(source, from)}`;
}

export function confirmMoveBody(from: string | null): string {
  return from
    ? `这个数据目录是从 ${from} 复制来的，${from} 还在。两份同时用会互相破坏工作区。`
    : "这个数据目录可能是从别的目录复制来的，原来的目录还在。两份同时用会互相破坏工作区。";
}

export function moveHint(from: string | null): string {
  const x = from ? ` ${from} ` : "原来的目录";
  return `在${x}里留一个标记，OpenDots 以后不在那里启动；${x}里各个工作区的副本会停用（.git 改名，免得有人在那里跑 git 改坏这里的工作区），${x}里的数据停在现在这一刻。然后在这里接着启动。`;
}

/**
 * 确认时的错误怎么说。409 分两种：invalid_state 是已经不用确认了（别的标签页确认过）；别的 409 是原来的目录上还有 OpenDots
 * 在跑。都不是时返回 null（照服务端的说法显示）。
 */
export function confirmMoveErrorText(error: unknown, from: string | null): string | null {
  if (!(error instanceof ApiRequestError) || error.status !== 409) return null;
  if (error.code === "invalid_state") return "已经不用确认了（可能在别的标签页确认过），正在刷新。";
  const where = from ?? "原来的目录";
  return `${where} 上还有 OpenDots 在跑，现在不能认作搬家。先把那边的 OpenDots 停掉，再点一次“${confirmMoveText.move}”；如果那边才是你要接着用的，就点“${confirmMoveText.exit}”。`;
}

export type ConfirmMoveOutcome = "moved" | "exited" | null;

/** 页面本身（状态从外面给，测试直接渲染）。 */
export function ConfirmMoveView({
  from,
  here = null,
  pending,
  outcome,
  error,
  onMove,
  onExit,
}: {
  from: string | null;
  /** 现在用的数据目录（GET /data-dir 还没读到为 null）。 */
  here?: HereDir | null;
  pending: "move" | "exit" | null;
  outcome: ConfirmMoveOutcome;
  error: unknown;
  onMove: () => void;
  onExit: () => void;
}) {
  const friendly = confirmMoveErrorText(error, from);
  const busy = pending !== null || outcome !== null;
  return (
    <div className="gate">
      <Card className="confirm-move-card">
        <h1>
          <BrandMark />
          {outcome === "exited" ? "OpenDots 已退出" : confirmMoveText.title}
        </h1>
        {outcome === "exited" ? (
          <>
            <p>{confirmMoveText.exited}</p>
            <p>{exitSteps(here?.source ?? null, from)}</p>
          </>
        ) : outcome === "moved" ? (
          <p className="unlock-ok">{confirmMoveText.moved}</p>
        ) : (
          <>
            <p>{confirmMoveBody(from)}</p>
            {here && <p>{hereText(here)}</p>}
            <p className="small muted">OpenDots 停在这里等你选，Dot、Agent 和定时任务都还没开始跑。</p>
            <div className="confirm-move-choices">
              <div className="confirm-move-choice">
                <Button variant="primary" disabled={busy} onClick={onMove}>
                  {pending === "move" ? confirmMoveText.moving : confirmMoveText.move}
                </Button>
                <span className="small muted">{moveHint(from)}</span>
              </div>
              <div className="confirm-move-choice">
                <Button disabled={busy} onClick={onExit}>
                  {pending === "exit" ? confirmMoveText.exiting : confirmMoveText.exit}
                </Button>
                <span className="small muted">{exitHint(here?.source ?? null, from)}</span>
              </div>
            </div>
            {friendly ? (
              <div className="notice danger" role="alert">
                <p>{friendly}</p>
                {error instanceof Error && error.message && <p className="small">服务端说：{error.message}</p>}
              </div>
            ) : (
              <ErrorBox error={error} />
            )}
          </>
        )}
      </Card>
    </div>
  );
}

export function ConfirmMovePage() {
  const dd = useDataDir();
  const confirm = useConfirmMove();
  const [outcome, setOutcome] = useState<ConfirmMoveOutcome>(null);
  const from = dd.data?.confirmMove?.from ?? null;
  const here = dd.data ? { path: dd.data.path, source: dd.data.source } : null;
  const choose = (moved: boolean) =>
    confirm.mutate(moved, {
      onSuccess: (r) => {
        if (r.moved) {
          setOutcome("moved");
        } else {
          serviceExited.set(true);
          setOutcome("exited");
        }
      },
      // 选了退出、回应还没到连接就断了：服务已经在退出，当作退出了
      onError: (e) => {
        if (!moved && e instanceof ApiRequestError && e.status === 0) {
          serviceExited.set(true);
          setOutcome("exited");
        }
      },
    });
  return (
    <ConfirmMoveView
      from={from}
      here={here}
      pending={confirm.isPending ? (confirm.variables ? "move" : "exit") : null}
      outcome={outcome}
      error={confirm.error}
      onMove={() => choose(true)}
      onExit={() => choose(false)}
    />
  );
}
