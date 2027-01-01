// SPDX-License-Identifier: GPL-3.0-or-later
// 记忆页（m3-spec 3.6、9.2，#/memory）：照设计样稿 v2 的 memory.html，一栏 960 宽。
// 顶上一排标签：“全部”和每个 Dot（总 Dot 在前，带条数），最后是“用户档案”；右边搜索框。
// 下面一行是类型筛选、排序、显示已删除的，和这个 Dot 的“写入历史”。
// 列表一行一条：标题，下面一行是所属 Dot、类型、用过几次（用过才写）、时间（“今天 09:57”）；修改、删除收在每行的“…”菜单里，只在悬停或聚焦时出现。
// 点一条在右边抽屉里看全文、修改、删除、这一条的历史（MemoryDetail.tsx）；“添加记忆”也在抽屉里写。
// 用户档案：编辑、确认、历史（ProfileView.tsx）。
import { useState } from "react";
import { useQueries } from "@tanstack/react-query";
import type { DotListItem, MemoryListItem, MemoryType } from "@opendots/contracts";
import type { ListPage, MemoryListFilter } from "../../api/keys.ts";
import { qk } from "../../api/keys.ts";
import { useDot, useDots, useMemoryIndex } from "../../api/queries.ts";
import { useServices } from "../../api/services.ts";
import { ButtonLink } from "../../components/Button.tsx";
import { SearchBox } from "../../components/Controls.tsx";
import { Drawer, DrawerPanel } from "../../components/Drawer.tsx";
import { EmptyState, ListLayout, Section } from "../../components/Layout.tsx";
import { Menu } from "../../components/Menu.tsx";
import { Tag } from "../../components/Status.tsx";
import { ErrorBox, Loading } from "../../components/ui.tsx";
import { label, memoryType, t } from "../../i18n/zh.ts";
import { links, navigate } from "../../lib/router.ts";
import type { Route } from "../../lib/router.ts";
import { sortDots } from "../dots/DotsPage.tsx";
import { When } from "../dots/When.tsx";
import { LazyFold, RepoLagBanner, WriteHistory } from "./MemoryBits.tsx";
import { DeleteMemoryDialog, MemoryDetailView, NewMemoryForm } from "./MemoryDetail.tsx";
import { ManagedMemoryArchive } from "./ManagedMemoryArchive.tsx";
import { ExperienceArchive } from "./ExperiencePanel.tsx";
import { ProfileView } from "./ProfileView.tsx";

const TYPES = Object.keys(memoryType) as MemoryType[];
const SORTS = [
  { value: "updated", label: "最近更新的在前" },
  { value: "used", label: "用得多的在前" },
  { value: "title", label: "按标题" },
] as const;

/** 搜索时多一个"按相关程度"（服务端带 q 不带 sort 时的顺序），也是搜索时的默认。 */
const RELEVANCE = { value: "relevance", label: "按相关程度" } as const;

/** 列表看的是“全部”还是某个 Dot。 */
type ListScope = "all" | string;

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

/**
 * “全部”：把各个 Dot 的列表（服务端已经按 sort 排好）合成一个。
 * 相关程度没法跨 Dot 比，就按 Dot 的先后接起来；其余按同样的规则重排。
 */
function mergeMemoryLists(lists: readonly (readonly MemoryListItem[])[], sort: string): MemoryListItem[] {
  const all = lists.flat();
  if (sort === "used") return [...all].sort((a, b) => b.useCount - a.useCount || b.updatedAt.localeCompare(a.updatedAt));
  if (sort === "title") return [...all].sort((a, b) => a.title.localeCompare(b.title, "zh-CN"));
  if (sort === "updated") return [...all].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return all;
}

/** 每个 Dot 的记忆列表，按同一个筛选一起拉（和 useMemories 同一个缓存键）。 */
function useAllMemories(dotIds: readonly string[], filter: MemoryListFilter) {
  const { api } = useServices();
  return useQueries({
    queries: dotIds.map((id) => ({
      queryKey: qk.memories(id, filter),
      queryFn: () => api.get<ListPage<MemoryListItem>>(`/dots/${encodeURIComponent(id)}/memories`, filter),
    })),
  });
}

