// SPDX-License-Identifier: GPL-3.0-or-later
// SSE 事件 → 本地缓存（m1-spec 8：SSE 事件到达时按序号更新本地缓存）。
// planCacheOps 是纯函数：事件带的多是实体完整快照，按编号覆盖到对应的单个实体和各个列表里；
// 认不出、或者改写了历史的事件（重启对账、清除泄露）直接让全部查询重新拉取。
import type { InfiniteData, QueryClient, QueryKey } from "@tanstack/react-query";
import type { DotHierarchy, StoredEvent } from "@opendots/contracts";
import { patchHierarchy } from "../lib/hierarchy.ts";
import type { HierarchyChange } from "../lib/hierarchy.ts";
import { isUntrackedAgent } from "../lib/status.ts";
import { qk } from "./keys.ts";
import type { ListFilter, ListName, ListPage } from "./keys.ts";

export type Entity = Record<string, unknown>;

export type CacheOp =
  /** 列表 [name, filter]：快照符合筛选条件就按编号替换或追加，不符合就移出。 */
  | { op: "list"; name: ListName; idField: string; entity: Entity }
  /** 单个实体。ifPresent：缓存里没有就不写（没人看过的不必建缓存）。 */
  | { op: "entity"; key: QueryKey; entity: Entity; ifPresent: boolean }
  /** 分页列表（useInfiniteQuery）：已有的替换；已经读到末尾的，追加到最后一页。 */
  | { op: "paged"; key: QueryKey; idField: string; orderField: string; entity: Entity }
  /** 分页列表里按编号改几个字段。 */
  | { op: "pagedPatch"; key: QueryKey; idField: string; id: unknown; patch: Entity }
  /** 单个对象改几个字段（缓存里有才改）。 */
  | { op: "patch"; key: QueryKey; patch: Entity }
  /** 列表 [name, *] 里按编号改几个字段（比如 Dot 列表的 toolsetVersion，快照里没有它）。 */
  | { op: "listPatch"; name: ListName; idField: string; id: unknown; patch: Entity }
  /**
   * 列表 [name, *] 里这一条的某些字段和快照不一样时，整个列表重新拉（列表上有服务端按这些字段算出来的值，
   * 比如 Dot 列表的 compactionTrigger 跟着模型和当前会话变）。要排在合并快照的 list 之前（比的是合并前的旧值）；
   * 重新拉放到这一批都做完之后，免得后面的 setQueryData 把"已过期"又清掉。
   */
  | { op: "listRefetchIfChanged"; name: ListName; idField: string; id: unknown; fields: Entity }
  /** 单个对象里的一个子列表（任务单详情的 agents、infoTasks、dotMails）：缓存里有才按编号替换或追加。 */
  | { op: "child"; key: QueryKey; field: string; idField: string; entity: Entity }
  /** 列表 [name, *] 里按编号拿掉一条（删掉的外部智能体条目）。 */
  | { op: "listRemove"; name: ListName; idField: string; id: unknown }
  /** 单个对象里的子列表按编号拿掉一条（GET /system 的 runtimes）。 */
  | { op: "childRemove"; key: QueryKey; field: string; idField: string; id: unknown }
  /** 层级图就地修补（lib/hierarchy.ts），认不出时重新拉。 */
  | { op: "hierarchy"; change: HierarchyChange }
  /** 重新拉取；key 为 null 表示全部。 */
  | { op: "invalidate"; key: QueryKey | null };

function entityOps(listName: ListName, key: QueryKey, entity: Entity): CacheOp[] {
  return [
    { op: "list", name: listName, idField: "id", entity },
    { op: "entity", key, entity, ifPresent: true },
  ];
}

/** 挂在任务单上的子实体：写进那张单的详情（WorkOrderDetail）。 */
function detailChild(workOrderId: string | null, field: "agents" | "infoTasks" | "dotMails", entity: Entity): CacheOp[] {
  return workOrderId ? [{ op: "child", key: qk.workOrder(workOrderId), field, idField: "id", entity }] : [];
}

/**
 * 记了一笔花费：花费卡、按 Dot 汇总的花费重拉（m5-spec 6.3）。平台总的上限看全部 Dot，别的 Dot 的花费卡上也有它，所以不按 Dot 筛
 * （只有开着的才真的去拉）。
 */
