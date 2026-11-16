// SPDX-License-Identifier: GPL-3.0-or-later
// 决策函数读状态用的接口（m1-spec 5.1）。同步读：server 在 BEGIN IMMEDIATE 里用 SQLite 实现，测试用内存实现。
import type {
  Account,
  Agent,
  AgentTurn,
  CheckRun,
  CommandConfig,
  Delivery,
  Dot,
  DotMail,
  DotMessage,
  DotSession,
  DotTurn,
  EffectRecord,
  InfoTask,
  Item,
  ManagedProcess,
  Merge,
  Notification,
  Project,
  Request,
  Settings,
  SystemStatus,
  WorkOrder,
  Workspace,
} from "@opendots/contracts";

/** 读模型的集合，和 5.7 的表一一对应。 */
export interface Entities {
  projects: Project;
  commandConfigs: CommandConfig;
  workspaces: Workspace;
  dots: Dot;
  dotSessions: DotSession;
  dotMessages: DotMessage;
  dotTurns: DotTurn;
  deliveries: Delivery;
  workOrders: WorkOrder;
  agents: Agent;
  agentTurns: AgentTurn;
  items: Item;
  requests: Request;
  notifications: Notification;
  accounts: Account;
  checkRuns: CheckRun;
  merges: Merge;
  processes: ManagedProcess;
  dotMails: DotMail;
  infoTasks: InfoTask;
}
export type Collection = keyof Entities;
export const COLLECTIONS: readonly Collection[] = [
  "projects",
  "commandConfigs",
  "workspaces",
  "dots",
  "dotSessions",
  "dotMessages",
  "dotTurns",
  "deliveries",
  "workOrders",
  "agents",
  "agentTurns",
  "items",
  "requests",
  "notifications",
  "accounts",
  "checkRuns",
  "merges",
  "processes",
  "dotMails",
  "infoTasks",
];

/** 实体的主键。Dot 消息用 `<sessionId>:<ordinal>`，其余用 `id`。 */
export function keyOf<C extends Collection>(c: C, e: Entities[C]): string {
  if (c === "dotMessages") {
    const m = e as DotMessage;
    return `${m.sessionId}:${m.ordinal}`;
  }
  return (e as { id: string }).id;
}

type Scalar = string | number | boolean | null;
/**
 * 范围条件：gte ≤ 字段值 < lt，两头都可以不给。字段值为 null 的不算在内（和 SQL 的比较一样）。
 * 用来只取某一段时间的行（比如今天开始的 Dot 轮次），时间都是 ISO 8601 的 UTC 字符串，按字符串比较。
 */
export interface Range<V> {
  gte?: V;
  lt?: V;
}
/**
 * 结构化的筛选条件：每个字段等于某个值，或者（给数组时）属于这组值之一，或者（给 Range 时）落在一段范围里。
 * 只用顶层的标量字段，这样 SQLite 实现可以翻译成列比较或 json_extract。
 */
export type Where<T> = { [K in keyof T]?: T[K] extends Scalar ? T[K] | readonly T[K][] | Range<NonNullable<T[K]>> : never };

export interface FindOptions<T> {
  /** 排序字段（顶层标量字段）。默认按主键。 */
  orderBy?: keyof T & string;
  desc?: boolean;
  limit?: number;
}

/** 条件里的值是不是范围（数组和 null 不是）。 */
export function isRange(want: unknown): want is Range<string | number | boolean> {
  return typeof want === "object" && want !== null && !Array.isArray(want);
}

function inRange(have: unknown, r: Range<string | number | boolean>): boolean {
  if (have === null || have === undefined) return false;
  const v = have as string | number | boolean;
  if (r.gte !== undefined && !(v >= r.gte)) return false;
  if (r.lt !== undefined && !(v < r.lt)) return false;
  return true;
}

export function matches<T>(e: T, where: Where<T>): boolean {
  for (const k in where) {
    const want = where[k] as unknown;
    const have = (e as Record<string, unknown>)[k];
    if (Array.isArray(want)) {
      if (!want.includes(have)) return false;
    } else if (isRange(want)) {
      if (!inRange(have, want)) return false;
    } else if (have !== want) return false;
  }
  return true;
}

export function sortAndLimit<T>(rows: T[], opts: FindOptions<T> | undefined, key: (e: T) => string): T[] {
  const by = opts?.orderBy;
  const dir = opts?.desc ? -1 : 1;
  rows.sort((a, b) => {
    const va = by ? ((a as Record<string, unknown>)[by] as Scalar) : key(a);
    const vb = by ? ((b as Record<string, unknown>)[by] as Scalar) : key(b);
    if (va === vb) return key(a) < key(b) ? -dir : key(a) > key(b) ? dir : 0;
    if (va === null || va === undefined) return -dir;
    if (vb === null || vb === undefined) return dir;
    return va < vb ? -dir : dir;
  });
  return opts?.limit !== undefined ? rows.slice(0, opts.limit) : rows;
}

/** 待执行动作的筛选。 */
export interface EffectWhere {
  /** 不给时只看 pending 和 running。 */
  status?: readonly EffectRecord["status"][];
  effectId?: string;
  queueKey?: string;
  type?: readonly string[];
}

export interface StateView {
  get<C extends Collection>(c: C, id: string): Entities[C] | null;
  find<C extends Collection>(c: C, where: Where<Entities[C]>, opts?: FindOptions<Entities[C]>): Entities[C][];
  /** 符合条件的有几条（和 find 同样的条件）。只要个数时用它：SQLite 用 COUNT，不读出、不解析整行。 */
  count<C extends Collection>(c: C, where: Where<Entities[C]>): number;
  settings(): Settings;
  system(): SystemStatus | null;
  /** 还没结束的动作（pending、running），用于取消（5.1）和判断"在等什么"。 */
  effects(where: EffectWhere): EffectRecord[];
  /** 同样的冲突提醒过没有（6.6，conflict_reports 表）。 */
  conflictReported(projectId: string, branchA: string, branchB: string, fingerprint: string): boolean;
  /** 已经提交的最大事件序号（受限开始的序号用它，5.2）。 */
  lastSequence(): number;
  /** 保存过的密钥名（只用来判断有没有，不含值）。 */
  secretNames(): string[];
}
