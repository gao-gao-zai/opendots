// SPDX-License-Identifier: GPL-3.0-or-later
// Dot 的状态和会话（m1-spec 3.8）：放在对话页右边抽屉的最上面（DotHeader），以及顶栏下面的横幅（DotBanners）。
// 顶栏的暂停/恢复/重试/现在压缩/新开会话在 DotView.tsx，和这里共用 useDotControls。
// 里程碑 2：M1 留下的旧会话（toolsetVersion 低于当前版本）提示新开会话（m2-spec 3.6）。
// 里程碑 3（m3-spec 7.8、7.9、7.12、9.2）：用量显示"上下文 N / 触发点 M"，"正在压缩：…"，"现在压缩"、"新开会话"
// 都先确认（现在用确认框，不用浏览器的 confirm）；context_full 横幅是"重试压缩"和"新开会话"，
// 自动压缩失败到上限的横幅；模型没报上下文窗口时提示按多少 token 触发压缩（7.1 末段）。
import { useState } from "react";
import type { ReactNode } from "react";
import type { Dot, DotSession } from "@opendots/contracts";
import { commands, useCommand } from "../../api/commands.ts";
import { qk } from "../../api/keys.ts";
import { useDotCompactions, useDots, useMemories, useNotifications, useSettings } from "../../api/queries.ts";
import { useRuntimes } from "../../api/runtimes.ts";
import { Button } from "../../components/Button.tsx";
import { ConfirmDialog } from "../../components/Dialog.tsx";
import { DrawerSection } from "../../components/Drawer.tsx";
import { StatusDot } from "../../components/Status.tsx";
import { ErrorBox } from "../../components/ui.tsx";
import { links, navigate } from "../../lib/router.ts";
import { isOldToolset, lacksHostTools, lacksMemoryTools, lacksSkillTools } from "../../lib/status.ts";
import { useDotCosts } from "../../api/costs.ts";
import {
  NEW_SESSION_CONFIRM,
  NEW_SESSION_TITLE,
  activeCompaction,
  autoFailLimitText,
  compactNowConfirm,
  compactTitle,
  compactingBadgeText,
  contextFullText,
  lastFailedCompaction,
  latestContextFullNotice,
  noContextWindowText,
  usageText,
} from "./compaction.ts";
import { brainText } from "../../i18n/zh.ts";
import { useDotBrain } from "../../api/dotBrain.ts";
import { sessionUsageReading, usageQualityText } from "./brainCard.ts";
import { brainSummary } from "./brainForm.ts";
import { brainOfDot } from "./dotForm.ts";
import { friendlyTime } from "./time.ts";

function sessionLabel(s: DotSession, currentId: string | null): string {
  if (s.id === currentId) return `当前会话 · ${friendlyTime(s.startedAt)} 开始`;
  return `旧会话 · ${friendlyTime(s.startedAt)} – ${s.endedAt ? friendlyTime(s.endedAt) : "—"}`;
}

export interface DotControls {
  pause: () => void;
  resume: () => void;
  retry: () => void;
  /** 打开"现在压缩"的确认框。 */
  askCompact: () => void;
  /** 打开"新开会话"的确认框。 */
  askNewSession: () => void;
  /** 有一个操作在提交。 */
  busy: boolean;
  error: unknown;
  /** 两个确认框，放在用到它们的按钮后面。 */
  dialogs: ReactNode;
}