/** 外部大脑的会话（老事件没有 brain 字段，算 API 大脑）。 */
function isExternalSession(s: { brain?: { kind: string } }): boolean {
  return !!s.brain && s.brain.kind !== "api";
}

function costOps(): CacheOp[] {
  return [
    { op: "invalidate", key: qk.dotCosts() },
    { op: "invalidate", key: qk.costs() },
  ];
}

export function planCacheOps(event: StoredEvent): CacheOp[] {
  const body = event.body;
  switch (body.type) {
    case "skill_package.updated":
      return entityOps("skillPackages", qk.skillPackage(body.payload.id), body.payload);
    case "model_profile.updated":
      return entityOps("modelProfiles", qk.modelProfile(body.payload.id), body.payload);
    case "model_profile.deleted":
      return [{ op: "listRemove", name: "modelProfiles", idField: "id", id: body.payload.id }, { op: "invalidate", key: qk.modelProfile(body.payload.id) }];
    case "workflow.updated":
      return [...entityOps("workflows", qk.workflow(body.payload.id), body.payload), { op: "invalidate", key: qk.workOrder(body.payload.workOrderId) }];
    case "workflow_artifact.recorded":
      return entityOps("workflowArtifacts", qk.workflowArtifact(body.payload.id), body.payload);
    case "project.created":
    case "project.updated":
      return entityOps("projects", qk.project(body.payload.id), body.payload);
    case "command_config.updated":
      return [{ op: "list", name: "commandConfigs", idField: "id", entity: body.payload }];
    case "dot.created":
      // 新 Dot 的快照里没有列表上服务端算的字段（toolsetVersion、compactionTrigger）：列表重新拉
      return [
        ...entityOps("dots", qk.dot(body.payload.id), body.payload),
        { op: "hierarchy", change: { kind: "dot", entity: body.payload } },
        { op: "invalidate", key: qk.dots() },
      ];
    case "dot.updated": {
      const d = body.payload;
      if (d.archivedAt) return [
        { op: "invalidate", key: qk.quotas() },
        { op: "listRemove", name: "dots", idField: "id", id: d.id },
        { op: "entity", key: qk.dot(d.id), entity: d, ifPresent: true },
        { op: "invalidate", key: qk.archivedDots() },
        { op: "invalidate", key: qk.hierarchy() },
        { op: "invalidate", key: qk.dots() },
      ];
      return [
        // 压缩触发点按模型的上下文窗口算，没有当前会话时为 null（m3-spec 7.1）：这两样变了就重新拉 Dot 列表；
        // 外部大脑的窗口覆盖改了（只改窗口不接替，m5-spec 2.11）触发点马上变，大脑变了也重新拉
        { op: "listRefetchIfChanged", name: "dots", idField: "id", id: d.id, fields: { model: d.model, currentSessionId: d.currentSessionId, brain: d.brain } },
        ...entityOps("dots", qk.dot(d.id), d),
        { op: "hierarchy", change: { kind: "dot", entity: d } },
        // 里程碑 5：上限、放行、暂停的周期在 Dot 上，花费卡跟着重拉；大脑、会话变了大脑卡片重拉（只有开着的才真的去拉）
        { op: "invalidate", key: qk.dotCosts(d.id) },
        { op: "invalidate", key: qk.dotBrain(d.id) },
        { op: "invalidate", key: qk.quotas() },
      ];
    }
    case "dot_session.started": {
      // 新开的会话就是这个 Dot 的当前会话：Dot 列表和层级图里的 toolsetVersion 跟着变（m2-spec 3.6）。
      const s = body.payload;
      return [
        { op: "list", name: "dotSessions", idField: "id", entity: s },
        { op: "listPatch", name: "dots", idField: "id", id: s.dotId, patch: { toolsetVersion: s.toolsetVersion } },
        { op: "hierarchy", change: { kind: "session", entity: s } },
        // 外部大脑的会话（m5-spec 2.2）：大脑卡片上的会话、线程、读数跟着变
        ...(isExternalSession(s) ? [{ op: "invalidate" as const, key: qk.dotBrain(s.dotId) }] : []),
      ];
    }
    case "dot_session.ended":
    case "dot_session.updated":
      // 外部大脑的读数（usage、窗口、线程编号）在会话上（m5-spec 2.2）：大脑卡片重拉
      return [
        { op: "list", name: "dotSessions", idField: "id", entity: body.payload },
        ...(isExternalSession(body.payload) ? [{ op: "invalidate" as const, key: qk.dotBrain(body.payload.dotId) }] : []),
      ];
    // 里程碑 5（m5-spec 6.1）：一轮记了花费，这个 Dot 的花费卡、总的花费重拉
    case "dot.turn.updated":
      return costOps();
    case "dot.message.appended": {
      const m = body.payload;
      return [{ op: "paged", key: qk.dotMessages(m.dotId, m.sessionId), idField: "ordinal", orderField: "ordinal", entity: m }];
    }
    case "dot.message.excluded": {
      const p = body.payload;
      return [{ op: "pagedPatch", key: qk.dotMessages(p.dotId, p.sessionId), idField: "ordinal", id: p.ordinal, patch: { excluded: true } }];
    }
    case "delivery.updated":
      return [{ op: "list", name: "deliveries", idField: "id", entity: body.payload }];
    case "work_order.updated":
      // 详情（WorkOrderDetail）合并写入，保留 agents、infoTasks、dotMails。
      return [...entityOps("workOrders", qk.workOrder(body.payload.id), body.payload),
        { op: "hierarchy", change: { kind: "workOrder", entity: body.payload } }];
    case "workspace.updated":
      // 快照里没有磁盘占用；列表合并写入，保留读模型里已有的 diskUsageBytes。
      return [{ op: "list", name: "workspaces", idField: "id", entity: body.payload }];
    case "agent.updated":
      return [
        ...entityOps("agents", qk.agent(body.payload.id), body.payload),
        ...(body.payload.executionKind === "host" ? [{ op: "invalidate" as const, key: qk.agentHostEnvironment(body.payload.id) }] : []),
        ...detailChild(body.payload.workOrderId, "agents", body.payload),
        ...(body.payload.managedReserveUsd ? [{ op: "invalidate" as const, key: ["workOrder"] }] : []),
        { op: "hierarchy", change: { kind: "agent", entity: body.payload } },
      ];
    case "agent_turn.updated": {
      const turn = body.payload;
      return [
        { op: "list", name: "agentTurns", idField: "id", entity: turn },
        { op: "invalidate", key: qk.turnReport(turn.agentId, turn.id) },
        // 里程碑 5（m5-spec 6.2）：这一轮的花费（spend）算在开始时所属的 Dot 上
        ...(turn.spend ? costOps() : []),
        // 任务单详情里平台算好的已花（m5-spec 6.7，审查 WO-1）：按这一轮开始时的归属
        ...(turn.workOrderId && turn.status !== "running" ? [{ op: "invalidate" as const, key: ["workOrder"] }] : []),
        ...(turn.spend && turn.workOrderId && turn.status === "running" ? [{ op: "invalidate" as const, key: qk.workOrder(turn.workOrderId) }] : []),
      ];
    }
    case "item.updated": {
      const item = body.payload;
      return [{ op: "paged", key: qk.agentItems(item.agentId), idField: "id", orderField: "ordinal", entity: item }];
    }
    case "request.updated":
      return [
        { op: "list", name: "requests", idField: "id", entity: body.payload },
        ...(body.payload.autoReview?.startedAt ? costOps() : []),
        ...(body.payload.autoReview?.startedAt && body.payload.autoReview.workOrderId ? [{ op: "invalidate" as const, key: qk.workOrder(body.payload.autoReview.workOrderId) }] : []),
      ];
    case "notification.updated":
      return [{ op: "list", name: "notifications", idField: "id", entity: body.payload }];
    case "check_run.updated":
      return [{ op: "entity", key: qk.checkRun(body.payload.id), entity: body.payload, ifPresent: true }];
    case "merge.updated":
      return [
        ...entityOps("merges", qk.merge(body.payload.id), body.payload),
        ...(body.payload.approval && body.payload.workOrderId ? [{ op: "invalidate" as const, key: qk.workOrder(body.payload.workOrderId) }] : []),
      ];
    // 里程碑 2 的新实体（m2-spec 7.3）。
    case "dot_mail.updated":
      return [
        { op: "list", name: "dotMails", idField: "id", entity: body.payload },
        ...detailChild(body.payload.workOrderId, "dotMails", body.payload),
      ];
    case "info_task.updated": {
      const t = body.payload;
      return [
        ...entityOps("infoTasks", qk.infoTask(t.id), t),
        ...detailChild(t.workOrderId, "infoTasks", t),
        // 工具调用记录、存下的网页列表不发事件；任务每次更新（每次模型请求后的用量）时重新拉。
        { op: "invalidate", key: qk.infoLog(t.id) },
        { op: "invalidate", key: qk.infoPages(t.id) },
        ...(t.startedAt ? costOps() : []),
        // 任务单详情里平台算好的已花（审查 WO-1）：有花费的才重拉
        ...(t.workOrderId && (t.usage?.costUsd ?? 0) > 0 ? [{ op: "invalidate" as const, key: qk.workOrder(t.workOrderId) }] : []),
      ];
    }
    case "settings.updated":
      // Dot 列表的压缩触发点按 usage.* 算（m3-spec 7.1）：设置变了重新拉
      return [
        { op: "entity", key: qk.settings(), entity: body.payload, ifPresent: false },
        { op: "invalidate", key: qk.quotas() },
        { op: "invalidate", key: qk.dots() },
        // 全局的上限、提醒线在设置里（m5-spec 6.4）
        { op: "invalidate", key: qk.dotCosts() },
      ];
    case "system.updated":
      return [{ op: "patch", key: qk.system(), patch: { codex: body.payload.codex } }];
    // 里程碑 3（m3-spec 8.3）。记忆列表有搜索和排序，本地算不准，整个 Dot 的记忆列表重新拉。
    case "memory.updated": {
      const m = body.payload;
      return [
        { op: "invalidate", key: qk.memoriesOf(m.dotId) },
        { op: "patch", key: qk.memory(m.id), patch: { memory: m } },
        { op: "invalidate", key: qk.memoryIndex(m.dotId) },
      ];
    }
    case "memory_usage.updated": {
      const u = body.payload;
      return [
        { op: "invalidate", key: qk.memoriesOf(u.dotId) },
        { op: "patch", key: qk.memory(u.id), patch: { usage: u } },
        // 索引按 max(lastUsedAt, createdAt) 排、超上限截断（m3-spec 4.4）：用过之后顺序会变
        { op: "invalidate", key: qk.memoryIndex(u.dotId) },
      ];
    }
    case "memory_write.recorded":
      // 历史按仓库或者按一条记忆分页，新的在前：重新拉
      return [{ op: "invalidate", key: ["memoryWrites"] }];
    case "memory_repo.updated":
      return [{ op: "list", name: "memoryRepos", idField: "id", entity: body.payload }];
    case "user_profile.updated":
      return [{ op: "entity", key: qk.userProfile(), entity: body.payload, ifPresent: true }];
    case "dot_compaction.updated": {
      // 列表不带摘要全文：合并写入后多出 summary 不影响显示
      const cp = body.payload;
      return [
        { op: "list", name: "dotCompactions", idField: "id", entity: cp },
        { op: "entity", key: qk.dotCompaction(cp.id), entity: cp, ifPresent: true },
      ];
    }
    // 里程碑 4（m4-spec 13.1）：外部智能体条目的快照。条目列表、单个条目和 GET /system 的 runtimes（派 Agent 的表单读它）一起改。
    case "runtime.updated": {
      const rt = body.payload;
      return [
        { op: "list", name: "runtimes", idField: "id", entity: rt },
        { op: "invalidate", key: qk.quotas() },
        { op: "entity", key: qk.runtime(rt.id), entity: rt, ifPresent: true },
        { op: "child", key: qk.system(), field: "runtimes", idField: "id", entity: rt },
        // 大脑卡片上有条目的版本和 dotToolCheck（m5-spec 2.16）
        { op: "invalidate", key: ["dotBrain"] },
      ];
    }
    case "runtime.deleted": {
      const id = body.payload.id;
      return [
        { op: "listRemove", name: "runtimes", idField: "id", id },
        { op: "invalidate", key: qk.quotas() },
        { op: "childRemove", key: qk.system(), field: "runtimes", idField: "id", id },
      ];
    }
    // 里程碑 5（m5-spec 5.5）：令牌的快照不带最后使用时间、配对码到期这些服务端算的字段，列表和这个令牌的操作记录整个重新拉。
    case "api_token.updated":
      return [
        { op: "invalidate", key: qk.apiTokens() },
        { op: "invalidate", key: qk.apiTokenActivity(body.payload.id) },
      ];
    // 里程碑 5（m5-spec 7.1）：列表上有服务端算的时间说法和下一次的本地时间，整个重新拉
    case "schedule.updated":
      return [{ op: "invalidate", key: qk.schedules() }];
    // 里程碑 5（m5-spec 9.6、9.7、10.5）：模式、主密钥编号、旧目录都是服务端按状态算的，密钥库或数据目录和 GET /system 一起重拉
    case "vault.updated":
    case "vault.unlocked":
      return [
        { op: "invalidate", key: qk.vault() },
        { op: "invalidate", key: qk.system() },
      ];
    case "data_dir.updated":
    case "data_dir.moved":
      return [
        { op: "invalidate", key: qk.dataDir() },
        { op: "invalidate", key: qk.system() },
      ];
    // 密钥的名字和密文不显示；密钥库那一节的"密钥个数""还没换的"跟着它变
    case "secret.updated":
      return [{ op: "invalidate", key: qk.quotas() }, { op: "invalidate", key: qk.vault() }];
    // 里程碑 6（m6-spec 4.7）：全局暂停的标记在 GET /system 的 paused 里（每页顶上的横幅、常规页的按钮读它）。
    // 先就地改，横幅马上出现、消失；再重拉一次：这时要是有一个事件之前发出的 GET /system 还没回来，它会被取消重发，
    // 不会拿旧的 paused 盖掉刚改的。Dot、Agent、信息搜集的变化各有自己的事件。
    case "platform.paused":
      return [
        { op: "patch", key: qk.system(), patch: { paused: body.payload } },
        { op: "invalidate", key: qk.system() },
      ];
    case "platform.resumed":
      return [
        { op: "patch", key: qk.system(), patch: { paused: null } },
        { op: "invalidate", key: qk.system() },
      ];
    case "runtime.reconciled":
    case "leak.purged":
      return [{ op: "invalidate", key: null }];
    // 里程碑 7（m7-spec 13.1）：机器页的每一项（MachineView）带着服务端按读模型算的检测表、没确认清掉的进程、实例编号、
    // 排着的动作，事件里的快照没有这些，整个重新拉。服务器上的进程记录、这台机器的动作结束了也重拉（数量、进度跟着变）；
    // 本机的进程、别的动作照旧不管。
    case "machine.updated":
    case "machine.deleted":
    case "remote.instance_created":
      return [{ op: "invalidate", key: qk.machines() }];
    case "process.updated":
      return body.payload.machineId ? [{ op: "invalidate", key: qk.machines() }] : [];
    case "effect.settled":
      return body.payload.effectType.startsWith("machine.") ? [{ op: "invalidate", key: qk.machines() }] : [];
    // 同一条目的多个 Dot 共用额度，已打开的花费卡都重新读快照。
    case "account.updated":
      return [{ op: "invalidate", key: qk.dotCosts() }, { op: "invalidate", key: qk.quotas() }];
    // 不在网页上显示的：看门狗、定时器、冲突预检。
    case "watchdog.fired":
    case "timer.skipped":
    case "conflict_check.recorded":
      return [];
    default:
      return [{ op: "invalidate", key: null }];
  }
}

