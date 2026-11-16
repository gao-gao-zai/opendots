// SPDX-License-Identifier: GPL-3.0-or-later
// Dot 对话页顶部：状态、会话选择、暂停/恢复/重试/新开会话；横幅显示用量提醒和"上下文已满"（m1-spec 3.8）。
// 里程碑 2：标出总 Dot；M1 留下的旧会话（toolsetVersion 低于当前版本）提示新开会话（m2-spec 3.6）。
import type { Dot, DotSession } from "@opendots/contracts";
import { commands, useCommand } from "../../api/commands.ts";
import { qk } from "../../api/keys.ts";
import { useNotifications } from "../../api/queries.ts";
import { ErrorBox, StatusBadge } from "../../components/ui.tsx";
import { formatTime, formatTokens } from "../../lib/format.ts";
import { links, navigate } from "../../lib/router.ts";
import { isOldToolset, lacksMemoryTools } from "../../lib/status.ts";
import { dotPauseReason, dotRole, dotStatus, label } from "../../i18n/zh.ts";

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
  };
}

export function DotHeader({ dot, sessions, viewingId }: { dot: Dot; sessions: DotSession[]; viewingId: string | null }) {
  const a = useDotActions(dot);
  const busy = a.pause.isPending || a.resume.isPending || a.retry.isPending || a.newSession.isPending;
  const sorted = [...sessions].sort((x, y) => y.startedAt.localeCompare(x.startedAt));
  const current = sessions.find((s) => s.id === dot.currentSessionId);
  const error = a.pause.error ?? a.resume.error ?? a.retry.error ?? a.newSession.error;
  return (
    <>
      <div className="column-head" style={{ flexWrap: "wrap" }}>
        <h1>{dot.name}</h1>
        {dot.role === "chief" && <span className="tag">{dotRole.chief}</span>}
        <StatusBadge status={dot.status} text={label(dotStatus, dot.status)} />
        {dot.status === "paused" && dot.pauseReason && <span className="muted small">{label(dotPauseReason, dot.pauseReason)}</span>}
        {dot.rotating && <span className="badge tone-active">正在换会话</span>}
        {current?.lastContextTokens !== null && current?.lastContextTokens !== undefined && (
          <span className="muted small" title="最近一次读到的上下文用量">
            上下文 {formatTokens(current.lastContextTokens)}
            {dot.model.contextWindow ? ` / ${formatTokens(dot.model.contextWindow)}` : ""}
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
        <button type="button" disabled={busy || dot.rotating} onClick={() => a.newSession.mutate()} title="结束当前会话，用当前配置开一个新会话（3.8）">
          新开会话
        </button>
      </div>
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
  const warning = unread.data?.items.find((n) => n.kind === "usage_warning" && n.dotId === dot.id);
  const newSession = useCommand(() => commands.dotNewSession(dot.id), { invalidate: () => [qk.dot(dot.id), qk.dotSessions(dot.id)] });
  const read = useCommand((id: string) => commands.notificationRead(id), { invalidate: () => [qk.notifications({ status: "unread" })] });
  const contextFull = dot.status === "context_full";
  const showUsage = !contextFull && (dot.usageWarned || !!warning);
  // M1 留下的会话没有新工具（m2-spec 3.6 第 3 条）：总 Dot 不给它下单、发消息，接管 Agent 也不行。
  const oldToolset = !!current && current.status === "active" && isOldToolset(current.toolsetVersion);
  // 会话还没有记忆工具（m3-spec 5.1）：不挡事，只提示一行。
  const noMemoryTools = !oldToolset && !!current && current.status === "active" && lacksMemoryTools(current.toolsetVersion);
  if (!contextFull && !showUsage && !oldToolset && !noMemoryTools) return null;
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
          <button type="button" className="primary" disabled={newSession.isPending || dot.rotating} onClick={() => newSession.mutate()}>
            新开会话
          </button>
        </div>
      )}
      {contextFull && (
        <div className="banner tone-bad">
          <span className="grow">
            <strong>上下文已满。</strong>这个会话已经接近模型的上限，新的投递会先存着，不送进去。请新开会话继续（旧会话保留，只读可查）。
          </span>
          <button type="button" className="primary" disabled={newSession.isPending || dot.rotating} onClick={() => newSession.mutate()}>
            新开会话
          </button>
        </div>
      )}
      {showUsage && (
        <div className="banner tone-warn">
          <span className="grow">
            <strong>用量提醒：</strong>
            {warning?.body || "这个会话的上下文已经到了提醒点。里程碑 1 还没有压缩，建议找个空档新开会话。"}
          </span>
          {warning && (
            <button type="button" className="small" disabled={read.isPending} onClick={() => read.mutate(warning.id)}>
              知道了
            </button>
          )}
          <button type="button" disabled={newSession.isPending || dot.rotating} onClick={() => newSession.mutate()}>
            新开会话
          </button>
        </div>
      )}
      {(newSession.error || read.error) && (
        <div style={{ padding: "6px 12px" }}>
          <ErrorBox error={newSession.error ?? read.error} />
        </div>
      )}
    </>
  );
}
