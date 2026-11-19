// SPDX-License-Identifier: GPL-3.0-or-later
// 确认搬家页（m5-spec 10.6）：库里记的数据目录和现在的不一样，原来的目录还在、里面又没有指向这里的 MOVED-TO.json，
// 这份可能是复制来的。启动停在 confirm_move 关口（HTTP 起来，命令都不收），整页问你：
// - "这是搬家，以后只用这里"：POST /data-dir/confirm-move {moved:true}，服务在原来的目录里写 MOVED-TO.json，接着启动
//   （口令模式接着是解锁卡片；接着启动时是维护中页；都由 gate.ts 每秒查 GET /system 换页）；
// - "不是，退出 OpenDots"：{moved:false}，服务什么都不改、退出；页面写明已经退出，不再重拉。
// 服务端回 409（code 不是 invalid_state）时，表示原来的目录上还有 OpenDots 在跑，现在不能认作搬家：照实写出来，说下一步怎么做。
import { useState } from "react";
import { ApiRequestError } from "../../api/client.ts";
import { useConfirmMove, useDataDir } from "../../api/dataDir.ts";
import { Button } from "../../components/Button.tsx";
import { BrandMark } from "../../components/icons.tsx";
import { Card } from "../../components/Layout.tsx";
import { ErrorBox } from "../../components/ui.tsx";
import { serviceExited } from "./gate.ts";

export const confirmMoveText = {
  title: "这个数据目录可能是复制来的",
  move: "这是搬家，以后只用这里",
  exit: "不是，退出 OpenDots",
  exitHint: "什么都不改，OpenDots 退出。要接着用原来那份，就用原来的目录启动 OpenDots。",
  moving: "正在确认……",
  exiting: "正在退出……",
  moved: "已确认是搬家，正在接着启动……这个页面会自动换成 OpenDots。",
  exited: "OpenDots 已退出，这个数据目录什么都没改。可以关掉这个页面了。",
} as const;

export function confirmMoveBody(from: string | null): string {
  return from
    ? `这个数据目录是从 ${from} 复制来的，${from} 还在。两份同时用会互相破坏工作区。`
    : "这个数据目录可能是从别的目录复制来的，原来的目录还在。两份同时用会互相破坏工作区。";
}

export function moveHint(from: string | null): string {
  return `在${from ? ` ${from} ` : "原来的目录"}里留一个标记，OpenDots 以后不在那里启动；然后在这里接着启动。`;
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
  pending,
  outcome,
  error,
  onMove,
  onExit,
}: {
  from: string | null;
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
          <p>{confirmMoveText.exited}</p>
        ) : outcome === "moved" ? (
          <p className="unlock-ok">{confirmMoveText.moved}</p>
        ) : (
          <>
            <p>{confirmMoveBody(from)}</p>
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
                <span className="small muted">{confirmMoveText.exitHint}</span>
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
      pending={confirm.isPending ? (confirm.variables ? "move" : "exit") : null}
      outcome={outcome}
      error={confirm.error}
      onMove={() => choose(true)}
      onExit={() => choose(false)}
    />
  );
}