export function matchesFilter(entity: Entity, filter: ListFilter): boolean {
  for (const [k, v] of Object.entries(filter)) {
    if (v === undefined) continue;
    if (entity[k] !== v) return false;
  }
  return true;
}

type FieldMatcher = (entity: Entity, value: string) => boolean;

/** 不是实体字段的筛选条件：和服务端的查询参数同名（routes.ts 的 READ_ROUTES）。 */
const LIST_MATCHERS: Partial<Record<ListName, Record<string, FieldMatcher>>> = {
  agents: {
    // owner=none：没有 Dot 的。
    owner: (e, v) => v !== "none" || e.dotId === null,
    // untracked=1：交接过来（takenOverAt 有值）、没挂任务单、没归档的（和服务端、core 一致，判断在 lib/status.ts 的 isUntrackedAgent）。
    // 快照里缺 takenOverAt 的按 null 算，不匹配。
    untracked: (e, v) => v !== "1" || isUntrackedAgent(e as Parameters<typeof isUntrackedAgent>[0]),
  },
  dotMails: {
    // dotId 匹配发件方或收件方。
    dotId: (e, v) => e.fromDotId === v || e.toDotId === v,
  },
};

/** 按列表名判断快照符不符合筛选条件。 */
export function matchesListFilter(name: ListName, entity: Entity, filter: ListFilter): boolean {
  const special = LIST_MATCHERS[name] ?? {};
  for (const [k, v] of Object.entries(filter)) {
    if (v === undefined) continue;
    const m = special[k];
    if (m ? !m(entity, v) : entity[k] !== v) return false;
  }
  return true;
}