function MemoryRow({
  m,
  archived,
  dotName,
  selected,
  onEdit,
  onDelete,
}: {
  m: MemoryListItem;
  archived: boolean;
  /** “全部”里才给：下面一行先写所属 Dot。 */
  dotName: string | null;
  selected: boolean;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const deleted = m.status === "deleted";
  return (
    <div className={`mem-row${selected ? " is-selected" : ""}${deleted ? " is-deleted" : ""}`}>
      <a className="mem-main" href={links.memoryOf(m.dotId, m.id)} title={m.description} aria-current={selected ? "true" : undefined}>
        <span className="mem-text">
          <span className="mem-title">{m.title}</span>
          {deleted && <Tag>已删除</Tag>}
        </span>
        <span className="mem-sub">
          {dotName && (
            <>
              <span>{dotName}</span>
              <span className="req-sep" aria-hidden="true">·</span>
            </>
          )}
          <span>{label(memoryType, m.type)}</span>
          {/* 没被读过的不写“用过 0 次”（一列表都是 0 就成了噪音）；详情抽屉的“使用”一行照样写 */}
          {m.useCount > 0 && (
            <>
              <span className="req-sep" aria-hidden="true">·</span>
              <span title="被 memory_view 读过的次数">用过 {m.useCount} 次</span>
            </>
          )}
          {m.updatedBy === "user" && (
            <>
              <span className="req-sep" aria-hidden="true">·</span>
              <span>你改过</span>
            </>
          )}
          <span className="req-sep" aria-hidden="true">·</span>
          <When iso={m.updatedAt} />
        </span>
      </a>
      <Menu
        size="sm"
        label="操作"
        className="mem-menu"
        items={
          deleted
            ? [{ label: archived ? "历史" : "历史（可以撤销删除）", icon: "clock", href: links.memoryOf(m.dotId, m.id, true) }]
            : [
                !archived && { label: t.common.edit, icon: "edit", onSelect: onEdit },
                { label: t.common.remove, icon: "trash", danger: true, onSelect: onDelete },
              ]
        }
      />
    </div>
  );
}

/** "Dot 看到的索引"（m3-spec 4.4、9.2）：现在生成的，和系统提示词里的格式一样。展开时才拉。 */
export function MemoryIndexFold({ dotId }: { dotId: string }) {
  return <LazyFold summary={<span>Dot 看到的索引</span>}>{() => <MemoryIndexBody dotId={dotId} />}</LazyFold>;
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
      <pre className="mem-index">{d.text || "（空）"}</pre>
    </>
  );
}

/** 顶上的一排标签：全部、每个 Dot（总 Dot 在前）、用户档案。 */
function MemoryTabs({ dots, scope, profile, counts }: { dots: readonly DotListItem[]; scope: ListScope; profile: boolean; counts: ReadonlyMap<string, number> }) {
  const total = dots.every((d) => counts.has(d.id)) ? dots.reduce((n, d) => n + (counts.get(d.id) ?? 0), 0) : null;
  const tab = (active: boolean) => `tab${active ? " is-active" : ""}`;
  return (
    <nav className="tabs mem-tabs" aria-label="看谁的记忆">
      <a href={links.memory()} className={tab(!profile && scope === "all")} aria-current={!profile && scope === "all" ? "page" : undefined}>
        <span>全部</span>
        {total !== null && <span className="n">{total}</span>}
      </a>
      {dots.map((d) => {
        const active = !profile && scope === d.id;
        const n = counts.get(d.id);
        return (
          <a key={d.id} href={links.memoryOf(d.id)} className={tab(active)} aria-current={active ? "page" : undefined}>
            <span>{d.name}</span>
            {n !== undefined && <span className="n">{n}</span>}
          </a>
        );
      })}
      <span className="mem-tabs-sep" aria-hidden="true" />
      <a href={links.profile()} className={tab(profile)} aria-current={profile ? "page" : undefined} title="所有 Dot 都能看到，你和总 Dot 能改">
        <span>用户档案</span>
      </a>
    </nav>
  );
}