/** 暂停、恢复、重试、现在压缩、新开会话（后两个先确认）。 */
export function useDotControls(dot: Dot): DotControls {
  const inv = () => [qk.dot(dot.id), qk.dots()];
  const pause = useCommand(() => commands.dotPause(dot.id), { invalidate: inv });
  const resume = useCommand(() => commands.dotResume(dot.id), { invalidate: inv });
  const retry = useCommand(() => commands.dotRetry(dot.id), { invalidate: inv });
  const newSession = useCommand(() => commands.dotNewSession(dot.id), {
    invalidate: () => [...inv(), qk.dotSessions(dot.id)],
    onSuccess: () => navigate(links.dot(dot.id)),
  });
  const compact = useCommand(() => commands.dotCompact(dot.id), { invalidate: () => [...inv(), qk.dotCompactions(dot.id)] });
  const [asking, setAsking] = useState<"compact" | "new" | null>(null);
  const close = () => setAsking(null);
  // 确认框按大脑写（审查 DOT-4）；外部大脑要知道走不走订阅额度，问花费接口（和花费卡共用缓存）
  const brainKind = brainOfDot(dot).kind;
  const costs = useDotCosts(dot.id, { enabled: brainKind !== "api" && asking === "compact" });
  const dialogs = (
    <>
      <ConfirmDialog
        open={asking === "compact"}
        title="现在压缩这个会话？"
        confirmLabel="开始压缩"
        confirmVariant="primary"
        pending={compact.isPending}
        error={compact.error}
        onConfirm={() => compact.mutate(undefined, { onSuccess: close })}
        onCancel={close}
      >
        {compactNowConfirm(brainKind, costs.data?.metered ?? null)}
      </ConfirmDialog>
      <ConfirmDialog
        open={asking === "new"}
        title="新开一个会话？"
        confirmLabel="开新会话"
        confirmVariant="primary"
        pending={newSession.isPending}
        error={newSession.error}
        onConfirm={() => newSession.mutate(undefined, { onSuccess: close })}
        onCancel={close}
      >
        {NEW_SESSION_CONFIRM}
      </ConfirmDialog>
    </>
  );
  return {
    pause: () => pause.mutate(),
    resume: () => resume.mutate(),
    retry: () => retry.mutate(),
    askCompact: () => {
      compact.reset();
      setAsking("compact");
    },
    askNewSession: () => {
      newSession.reset();
      setAsking("new");
    },
    busy: pause.isPending || resume.isPending || retry.isPending || newSession.isPending || compact.isPending,
    error: pause.error ?? resume.error ?? retry.error ?? (asking ? null : (newSession.error ?? compact.error)),
    dialogs,
  };
}

/** 现在用了多少：占触发点（没有触发点时占窗口）的百分比。 */
function usagePercent(tokens: number | null | undefined, limit: number | null | undefined): number | null {
  if (tokens === null || tokens === undefined || !limit) return null;
  return Math.min(100, Math.round((tokens / limit) * 100));
}

/** 记忆条数（live 的），链到记忆页。 */
function MemoryStat({ dotId }: { dotId: string }) {
  const memories = useMemories(dotId);
  const n = memories.data?.items.length;
  return (
    <a className="stat cv-stat-link" href={links.memoryOf(dotId)} title="去记忆页看这个 Dot 的记忆">
      <div className="k">记忆</div>
      <div className="v">
        {n ?? "…"}
        <small>条</small>
      </div>
    </a>
  );
}

/**
 * 抽屉最上面：上下文用量（"上下文 N / 触发点 M"和进度）、记忆条数、模型；会话（切换旧会话、正在压缩、
 * 现在压缩、新开会话）。名字、状态、暂停这些在顶栏。
 */
/** 模型一格：API 大脑写模型编号；外部大脑写"Codex · 模型 · 强度"（没选模型的写条目的默认模型）。 */
function BrainStat({ dot }: { dot: Dot }) {
  const brain = brainOfDot(dot);
  const runtimes = useRuntimes();
  const rt = brain.kind === "api" ? null : (runtimes.data?.items.find((r) => r.id === brain.runtimeId) ?? null);
  const text = brainSummary(brain, dot.model?.modelId ?? null, rt);
  return (
    <div className="stat" title={rt ? `${rt.name} · ${text}` : text}>
      <div className="k">{brain.kind === "api" ? "模型" : brainText.statLabel}</div>
      <div className="v cv-stat-text">{text}</div>
    </div>
  );
}

/**
 * 顶栏名字后面的一枚小标签"Codex · 模型 · 强度"（m5-spec 11.2"头部显示"，审查 DOT-7）：不打开详情也知道跑在哪个大脑上。
 * 只给外部大脑；API 大脑的模型在详情里那一格。
 */
export function BrainTag({ dot }: { dot: Dot }) {
  const brain = brainOfDot(dot);
  const runtimes = useRuntimes();
  if (brain.kind === "api") return null;
  const rt = runtimes.data?.items.find((r) => r.id === brain.runtimeId) ?? null;
  const text = brainSummary(brain, null, rt);
  return (
    <span className="tag cv-brain-tag" title={`${brainText.statLabel}：${text}${rt && !text.startsWith(rt.name) ? `（条目“${rt.name}”）` : ""}`}>
      {text}
    </span>
  );
}

