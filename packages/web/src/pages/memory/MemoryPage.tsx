// SPDX-License-Identifier: GPL-3.0-or-later
// 记忆页（m3-spec 3.6、9.2，#/memory）：左边 Dot 列表（总 Dot 在前）和"用户档案"；
// 选了 Dot：中间记忆列表（搜索、类型筛选、排序、显示已删除），右边全文、编辑、删除、历史和"Dot 看到的索引"；
// 选了用户档案：编辑、确认、历史（ProfileView.tsx）。
import { useState } from "react";
import type { DotListItem, MemoryListItem, MemoryType } from "@opendots/contracts";
import type { MemoryListFilter } from "../../api/keys.ts";
import { useDots, useMemories, useMemoryIndex } from "../../api/queries.ts";
import { Empty, ErrorBox, Loading, StatusBadge, Time } from "../../components/ui.tsx";
import { dotStatus, label, memoryType } from "../../i18n/zh.ts";
import { links } from "../../lib/router.ts";
import type { MemoryTarget, Route } from "../../lib/router.ts";
import { sortDots } from "../dots/DotsPage.tsx";
import { LazyFold, RepoLagBanner, WriteHistory } from "./MemoryBits.tsx";
import { MemoryDetailView, NewMemoryForm } from "./MemoryDetail.tsx";
import { ProfileView } from "./ProfileView.tsx";

const TYPES = Object.keys(memoryType) as MemoryType[];
const SORTS = [
  { value: "updated", label: "最近更新的在前" },
  { value: "used", label: "用得多的在前" },
  { value: "title", label: "按标题" },
] as const;

/** 搜索时多一个"按相关程度"（服务端带 q 不带 sort 时的顺序），也是搜索时的默认。 */
const RELEVANCE = { value: "relevance", label: "按相关程度" } as const;

function TargetList({ target }: { target: MemoryTarget }) {
  const dots = useDots();
  const items = sortDots(dots.data?.items ?? []);
  const selectedDot = target.kind === "dot" ? target.dotId : null;
  return (
    <aside className="column side left" style={{ padding: 0 }}>
      <div className="column-head">
        <h2>记忆</h2>
        <span className="spacer" />
        <a href={links.settings("memory")}>设置</a>
      </div>
      <ul className="list">
        <li>
          <a href={links.profile()} className={target.kind === "profile" ? "active" : undefined}>
            <div className="title">
              <span>用户档案</span>
            </div>
            <div className="sub">
              <span>所有 Dot 都能看到，你和总 Dot 能改</span>
            </div>
          </a>
        </li>
      </ul>
      {dots.isPending ? (
        <Loading />
      ) : dots.error ? (
        <div style={{ padding: 8 }}>
          <ErrorBox error={dots.error} />
        </div>
      ) : items.length === 0 ? (
        <Empty>还没有 Dot</Empty>
      ) : (
        <ul className="list">
          {items.map((d: DotListItem) => (
            <li key={d.id}>
              <a href={links.memoryOf(d.id)} className={d.id === selectedDot ? "active" : undefined}>
                <div className="title">
                  <span>{d.name}</span>
                  {d.role === "chief" && <span className="tag">总 Dot</span>}
                </div>
                <div className="sub">
                  <StatusBadge status={d.status} text={label(dotStatus, d.status)} />
                </div>
              </a>
            </li>
          ))}
        </ul>
      )}
    </aside>
  );
}

function MemoryRow({ m, dotId, selected }: { m: MemoryListItem; dotId: string; selected: boolean }) {
  return (
    <li>
      <a href={links.memoryOf(dotId, m.id)} className={selected ? "active" : undefined} title={m.description}>
        <div className="title">
          <span style={m.status === "deleted" ? { textDecoration: "line-through" } : undefined}>{m.title}</span>
        </div>
        <div className="sub">
          <span className="tag">{label(memoryType, m.type)}</span>
          {m.status === "deleted" && <span className="tag danger">已删除</span>}
          <span title="被 memory_view 读过的次数">用过 {m.useCount} 次</span>
          {m.updatedBy === "user" && <span>你改过</span>}
          <span className="spacer" />
          <Time iso={m.updatedAt} />
        </div>
      </a>
    </li>
  );
}

/**
 * 实际用的排序：没选过（""）时，搜索按相关程度、不搜索按最近更新；不搜索时选过的"按相关程度"不算数。
 */
export function effectiveMemorySort(q: string, sort: string): string {
  const searching = q.trim() !== "";
  if (!sort) return searching ? RELEVANCE.value : "updated";
  if (sort === RELEVANCE.value && !searching) return "updated";
  return sort;
}

/**
 * 列表的筛选：搜索框、类型、排序、显示已删除。sort 是 effectiveMemorySort 的结果。
 * 服务端不带 sort 时：带 q 按相关程度，不带 q 按最近更新；所以只有这两种情况省掉 sort，其余都明确带上
 * （搜索时选"最近更新的在前"要带 sort=updated，不然回来的是相关程度的顺序）。
 */
export function memoryListFilter(q: string, type: string, sort: string, showDeleted: boolean): MemoryListFilter {
  const f: MemoryListFilter = {};
  const query = q.trim();
  if (query) f.q = query;
  if (type) f.type = type;
  if (sort && sort !== RELEVANCE.value && !(sort === "updated" && !query)) f.sort = sort;
  if (showDeleted) f.status = "live,deleted";
  return f;
}