function upsertList(data: ListPage<Entity>, entity: Entity, idField: string, keep: boolean): ListPage<Entity> {
  const id = entity[idField];
  const idx = data.items.findIndex((x) => x[idField] === id);
  if (keep) {
    const items = [...data.items];
    if (idx >= 0) items[idx] = { ...items[idx], ...entity };
    else items.push(entity);
    return { ...data, items };
  }
  if (idx < 0) return data;
  return { ...data, items: data.items.filter((_, i) => i !== idx) };
}

function orderValue(e: Entity, field: string): number {
  const v = e[field];
  return typeof v === "number" ? v : Number.POSITIVE_INFINITY;
}

function upsertPaged(
  data: InfiniteData<ListPage<Entity>>,
  idField: string,
  orderField: string,
  entity: Entity,
): InfiniteData<ListPage<Entity>> {
  const id = entity[idField];
  for (let p = 0; p < data.pages.length; p++) {
    const page = data.pages[p]!;
    const idx = page.items.findIndex((x) => x[idField] === id);
    if (idx < 0) continue;
    const items = [...page.items];
    items[idx] = { ...items[idx], ...entity };
    const pages = [...data.pages];
    pages[p] = { ...page, items };
    return { ...data, pages };
  }
  const last = data.pages[data.pages.length - 1];
  // 还没读到末尾：新条目会在之后的分页里读到。
  if (!last || (last.nextCursor !== null && last.nextCursor !== undefined)) return data;
  const items = [...last.items];
  const ord = orderValue(entity, orderField);
  let at = items.length;
  while (at > 0 && orderValue(items[at - 1]!, orderField) > ord) at--;
  items.splice(at, 0, entity);
  const pages = [...data.pages];
  pages[pages.length - 1] = { ...last, items };
  return { ...data, pages };
}

