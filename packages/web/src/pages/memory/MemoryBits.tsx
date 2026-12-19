// SPDX-License-Identifier: GPL-3.0-or-later
// 记忆页和档案页共用的部件（m3-spec 3.6、9.2）：409 的提示、仓库落后的一行、写入历史（展开看前后对比、一键撤销）。
import { useState } from "react";
import type { ReactNode } from "react";
import type { QueryClient } from "@tanstack/react-query";
import type { MemoryDetail, MemoryWrite, UserProfile } from "@opendots/contracts";
import { commands, useCommand } from "../../api/commands.ts";
import { qk } from "../../api/keys.ts";
import { flattenPages, useMemoryRepos, useMemoryWrite, useMemoryWrites } from "../../api/queries.ts";
import { useServices } from "../../api/services.ts";
import { Button } from "../../components/Button.tsx";
import { ConfirmDialog } from "../../components/Dialog.tsx";
import { DotName } from "../../components/links.tsx";
import { Tag } from "../../components/Status.tsx";
import { Empty, ErrorBox, Loading } from "../../components/ui.tsx";
import { When } from "../dots/When.tsx";
import { label, memoryWriteOp, t } from "../../i18n/zh.ts";
import { authorText, conflictRev, diffLines, isConflict, laterWriteCount, repoLagText, revertConfirmText, secretsHiddenText, writeContentText, writeTitle } from "./memory.ts";

/**
 * 保存遇到 409（m3-spec 9.2）：提示"已经被改过"，给"重新加载"和"看看改了什么"。
 * 其他错误照常显示。
 */
export function SaveError({ error, onReload, historyHref }: { error: unknown; onReload: () => void; historyHref?: string }) {
  if (!error) return null;
  if (!isConflict(error)) return <ErrorBox error={error} />;
  const rev = conflictRev(error);
  return (
    <div className="notice danger" role="alert">
      <div>
        <strong>已经被改过</strong>
        {rev !== null ? `（现在是第 ${rev} 版）` : ""}：在你打开之后，别人（多半是 Dot）改过它。你这次没有保存。
      </div>
      <div className="actions-row mem-conflict-actions">
        <Button size="sm" viewOnly onClick={onReload}>
          重新加载
        </Button>
        {historyHref && <a href={historyHref}>看看改了什么</a>}
        <span className="muted small">重新加载会丢掉你没保存的修改，可以先复制下来。</span>
      </div>
    </div>
  );
}

/** 保存成功后有疑似密钥被隐去时的提示（m3-spec 3.7）。 */
export function SecretsHiddenNotice({ result }: { result: unknown }) {
  const text = secretsHiddenText(result);
  return text ? <div className="notice">{text}</div> : null;
}

/** 仓库落后或出错时顶上的一行（m3-spec 9.2）。name 给了就写在前面（“全部”里分得清是哪个 Dot 的）。 */
export function RepoLagBanner({ scope, name }: { scope: string; name?: string }) {
  const repos = useMemoryRepos();
  const text = repoLagText(repos.data?.items.find((r) => r.id === scope));
  return text ? <div className="notice mem-banner">{name ? `${name}：${text}` : text}</div> : null;
}

/** 前后对比：按行，删掉的和加上的分别着色；太大时分别列出前后两份。 */
export function DiffView({ before, after }: { before: string; after: string }) {
  const lines = diffLines(before, after);
  if (lines === null) {
    return (
      <>
        <h4 className="mem-diff-h">之前</h4>
        <pre className="mem-pre">{before || "（空）"}</pre>
        <h4 className="mem-diff-h">之后</h4>
        <pre className="mem-pre">{after || "（空）"}</pre>
      </>
    );
  }
  if (lines.length === 0) return <div className="muted small">（两边都是空的）</div>;
  return (
    <pre className="mem-diff">
      {lines.map((l, i) => (
        <div key={i} className={l.kind === "add" ? "add" : l.kind === "del" ? "del" : undefined}>
          {l.kind === "add" ? "+ " : l.kind === "del" ? "- " : "  "}
          {l.text}
        </div>
      ))}
    </pre>
  );
}

/** 展开一次写入：读它和上一次（prevWriteId），比较前后。 */
function WriteDiff({ writeId }: { writeId: string }) {
  const q = useMemoryWrite(writeId, true);
  if (q.isPending) return <Loading />;
  if (q.error) return <ErrorBox error={q.error} />;
  const { write, previous } = q.data;
  return (
    <>
      {write.revertOf && <div className="muted small">撤销的是 {write.revertOf}</div>}
      <DiffView before={writeContentText(previous?.after ?? null)} after={writeContentText(write.after)} />
    </>
  );
}

/** 展开时才拉的折叠区，样式和 Fold 一样。 */
export function LazyFold({ summary, children }: { summary: ReactNode; children: () => ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <details className="fold" open={open} onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)}>
      <summary>{summary}</summary>
      <div className="fold-body">{open ? children() : null}</div>
    </details>
  );
}

/**
 * 撤销遇到 409 后的"重新加载"：清掉撤销的错误提示，重新拉写入历史、记忆和档案，再让外面那一页做它自己的
 * （仓库的历史页外面没有要做的）。
 */
export function reloadAfterRevertConflict(queryClient: QueryClient, resetRevert: () => void, onReload?: () => void): void {
  resetRevert();
  for (const queryKey of [["memoryWrites"], ["memories"], ["memory"], qk.userProfile()]) void queryClient.invalidateQueries({ queryKey });
  onReload?.();
}