function DotMemories({ target, chiefId, dotName }: { target: Extract<MemoryTarget, { kind: "dot" }>; chiefId: string | null; dotName: string }) {
  const [q, setQ] = useState("");
  const [type, setType] = useState("");
  const [sort, setSort] = useState("");
  const [showDeleted, setShowDeleted] = useState(false);
  const shownSort = effectiveMemorySort(q, sort);
  const sorts = q.trim() ? [RELEVANCE, ...SORTS] : SORTS;
  const filter = memoryListFilter(q, type, shownSort, showDeleted);
  const memories = useMemories(target.dotId, filter);
  const items = memories.data?.items ?? [];
  const { dotId, memoryId } = target;
  return (
    <>
      <aside className="column side" style={{ padding: 0 }}>
        <div className="column-head">
          <h2>{dotName}</h2>
          <span className="muted small">{memories.isPending ? "" : `${items.length} 条`}</span>
          <span className="spacer" />
          <a href={links.memoryOf(dotId, null, true)} className={target.history && !memoryId ? "active" : undefined}>
            历史
          </a>
          <a href={links.newMemory(dotId)} className={target.creating ? "active" : undefined}>
            新建
          </a>
        </div>
        <div style={{ display: "grid", gap: 6, padding: 8, borderBottom: "1px solid var(--border)" }}>
          <input type="search" aria-label="搜索记忆" placeholder="搜索标题、描述和正文" value={q} maxLength={200} onChange={(e) => setQ(e.target.value)} />
          <select aria-label="按类型筛选" value={type} onChange={(e) => setType(e.target.value)}>
            <option value="">全部类型</option>
            {TYPES.map((t) => (
              <option key={t} value={t}>
                {memoryType[t]}
              </option>
            ))}
          </select>
          <select aria-label="排序" value={shownSort} onChange={(e) => setSort(e.target.value)}>
            {sorts.map((s) => (
              <option key={s.value} value={s.value}>
                {s.label}
              </option>
            ))}
          </select>
          <label className="check">
            <input type="checkbox" checked={showDeleted} onChange={(e) => setShowDeleted(e.target.checked)} />
            <span>显示已删除的</span>
          </label>
        </div>
        {memories.isPending ? (
          <Loading />
        ) : memories.error ? (
          <div style={{ padding: 8 }}>
            <ErrorBox error={memories.error} />
          </div>
        ) : items.length === 0 ? (
          <Empty>{filter.q ? "没有找到" : "还没有记忆。Dot 用 memory_create 记下以后用得上的东西，你也可以点\"新建\"。"}</Empty>
        ) : (
          <ul className="list">
            {items.map((m) => (
              <MemoryRow key={m.id} m={m} dotId={dotId} selected={m.id === memoryId} />
            ))}
          </ul>
        )}
      </aside>
      <section className="column">
        <div className="page">
          <RepoLagBanner scope={dotId} />
          {target.creating ? (
            <NewMemoryForm dotId={dotId} />
          ) : memoryId ? (
            <MemoryDetailView key={memoryId} dotId={dotId} memoryId={memoryId} history={target.history} chiefId={chiefId} />
          ) : target.history ? (
            <>
              <div className="page-head">
                <h1>{dotName} 的记忆历史</h1>
              </div>
              <WriteHistory filter={{ scope: dotId }} chiefId={chiefId} />
            </>
          ) : (
            <>
              <div className="page-head">
                <h1>{dotName} 的记忆</h1>
              </div>
              <p className="muted small">从左边选一条看全文、修改或删除。记忆的增删改都在这里做，请不要直接改数据目录里的文件（不会读回来）。</p>
              <MemoryIndexFold dotId={dotId} />
            </>
          )}
        </div>
      </section>
    </>
  );
}

/** "Dot 看到的索引"（m3-spec 4.4、9.2）：现在生成的，和系统提示词里的格式一样。展开时才拉。 */
export function MemoryIndexFold({ dotId }: { dotId: string }) {
  return (
    <LazyFold summary={<span>Dot 看到的索引</span>}>{() => <MemoryIndexBody dotId={dotId} />}</LazyFold>
  );
}

function MemoryIndexBody({ dotId }: { dotId: string }) {
  const index = useMemoryIndex(dotId, true);
  if (index.isPending) return <Loading />;
  if (index.error) return <ErrorBox error={index.error} />;
  const d = index.data;
  return (
    <>
      <div className="muted small">
        共 {d.total} 条，索引里列了 {d.shown} 条（{d.bytes} 字节）{d.truncated ? "，超出上限的没有列进去，Dot 要用 memory_search 才找得到" : ""}。
        会话中途写的记忆要到下次压缩或新开会话时才进系统提示词。
      </div>
      <pre>{d.text || "（空）"}</pre>
    </>
  );
}

export function MemoryPage({ route }: { route: Extract<Route, { page: "memory" }> }) {
  const { target } = route;
  const dots = useDots();
  const list = dots.data?.items ?? [];
  const chiefId = list.find((d) => d.role === "chief")?.id ?? null;
  const dot = target.kind === "dot" ? list.find((d) => d.id === target.dotId) : undefined;
  return (
    <div className="split memory">
      <TargetList target={target} />
      {target.kind === "profile" ? (
        <section className="column wide">
          <ProfileView history={target.history} chiefId={chiefId} />
        </section>
      ) : target.kind === "dot" ? (
        <DotMemories key={target.dotId} target={target} chiefId={chiefId} dotName={dot?.name ?? target.dotId} />
      ) : (
        <section className="column wide">
          <Empty>从左边选一个 Dot 看它的记忆，或者选"用户档案"。</Empty>
        </section>
      )}
    </div>
  );
}
