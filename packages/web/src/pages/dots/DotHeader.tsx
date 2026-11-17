// SPDX-License-Identifier: GPL-3.0-or-later
// Dot 对话页顶部：状态、会话选择、暂停/恢复/重试/新开会话；横幅显示"上下文已满"（m1-spec 3.8）。
// 里程碑 2：标出总 Dot；M1 留下的旧会话（toolsetVersion 低于当前版本）提示新开会话（m2-spec 3.6）。
// 里程碑 3（m3-spec 7.8、7.9、7.12、9.2）：用量显示"上下文 N / 触发点 M"，"正在压缩：…"徽标，"现在压缩"按钮，
// "新开会话"先确认；去掉"用量快满了"的横幅，context_full 横幅改成"重试压缩"和"新开会话"，自动压缩失败到上限的横幅；
// 模型没报上下文窗口时提示按多少 token 触发压缩（7.1 末段）。
import type { Dot, DotSession } from "@opendots/contracts";
import { commands, useCommand } from "../../api/commands.ts";
import { qk } from "../../api/keys.ts";
import { useDotCompactions, useDots, useNotifications, useSettings } from "../../api/queries.ts";
import { ErrorBox, StatusBadge } from "../../components/ui.tsx";
import { formatTime } from "../../lib/format.ts";
import { links, navigate } from "../../lib/router.ts";
import { isOldToolset, lacksMemoryTools } from "../../lib/status.ts";
import { dotPauseReason, dotRole, dotStatus, label } from "../../i18n/zh.ts";
import { confirmCompact } from "../../lib/compactConfirm.ts";
import {
  NEW_SESSION_CONFIRM,
  activeCompaction,
  autoFailLimitText,
  compactingBadgeText,
  contextFullText,
  lastFailedCompaction,
  latestContextFullNotice,
  noContextWindowText,
  usageText,
} from "./compaction.ts";

function sessionLabel(s: DotSession, currentId: string | null): string {
  if (s.id === currentId) return `当前会话 · ${formatTime(s.startedAt)} 开始`;
  return `旧会话 · ${formatTime(s.startedAt)} – ${formatTime(s.endedAt)}`;
}

function useDotActions(dot: Dot) {
  const inv = () => [qk.dot(dot.id), qk.dots()];
  return {
    pause: useCommand(() => commands.dotPause(dot.id), { invalidate: inv }),
    resume: useCommand(() => commands.dotResume(dot.id), { invalidate: inv }),
    retry: useCommand(() => commands.dotRetry(dot.id), { invalidate: inv }),
    newSession: useCommand(() => commands.dotNewSession(dot.id), {
      invalidate: () => [...inv(), qk.dotSessions(dot.id)],
      onSuccess: () => navigate(links.dot(dot.id)),
    }),
    compact: useCommand(() => commands.dotCompact(dot.id), { invalidate: () => [...inv(), qk.dotCompactions(dot.id)] }),
  };
}

/** "新开会话"先确认（m3-spec 7.12）：新会话里没有摘要。 */
function confirmNewSession(go: () => void): void {
  if (window.confirm(NEW_SESSION_CONFIRM)) go();
}

export function DotHeader({ dot, sessions, viewingId }: { dot: Dot; sessions: DotSession[]; viewingId: string | null }) {
  const a = useDotActions(dot);
  const dots = useDots();
  const settings = useSettings();
  const compactions = useDotCompactions(dot.id);
  const busy = a.pause.isPending || a.resume.isPending || a.retry.isPending || a.newSession.isPending || a.compact.isPending;
  const sorted = [...sessions].sort((x, y) => y.startedAt.localeCompare(x.startedAt));
  const current = sessions.find((s) => s.id === dot.currentSessionId);
  const error = a.pause.error ?? a.resume.error ?? a.retry.error ?? a.newSession.error ?? a.compact.error;
  const listItem = dots.data?.items.find((d) => d.id === dot.id);
  const trigger = listItem?.compactionTrigger ?? null;
  const usage = usageText(current?.lastContextTokens, trigger);
  // 模型没报窗口（m3-spec 7.1 末段、9.2）：照样按 warnAbsoluteTokens 自动压缩，也能手动压缩
  const noWindow = noContextWindowText(listItem, settings.data?.usage.warnAbsoluteTokens);
  const active = activeCompaction(compactions.data?.items ?? []);
  const compacting = dot.compacting || active !== null;
  return (
    <>
      <div className="column-head" style={{ flexWrap: "wrap" }}>
        <h1>{dot.name}</h1>
        {dot.role === "chief" && <span className="tag">{dotRole.chief}</span>}
        <StatusBadge status={dot.status} text={label(dotStatus, dot.status)} />
        {dot.status === "paused" && dot.pauseReason && <span className="muted small">{label(dotPauseReason, dot.pauseReason)}</span>}
        {dot.rotating && <span className="badge tone-active">正在换会话</span>}
        {compacting && <span className="badge tone-active">{compactingBadgeText(active)}</span>}
        {usage && (
          <span
            className="muted small"
            title={`最近一次读到的上下文用量${current?.contextTokensEstimated ? "（平台估的）" : ""}；到触发点自动压缩（先存记忆，再写摘要、换会话）`}
          >
            {usage}
          </span>
        )}
        <span className="spacer" />
        {sorted.length > 1 && (
          <select
            style={{ width: "auto" }}
            value={viewingId ?? ""}
            onChange={(e) => navigate(e.target.value === dot.currentSessionId ? links.dot(dot.id) : links.dot(dot.id, e.target.value))}
            aria-label="选择会话"
          >
            {sorted.map((s) => (
              <option key={s.id} value={s.id}>
                {sessionLabel(s, dot.currentSessionId)}
              </option>
            ))}
          </select>
        )}
        {(dot.status === "idle" || dot.status === "running") && (
          <button type="button" disabled={busy} onClick={() => a.pause.mutate()}>
            暂停
          </button>
        )}
        {dot.status === "paused" && (
          <button type="button" className="primary" disabled={busy} onClick={() => a.resume.mutate()}>
            恢复
          </button>
        )}
        {dot.status === "error" && (
          <button type="button" className="primary" disabled={busy} onClick={() => a.retry.mutate()}>
            重试
          </button>
        )}
        {dot.currentSessionId && dot.status !== "context_full" && (
          <button
            type="button"
            disabled={busy || dot.rotating || compacting}
            onClick={() => confirmCompact(() => a.compact.mutate())}
            title="先存一次记忆，再写摘要、换成新会话（m3-spec 7.12）。Dot 正在跑的这一轮会先做完"
          >
            现在压缩
          </button>
        )}
        <button
          type="button"
          disabled={busy || dot.rotating || compacting}
          onClick={() => confirmNewSession(() => a.newSession.mutate())}
          title="不要摘要、从头开始：新会话里只有记忆、用户档案和状态板（m3-spec 7.12）"
        >
          新开会话
        </button>
      </div>
      {noWindow && (
        <div className="banner tone-muted">
          <span className="grow">{noWindow}</span>
        </div>
      )}
      {dot.status === "error" && dot.errorMessage && (
        <div className="banner tone-bad">
          <span className="grow">出错：{dot.errorMessage}</span>
        </div>
      )}
      {error && (
        <div style={{ padding: "6px 12px" }}>
          <ErrorBox error={error} />
        </div>
      )}
    </>
  );
}