function patchPaged(data: InfiniteData<ListPage<Entity>>, idField: string, id: unknown, patch: Entity): InfiniteData<ListPage<Entity>> {
  let changed = false;
  const pages = data.pages.map((page) => {
    if (!page.items.some((x) => x[idField] === id)) return page;
    changed = true;
    return { ...page, items: page.items.map((x) => (x[idField] === id ? { ...x, ...patch } : x)) };
  });
  return changed ? { ...data, pages } : data;
}

export function applyCacheOps(qc: QueryClient, ops: readonly CacheOp[]): void {
  const refetchAfter: QueryKey[] = [];
  for (const op of ops) {
    switch (op.op) {
      case "list":
        for (const [key, data] of qc.getQueriesData<ListPage<Entity>>({ queryKey: [op.name] })) {
          if (op.name === "workOrders" && (key[2] === "board" || key[2] === "summary" || key[2] === "goal" || key[2] === "references")) { refetchAfter.push(key); continue; }
          if (!data || !Array.isArray(data.items)) continue;
          const filter = (key[1] ?? {}) as ListFilter;
          const entity = op.name === "workOrders" && key[2] === "index"
            ? { id: op.entity.id, title: op.entity.title, createdAt: op.entity.createdAt }
            : op.entity;
          const next = upsertList(data, entity, op.idField, matchesListFilter(op.name, op.entity, filter));
          if (next !== data) {
            // 一条增量事件不能补齐断线期间漏掉的其他单。setQueryData 会清掉失效标志。
            const needsRefresh = op.name === "workOrders" && qc.getQueryState(key)?.isInvalidated;
            qc.setQueryData(key, next);
            if (needsRefresh) void qc.invalidateQueries({ queryKey: key, exact: true, refetchType: "none" });
          }
        }
        break;
      case "entity": {
        const old = qc.getQueryData<Entity>(op.key);
        if (old === undefined && op.ifPresent) break;
        qc.setQueryData(op.key, old ? { ...old, ...op.entity } : op.entity);
        break;
      }
      case "paged": {
        const data = qc.getQueryData<InfiniteData<ListPage<Entity>>>(op.key);
        if (!data || !Array.isArray(data.pages)) break;
        const next = upsertPaged(data, op.idField, op.orderField, op.entity);
        if (next !== data) qc.setQueryData(op.key, next);
        break;
      }
      case "pagedPatch": {
        const data = qc.getQueryData<InfiniteData<ListPage<Entity>>>(op.key);
        if (!data || !Array.isArray(data.pages)) break;
        const next = patchPaged(data, op.idField, op.id, op.patch);
        if (next !== data) qc.setQueryData(op.key, next);
        break;
      }
      case "patch": {
        const old = qc.getQueryData<Entity>(op.key);
        if (old !== undefined) qc.setQueryData(op.key, { ...old, ...op.patch });
        break;
      }
      case "listPatch":
        for (const [key, data] of qc.getQueriesData<ListPage<Entity>>({ queryKey: [op.name] })) {
          if (op.name === "workOrders" && (key[2] === "board" || key[2] === "summary" || key[2] === "goal" || key[2] === "references")) { refetchAfter.push(key); continue; }
          if (!data || !Array.isArray(data.items) || !data.items.some((x) => x[op.idField] === op.id)) continue;
          qc.setQueryData(key, { ...data, items: data.items.map((x) => (x[op.idField] === op.id ? { ...x, ...op.patch } : x)) });
        }
        break;
      case "listRefetchIfChanged": {
        let changed = false;
        for (const [, data] of qc.getQueriesData<ListPage<Entity>>({ queryKey: [op.name] })) {
          const item = data && Array.isArray(data.items) ? data.items.find((x) => x[op.idField] === op.id) : undefined;
          if (item && Object.entries(op.fields).some(([k, v]) => JSON.stringify(item[k]) !== JSON.stringify(v))) changed = true;
        }
        if (changed) refetchAfter.push([op.name]);
        break;
      }
      case "child": {
        const old = qc.getQueryData<Entity>(op.key);
        const children = old?.[op.field];
        if (!old || !Array.isArray(children)) break;
        const list = children as Entity[];
        const id = op.entity[op.idField];
        const idx = list.findIndex((x) => x[op.idField] === id);
        const next = idx < 0 ? [...list, op.entity] : list.map((x, i) => (i === idx ? { ...x, ...op.entity } : x));
        qc.setQueryData(op.key, { ...old, [op.field]: next });
        break;
      }
      case "listRemove":
        for (const [key, data] of qc.getQueriesData<ListPage<Entity>>({ queryKey: [op.name] })) {
          if (op.name === "workOrders" && (key[2] === "board" || key[2] === "summary" || key[2] === "goal" || key[2] === "references")) { refetchAfter.push(key); continue; }
          if (!data || !Array.isArray(data.items) || !data.items.some((x) => x[op.idField] === op.id)) continue;
          qc.setQueryData(key, { ...data, items: data.items.filter((x) => x[op.idField] !== op.id) });
        }
        break;
      case "childRemove": {
        const old = qc.getQueryData<Entity>(op.key);
        const children = old?.[op.field];
        if (!old || !Array.isArray(children) || !(children as Entity[]).some((x) => x[op.idField] === op.id)) break;
        qc.setQueryData(op.key, { ...old, [op.field]: (children as Entity[]).filter((x) => x[op.idField] !== op.id) });
        break;
      }
      case "hierarchy": {
        const old = qc.getQueryData<DotHierarchy>(qk.hierarchy());
        if (!old) break;
        const next = patchHierarchy(old, op.change);
        if (next === null) void qc.invalidateQueries({ queryKey: qk.hierarchy() });
        else if (next !== old) qc.setQueryData(qk.hierarchy(), next);
        break;
      }
      case "invalidate":
        void qc.invalidateQueries(op.key ? { queryKey: op.key } : undefined);
        break;
    }
  }
  for (const queryKey of refetchAfter) void qc.invalidateQueries({ queryKey });
}