export function DotHeader({ dot, sessions, viewingId }: { dot: Dot; sessions: DotSession[]; viewingId: string | null }) {
  const c = useDotControls(dot);
  const dots = useDots();
  const settings = useSettings();
  const compactions = useDotCompactions(dot.id);
  const sorted = [...sessions].sort((x, y) => y.startedAt.localeCompare(x.startedAt));
  const current = sessions.find((s) => s.id === dot.currentSessionId);
  const viewing = sessions.find((s) => s.id === viewingId);
  const listItem = dots.data?.items.find((d) => d.id === dot.id);
  // 外部大脑（m5-spec 2.11）：读数在会话的 usage 上（带"准确 / 估计"），触发点按实际上限算，在大脑接口的 limits 里。
  // 只用大脑接口的数（审查 DOT-1）：接口还没回来时写"还没读到窗口"，不退回列表上的数。
  const external = brainOfDot(dot).kind !== "api";
  const brainView = useDotBrain(dot.id, external);
  const reading = sessionUsageReading(current);
  const trigger = external ? (brainView.data?.limits?.trigger ?? null) : (listItem?.compactionTrigger ?? null);
  const usage = usageText(reading?.tokens, trigger);
  const pct = usagePercent(reading?.tokens, external ? trigger : (trigger ?? listItem?.contextWindow));
  const noLimitYet = external && !!reading && pct === null;
  // 模型没报窗口（m3-spec 7.1 末段、9.2）：照样按 warnAbsoluteTokens 自动压缩，也能手动压缩。外部大脑不说这句（窗口是对方上报的）
  const noWindow = external ? null : noContextWindowText(listItem, settings.data?.usage.warnAbsoluteTokens);
  const active = activeCompaction(compactions.data?.items ?? []);
  const compacting = dot.compacting || active !== null;
  const locked = c.busy || dot.rotating || compacting;
  return (
    <>
      <DrawerSection>
        <div className="stats">
          <div
            className="stat stat-wide"
            title={`最近一次读到的上下文用量${reading?.quality === "estimate" ? "（平台估的：对方压缩后、恢复后没有真实读数）" : ""}；到触发点自动压缩${external ? "" : "（先存记忆，再写摘要、换会话）"}`}
          >
            <div className="k">
              {usage ?? "上下文"}
              {reading && <span className={`usage-q${reading.quality === "estimate" ? " is-estimate" : ""}`}>{usageQualityText(reading.quality)}</span>}
            </div>
            <div className="v">
              {pct !== null ? (
                <>
                  {pct}%<small>{trigger ? "到触发点会自动压缩" : "占上下文窗口"}</small>
                </>
              ) : (
                <small className="cv-stat-none">{noLimitYet ? "还没读到窗口" : "还没有读到用量"}</small>
              )}
            </div>
            {pct !== null && (
              <div className="progress">
                <span style={{ width: `${pct}%` }} />
              </div>
            )}
          </div>
          <MemoryStat dotId={dot.id} />
          {/* 外部大脑的 Dot 没有 API 模型（m5-spec 2.1、11.2）：写"Codex · 模型 · 强度" */}
          <BrainStat dot={dot} />
        </div>
        {noWindow && <p className="cv-hint">{noWindow}</p>}
      </DrawerSection>
      <DrawerSection title="会话">
        {sorted.length > 1 ? (
          <select
            className="select cv-session-select"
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
        ) : (
          <p className="cv-session-line">{viewing ? sessionLabel(viewing, dot.currentSessionId) : "还没有会话"}</p>
        )}
        {(compacting || dot.rotating) && (
          <div className="cv-session-state">
            {compacting && <StatusDot kind="run" label={compactingBadgeText(active, external)} />}
            {dot.rotating && <StatusDot kind="run" label="正在换会话" />}
          </div>
        )}
        <div className="cv-session-actions">
          {dot.currentSessionId && dot.status !== "context_full" && (
            <Button size="sm" disabled={locked} onClick={c.askCompact} title={compactTitle(brainOfDot(dot).kind)}>
              现在压缩
            </Button>
          )}
          <Button size="sm" disabled={locked} onClick={c.askNewSession} title={NEW_SESSION_TITLE}>
            新开会话
          </Button>
        </div>
        <ErrorBox error={c.error} />
        {c.dialogs}
      </DrawerSection>
    </>
  );
}