export function DotBanners({ dot, current }: { dot: Dot; current: DotSession | null }) {
  const unread = useNotifications("unread");
  const compactions = useDotCompactions(dot.id);
  const settings = useSettings();
  const newSession = useCommand(() => commands.dotNewSession(dot.id), { invalidate: () => [qk.dot(dot.id), qk.dotSessions(dot.id)] });
  const compact = useCommand(() => commands.dotCompact(dot.id), { invalidate: () => [qk.dot(dot.id), qk.dots(), qk.dotCompactions(dot.id)] });
  const contextFull = dot.status === "context_full";
  const list = compactions.data?.items ?? [];
  // 自动压缩失败到上限（m3-spec 7.8）：正在压缩、上下文已满时不显示（那时另有徽标、横幅）
  const failLimit =
    !contextFull && !dot.compacting && current?.status === "active"
      ? autoFailLimitText(current, settings.data?.compaction.autoFailuresMax ?? 3, list)
      : null;
  // M1 留下的会话没有新工具（m2-spec 3.6 第 3 条）：总 Dot 不给它下单、发消息，接管 Agent 也不行。
  const oldToolset = !!current && current.status === "active" && isOldToolset(current.toolsetVersion);
  // 会话还没有记忆工具（m3-spec 5.1）：不挡事，只提示一行。
  const noMemoryTools = !oldToolset && !!current && current.status === "active" && lacksMemoryTools(current.toolsetVersion);
  if (!contextFull && !failLimit && !oldToolset && !noMemoryTools) return null;
  const busy = newSession.isPending || compact.isPending || dot.rotating || dot.compacting;
  // context_full 的文字（m3-spec 7.9）：通知里有按估算写好的那句就照用，没有时按最近一次失败的压缩写
  const fullNotice = contextFull ? latestContextFullNotice(unread.data?.items ?? [], dot.id) : null;
  const lastFailed = lastFailedCompaction(list);
  return (
    <>
      {noMemoryTools && (
        <div className="banner tone-muted">
          <span className="grow">这个会话还没有记忆工具，下次压缩时自动升级。</span>
        </div>
      )}
      {oldToolset && (
        <div className="banner tone-warn">
          <span className="grow">
            <strong>这是里程碑 1 留下的会话。</strong>工具有更新，新开会话后才能用新工具。
            新开会话之前，总 Dot 不能给它下单、发消息{dot.role === "specialist" ? "，也不能把你的 Agent 交给它接管" : ""}。
          </span>
          <button type="button" className="primary" disabled={busy} onClick={() => confirmNewSession(() => newSession.mutate())}>
            新开会话
          </button>
        </div>
      )}
      {contextFull && (
        <div className="banner tone-bad">
          <span className="grow">
            <strong>上下文已满。</strong>
            {contextFullText(dot.name, fullNotice, lastFailed)}新的投递会先存着，不送进去。
          </span>
          <button type="button" className="primary" disabled={busy} onClick={() => confirmCompact(() => compact.mutate())}>
            重试压缩
          </button>
          <button type="button" disabled={busy} onClick={() => confirmNewSession(() => newSession.mutate())}>
            新开会话
          </button>
        </div>
      )}
      {failLimit && (
        <div className="banner tone-warn">
          <span className="grow">{failLimit}</span>
          <button type="button" disabled={busy} onClick={() => confirmCompact(() => compact.mutate())}>
            现在压缩
          </button>
        </div>
      )}
      {(newSession.error || compact.error) && (
        <div style={{ padding: "6px 12px" }}>
          <ErrorBox error={newSession.error ?? compact.error} />
        </div>
      )}
    </>
  );
}