export function MemoryPage({ route }: { route: Extract<Route, { page: "memory" }> }) {
  const { target } = route;
  const dots = useDots();
  const list = sortDots(dots.data?.items ?? []);
  const chiefId = list.find((d) => d.role === "chief")?.id ?? null;
  // 已归档的 Dot 不在活跃列表里。按原编号查详情，不能把旧链接的操作转给同名新 Dot。
  const ids = list.map((d) => d.id);
  const missingId = target.kind === "dot" && dots.data && !ids.includes(target.dotId) ? target.dotId : null;
  const missing = useDot(missingId);
  const archived = !!missing.data?.archivedAt;
  const nameOf = (id: string) => list.find((d) => d.id === id)?.name ?? (missing.data?.id === id ? missing.data.name : id);

  // 筛选放在页上：换标签时不丢
  const [q, setQ] = useState("");
  const [type, setType] = useState("");
  const [sort, setSort] = useState("");
  const [showDeleted, setShowDeleted] = useState(false);
  // 正在修改的那一条（抽屉里显示表单）；列表行的“…”菜单里点“修改”也设它
  const [editId, setEditId] = useState<string | null>(null);
  // 列表行的“…”菜单里点了“删除”、等确认的那一条
  const [deleting, setDeleting] = useState<MemoryListItem | null>(null);

  // 列表看的是谁：#/memory 是全部，#/memory/<dot> 是那个 Dot；打开一条（或新建）时列表保持原样，
  // 所以从“全部”点开一条，左边还是全部。记住上一次的列表（渲染时调整状态，React 文档的写法）。
  const listNow: ListScope | null =
    target.kind !== "dot" ? "all" : !target.memoryId && !target.creating ? target.dotId : null;
  const [lastList, setLastList] = useState<ListScope>(listNow ?? (target.kind === "dot" ? target.dotId : "all"));
  if (listNow !== null && listNow !== lastList) setLastList(listNow);
  const scope: ListScope =
    missingId ?? listNow ?? (target.kind === "dot" ? (lastList === "all" || lastList === target.dotId ? lastList : target.dotId) : lastList);
  const profile = target.kind === "profile";
  const dotHistory = target.kind === "dot" && target.history && !target.memoryId;

  const shownSort = effectiveMemorySort(q, sort);
  const sorts = q.trim() ? [RELEVANCE, ...SORTS] : SORTS;
  const filter = memoryListFilter(q, type, shownSort, showDeleted);
  // 链接指向的 Dot 不在 Dot 列表里（比如列表还没更新）：照样拉它的记忆，只是没有标签
  const extraId = scope !== "all" && !dots.isPending && !ids.includes(scope) ? scope : null;
  const results = useAllMemories(extraId ? [...ids, extraId] : ids, filter);
  const counts = new Map<string, number>();
  results.forEach((r, i) => {
    if (r.data && ids[i]) counts.set(ids[i], r.data.items.length);
  });

  // 当前列表要的那几个查询（“全部”只合 Dot 列表里的）
  const scoped = scope === "all" ? results.slice(0, ids.length) : results.filter((_, i) => (i < ids.length ? ids[i] : extraId) === scope);
  const pending = dots.isPending || scoped.some((r) => r.isPending);
  const errors = scoped.map((r) => r.error).filter(Boolean);
  const items =
    scope === "all" ? mergeMemoryLists(scoped.map((r) => r.data?.items ?? []), shownSort) : (scoped[0]?.data?.items ?? []);

  // 抽屉：打开一条记忆，或者新建
  const listHref = scope === "all" ? links.memory() : links.memoryOf(scope);
  const closeDrawer = () => {
    setEditId(null);
    navigate(listHref);
  };
  if (target.kind === "dot") {
    if (dots.isPending || (missingId && missing.isPending)) return <Loading />;
    if (dots.error || missing.error) return <ErrorBox error={dots.error ?? missing.error} />;
  }
  const newDot = archived ? null : scope !== "all" ? scope : (list[0]?.id ?? null);

  let drawerBody = null;
  if (target.kind === "dot" && target.creating && !archived) {
    drawerBody = (
      <DrawerPanel kicker="记忆" title="新建记忆">
        <NewMemoryForm dotId={target.dotId} dots={list} cancelHref={listHref} />
      </DrawerPanel>
    );
  } else if (target.kind === "dot" && target.memoryId) {
    const memoryId = target.memoryId;
    drawerBody = (
      <MemoryDetailView
        key={memoryId}
        dotId={target.dotId}
        memoryId={memoryId}
        history={target.history}
        chiefId={chiefId}
        dotName={nameOf(target.dotId)}
        archived={archived}
        editing={editId === memoryId}
        onEditingChange={(e) => setEditId(e ? memoryId : null)}
      />
    );
  }

  return (
    <ListLayout
      title="记忆"
      actions={
        <>
          <ButtonLink variant="ghost" icon="sliders" href={links.settings("memory")}>
            记忆设置
          </ButtonLink>
          {newDot && (
            <ButtonLink variant="primary" icon="plus" href={links.newMemory(newDot)}>
              添加记忆
            </ButtonLink>
          )}
        </>
      }
      drawer={
        <Drawer open={drawerBody !== null} onClose={closeDrawer} label="记忆">
          {drawerBody}
        </Drawer>
      }
    >
      <div className="mem-page">
        {!profile && !dotHistory && <ManagedMemoryArchive key={scope} dotId={scope === "all" ? undefined : scope} />}
        {!profile && !dotHistory && <ExperienceArchive key={`experience:${scope}`} dotId={scope === "all" ? undefined : scope} />}
        {dots.error && !profile ? (
          <ErrorBox error={dots.error} />
        ) : !profile && !dots.isPending && list.length === 0 && scope === "all" ? (
          <EmptyState
            icon="book"
            title="还没有 Dot"
            action={
              <>
                <ButtonLink href={links.newDot()}>新建 Dot</ButtonLink>
                <ButtonLink variant="ghost" href={links.profile()}>
                  用户档案
                </ButtonLink>
              </>
            }
          >
            记忆是每个 Dot 自己的。先建一个 Dot，它在对话里会把以后用得上的东西记下来。
          </EmptyState>
        ) : (
          <>
            {!profile && (scope === "all" ? list.map((d) => <RepoLagBanner key={d.id} scope={d.id} name={d.name} />) : <RepoLagBanner scope={scope} />)}
            <div className="toolbar mem-toolbar">
              <MemoryTabs dots={list} scope={scope} profile={profile} counts={counts} />
              {!profile && !dotHistory && (
                <SearchBox className="push" value={q} onChange={(v) => setQ(v.slice(0, 200))} placeholder="搜索记忆" label="搜索标题、描述和正文" />
              )}
            </div>
            {archived && (
              <p className="notice info">
                「{nameOf(scope)}」已归档。可以查看或删除记忆，删除后保留历史且无法撤销。要清理历史中的敏感内容，请用<a href={links.settings("purge")}>清除泄露</a>。
              </p>
            )}
            {profile ? (
              <ProfileView history={target.history} chiefId={chiefId} />
            ) : dotHistory ? (
              <Section
                title={`${nameOf(scope)} 的写入历史`}
                desc={archived ? "每次新建、修改、删除都保留记录。" : "每一次新建、修改、删除都有一条；撤销是再写一次，把它恢复成那次之前的样子。"}
                actions={
                  <a className="mem-filters-link" href={links.memoryOf(scope)}>
                    回到记忆列表
                  </a>
                }
              >
                <WriteHistory filter={{ scope }} chiefId={chiefId} archived={archived} />
              </Section>
            ) : (
              <>
                <div className="mem-filters">
                  <select className="filter" aria-label="按类型筛选" value={type} onChange={(e) => setType(e.target.value)}>
                    <option value="">全部类型</option>
                    {TYPES.map((ty) => (
                      <option key={ty} value={ty}>
                        {memoryType[ty]}
                      </option>
                    ))}
                  </select>
                  <select className="filter" aria-label="排序" value={shownSort} onChange={(e) => setSort(e.target.value)}>
                    {sorts.map((s) => (
                      <option key={s.value} value={s.value}>
                        {s.label}
                      </option>
                    ))}
                  </select>
                  <label className="check mem-check">
                    <input type="checkbox" checked={showDeleted} onChange={(e) => setShowDeleted(e.target.checked)} />
                    <span>显示已删除的</span>
                  </label>
                  {scope !== "all" && (
                    <a className="mem-filters-link" href={links.memoryOf(scope, null, true)}>
                      写入历史
                    </a>
                  )}
                </div>
                {!archived && <p className="page-note">Dot 在对话里自己存的、你写的记忆。改了或删了，从它的下一轮对话起生效；直接改数据目录里的文件不会读回来。</p>}
                {errors.map((e, i) => (
                  <ErrorBox key={i} error={e} />
                ))}
                {pending ? (
                  <Loading />
                ) : items.length === 0 ? (
                  <EmptyState icon="book" title={filter.q || filter.type ? "没有找到" : "还没有记忆"}>
                    {filter.q || filter.type ? "换个词或类型试试。" : archived ? "可以勾选“显示已删除的”查看历史记录。" : "Dot 用 memory_create 记下以后用得上的东西，你也可以点“添加记忆”。"}
                  </EmptyState>
                ) : (
                  <div className="mem-list" role="list" aria-label="记忆">
                    {items.map((m) => (
                      <div role="listitem" key={m.id}>
                        <MemoryRow
                          m={m}
                          archived={archived}
                          dotName={scope === "all" ? nameOf(m.dotId) : null}
                          selected={target.kind === "dot" && target.memoryId === m.id}
                          onEdit={() => {
                            setEditId(m.id);
                            navigate(links.memoryOf(m.dotId, m.id));
                          }}
                          onDelete={() => setDeleting(m)}
                        />
                      </div>
                    ))}
                  </div>
                )}
                {scope !== "all" && !archived && (
                  <div className="mem-index-fold">
                    <MemoryIndexFold dotId={scope} />
                  </div>
                )}
              </>
            )}
          </>
        )}
      </div>
      <DeleteMemoryDialog memory={deleting} archived={!!deleting && !ids.includes(deleting.dotId)} onClose={() => setDeleting(null)} />
    </ListLayout>
  );
}