/** 顶栏下面的横幅：旧会话的工具、上下文已满、自动压缩失败到上限、还没有记忆工具。 */
export function DotBanners({ dot, current }: { dot: Dot; current: DotSession | null }) {
  const unread = useNotifications("unread");
  const compactions = useDotCompactions(dot.id);
  const settings = useSettings();
  const c = useDotControls(dot);
  const contextFull = dot.status === "context_full";
  const list = compactions.data?.items ?? [];
  // 自动压缩失败到上限（m3-spec 7.8）：正在压缩、上下文已满时不显示（那时另有状态、横幅）
  const failLimit =
    !contextFull && !dot.compacting && current?.status === "active"
      ? autoFailLimitText(current, settings.data?.compaction.autoFailuresMax ?? 3, list)
      : null;
  // M1 留下的会话没有新工具（m2-spec 3.6 第 3 条）：总 Dot 不给它下单、发消息，接管 Agent 也不行。
  const oldToolset = !!current && current.status === "active" && isOldToolset(current.toolsetVersion);
  // 会话还没有记忆工具（m3-spec 5.1）：不挡事，只提示一行。
  const noMemoryTools = !oldToolset && !!current && current.status === "active" && lacksMemoryTools(current.toolsetVersion);
  const noHostTools = dot.role === "specialist" && dot.allowHostAgents && !!current && current.status === "active" && lacksHostTools(current.toolsetVersion);
  const noSkillTools = ((dot.skillIds?.length ?? 0) > 0 || dot.workflowPolicy === "ask_before_design_build") && !!current && current.status === "active" && lacksSkillTools(current.toolsetVersion);
  if (!contextFull && !failLimit && !oldToolset && !noMemoryTools && !noHostTools && !noSkillTools) return null;
  const busy = c.busy || dot.rotating || dot.compacting;
  // context_full 的文字（m3-spec 7.9）：通知里有按估算写好的那句就照用，没有时按最近一次失败的压缩写
  const fullNotice = contextFull ? latestContextFullNotice(unread.data?.items ?? [], dot.id) : null;
  const lastFailed = lastFailedCompaction(list);
  return (
    <>
      {noSkillTools && (
        <div className="notice info cv-bar">
          <span className="grow">已启用工作方法或分工策略。新开会话接替后采用 Skills 与新的任务分工工具，旧任务和运行中的分工保留原版本。</span>
          <Button size="sm" variant="primary" disabled={busy} onClick={c.askNewSession}>新开会话</Button>
        </div>
      )}
      {noHostTools && !noSkillTools && (
        <div className="notice info cv-bar">
          <span className="grow">已允许电脑任务。这个会话使用旧版工具，新开会话接替后才能派发电脑任务。</span>
          <Button size="sm" variant="primary" disabled={busy} onClick={c.askNewSession}>新开会话</Button>
        </div>
      )}
      {noMemoryTools && !noSkillTools && (
        <div className="notice info cv-bar">
          <span className="grow">这个会话还没有记忆工具，下次压缩时自动升级。</span>
        </div>
      )}
      {oldToolset && (
        <div className="notice cv-bar">
          <span className="grow">
            <strong>这是里程碑 1 留下的会话。</strong>工具有更新，新开会话后才能用新工具。
            新开会话之前，总 Dot 不能给它下单、发消息{dot.role === "specialist" ? "，也不能把你的 Agent 交给它接管" : ""}。
          </span>
          <Button size="sm" variant="primary" disabled={busy} onClick={c.askNewSession}>
            新开会话
          </Button>
        </div>
      )}
      {contextFull && (
        <div className="notice danger cv-bar">
          <span className="grow">
            <strong>上下文已满。</strong>
            {contextFullText(dot.name, fullNotice, lastFailed)}新的投递会先存着，不送进去。
          </span>
          <Button size="sm" variant="primary" disabled={busy} onClick={c.askCompact}>
            重试压缩
          </Button>
          <Button size="sm" disabled={busy} onClick={c.askNewSession}>
            新开会话
          </Button>
        </div>
      )}
      {failLimit && (
        <div className="notice cv-bar">
          <span className="grow">{failLimit}</span>
          <Button size="sm" disabled={busy} onClick={c.askCompact}>
            现在压缩
          </Button>
        </div>
      )}
      <ErrorBox error={c.error} />
      {c.dialogs}
    </>
  );
}
