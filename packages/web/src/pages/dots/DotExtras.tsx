// SPDX-License-Identifier: GPL-3.0-or-later
// Dot 详情（对话页的抽屉）里里程碑 5 加的两栏（m5-spec 2.12、7、11.2）：
// - 压缩记录：每一次是谁、怎么压缩的（"OpenDots 主动压缩"、"对方自动压缩（没有先存记忆）"、"新开会话接替"），压缩前后多少、存没存记忆；
// - 定时任务：这个 Dot 的任务（时间的说法、下一次、错过次数），跳到定时任务页。
import type { Dot } from "@opendots/contracts";
import { COMPACTION_TERMINAL } from "@opendots/contracts";
import { useDotCompactions } from "../../api/queries.ts";
import { useSchedules } from "../../api/schedules.ts";
import { DrawerSection } from "../../components/Drawer.tsx";
import { Row, Rows } from "../../components/Layout.tsx";
import { StatusDot } from "../../components/Status.tsx";
import { Empty, ErrorBox, Fold } from "../../components/ui.tsx";
import { label, scheduleStatus } from "../../i18n/zh.ts";
import { links } from "../../lib/router.ts";
import { compactionMethodText } from "./brainCard.ts";
import { compactionPhaseText, compactionRecordSub } from "./compaction.ts";

/** 最近的压缩记录（新的在前，最多 5 条，其余折起来）。external：Dot 跑在 Codex、Claude 上，进行中的阶段按对方压缩写。 */
export function CompactionRecords({ dotId, external = false }: { dotId: string; external?: boolean }) {
  const q = useDotCompactions(dotId);
  const items = q.data?.items ?? [];
  if (q.data && items.length === 0) return null;
  const row = (c: (typeof items)[number]) => {
    const running = !COMPACTION_TERMINAL.includes(c.status);
    return (
      <Row
        key={c.id}
        icon="file"
        title={compactionMethodText(c)}
        sub={compactionRecordSub(c)}
        href={c.newSessionId ? links.dot(dotId, c.newSessionId) : undefined}
        status={
          running ? (
            <StatusDot kind="run" label={compactionPhaseText(c, external)} />
          ) : c.status === "failed" ? (
            <StatusDot kind="err" label="失败" />
          ) : undefined
        }
        titleAttr={c.by === "brain" ? "对方自己的自动压缩：没来得及先存记忆，OpenDots 压缩后补回了状态板和记忆索引" : undefined}
      />
    );
  };
  return (
    <DrawerSection title="压缩记录" count={q.data ? items.length : null}>
      <ErrorBox error={q.error} />
      <Rows>{items.slice(0, 5).map(row)}</Rows>
      {items.length > 5 && (
        <Fold className="cv-more" summary={<span>更早的 {items.length - 5} 次</span>}>
          <Rows>{items.slice(5).map(row)}</Rows>
        </Fold>
      )}
    </DrawerSection>
  );
}

/** 这个 Dot 的定时任务，点进定时任务页。 */
export function DotSchedules({ dot }: { dot: Dot }) {
  const q = useSchedules({ dotId: dot.id });
  const items = (q.data?.items ?? []).filter((t) => t.status !== "deleted");
  const live = items.filter((t) => t.status === "active").length;
  return (
    <DrawerSection title="定时任务" count={live || null} more={<a className="link" href={links.schedules({ dotId: dot.id })}>全部</a>}>
      <ErrorBox error={q.error} />
      {items.length === 0 ? (
        <Empty>
          {q.data ? (
            <>
              还没有定时任务。<a className="link" href={links.newSchedule({ dotId: dot.id })}>新建一个</a>
            </>
          ) : (
            "…"
          )}
        </Empty>
      ) : (
        <Rows>
          {items.map((t) => (
            <Row
              key={t.id}
              href={links.schedule(t.id, { dotId: dot.id })}
              icon="clock"
              title={t.title}
              sub={[
                t.describe,
                t.status === "active" && t.nextRunLocal ? `下一次 ${t.nextRunLocal}` : null,
                t.missedCount > 0 ? `错过 ${t.missedCount} 次` : null,
              ]
                .filter(Boolean)
                .join(" · ")}
              status={<StatusDot kind={t.status === "active" ? "run" : t.status === "paused" ? "wait" : "idle"} label={label(scheduleStatus, t.status)} />}
              chevron
              titleAttr={t.instruction}
            />
          ))}
        </Rows>
      )}
    </DrawerSection>
  );
}