export interface HistoryProps {
  archived?: boolean;
  /** 按仓库（Dot 编号或 profile）或者按一条记忆。 */
  filter: { scope?: string; memoryId?: string };
  chiefId: string | null;
  /** 档案的历史：撤销时的 baseRev 用档案现在的版本。 */
  profile?: Pick<UserProfile, "rev"> | null;
  /** 撤销成功（或者遇到 409 要重新加载）后调用。 */
  onReverted?: () => void;
  /** 409 时"重新加载"：撤销的错误和历史本身由 WriteHistory 清掉、重新拉，这里只管外面那一页要重新拉的。 */
  onReload?: () => void;
}

/**
 * 写入历史（m3-spec 3.6、9.2）：时间、作者、操作、理由；展开看前后对比；每条有"撤销"。
 * 撤销前读这条记忆现在的版本作为 baseRev，确认框按 3.6 写清后果（之后还改过几次）。
 * 确认框是 components/Dialog.tsx 的 ConfirmDialog（焦点先在“取消”上）。
 */
export function WriteHistory({ filter, chiefId, profile, onReverted, onReload, archived }: HistoryProps) {
  const { api, queryClient } = useServices();
  const writes = useMemoryWrites(filter);
  const all = flattenPages(writes.data);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [prepError, setPrepError] = useState<unknown>(null);
  // 读好了版本、等你在确认框里点“撤销”的那一次
  const [asking, setAsking] = useState<{ writeId: string; baseRev: number; text: string } | null>(null);
  const revert = useCommand((v: { writeId: string; baseRev: number }) => commands.memoryRevert(v.writeId, { baseRev: v.baseRev }), {
    invalidate: () => [["memoryWrites"], ["memories"], ["memory"], qk.userProfile()],
    onSuccess: () => onReverted?.(),
  });

  const reloadAfterConflict = () => reloadAfterRevertConflict(queryClient, revert.reset, onReload);

  async function onRevert(w: MemoryWrite) {
    setPrepError(null);
    setBusyId(w.id);
    try {
      let baseRev: number;
      let title = writeTitle(w);
      if (w.scope === "profile" || !w.memoryId) {
        baseRev = profile?.rev ?? (await api.get<UserProfile>("/user-profile")).rev;
      } else {
        const d = await api.get<MemoryDetail>(`/memories/${encodeURIComponent(w.memoryId)}`);
        baseRev = d.memory.rev;
        title ??= d.memory.title;
      }
      setAsking({ writeId: w.id, baseRev, text: revertConfirmText(w, title, laterWriteCount(w, all)) });
    } catch (e) {
      setPrepError(e);
    } finally {
      setBusyId(null);
    }
  }

  if (writes.isPending) return <Loading />;
  if (writes.error) return <ErrorBox error={writes.error} />;
  return (
    <div className="mem-writes">
      <SaveError error={revert.error} onReload={reloadAfterConflict} />
      <ErrorBox error={prepError} />
      <SecretsHiddenNotice result={revert.data?.result} />
      {revert.isSuccess && <div className="notice info">已撤销，历史里多了一条写入。</div>}
      {all.length === 0 ? (
        <Empty>还没有写入</Empty>
      ) : (
        <div className="lists-table">
          {all.map((w) => (
            <WriteRow key={w.id} write={w} chiefId={chiefId} busy={busyId === w.id || revert.isPending} onRevert={archived ? null : () => void onRevert(w)} showMemory={!filter.memoryId} />
          ))}
        </div>
      )}
      {writes.hasNextPage && (
        <div className="actions-row">
          <Button size="sm" viewOnly disabled={writes.isFetchingNextPage} onClick={() => void writes.fetchNextPage()}>
            {writes.isFetchingNextPage ? t.common.loading : "再往前"}
          </Button>
        </div>
      )}
      {/* 要问的时候才挂上（一页里可能有好几段历史，不留一堆关着的框） */}
      {!archived && asking && (
        <ConfirmDialog
          open
          title="撤销这次写入？"
          confirmLabel="撤销"
          confirmVariant="primary"
          pending={revert.isPending}
          onCancel={() => setAsking(null)}
          onConfirm={() => {
            revert.mutate({ writeId: asking.writeId, baseRev: asking.baseRev });
            setAsking(null);
          }}
        >
          <p className="msg-text">{asking.text}</p>
        </ConfirmDialog>
      )}
    </div>
  );
}

function WriteRow({ write: w, chiefId, busy, onRevert, showMemory }: { write: MemoryWrite; chiefId: string | null; busy: boolean; onRevert: (() => void) | null; showMemory: boolean }) {
  const author = authorText(w, chiefId);
  const title = writeTitle(w);
  return (
    <div className="mem-write">
      <div className="mem-write-head">
        <Tag>{label(memoryWriteOp, w.op)}</Tag>
        {w.revertOf && <Tag>撤销</Tag>}
        <span className="mem-write-title">{showMemory && title ? title : `第 ${w.rev} 次写入`}</span>
        <span className="mem-write-who">
          {author}
          {w.by === "dot" && author === "Dot" && w.byDotId ? (
            <>
              {" "}
              <DotName dotId={w.byDotId} />
            </>
          ) : null}
        </span>
        <span className="mem-write-time">
          <When iso={w.at} />
        </span>
        {onRevert && (
          <Button size="sm" disabled={busy} onClick={onRevert} title="写一次新的写入，把它恢复成这次之前的样子（m3-spec 3.6）">
            撤销
          </Button>
        )}
      </div>
      <div className="mem-write-body">
        {w.reason ? <div className="msg-text">理由：{w.reason}</div> : <div className="muted">没有写理由</div>}
        <LazyFold summary={<span>前后对比</span>}>{() => <WriteDiff writeId={w.id} />}</LazyFold>
      </div>
    </div>
  );
}
