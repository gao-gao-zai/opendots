// SPDX-License-Identifier: GPL-3.0-or-later
// 决策函数读状态用的接口（m1-spec 5.1）。同步读：server 在 BEGIN IMMEDIATE 里用 SQLite 实现，测试用内存实现。
import type {
  Account,
  Agent,
  AgentRuntime,
  AgentTurn,
  ApiToken,
  CheckRun,
  CommandConfig,
  DataDirState,
  Delivery,
  PlatformPause,
  Dot,
  DotCompaction,
  DotMail,
  DotMessage,
  DotSession,
  DotTurn,
  EffectRecord,
  InfoTask,
  Item,
  Machine,
  ManagedProcess,
  Memory,
  MemoryRepo,
  MemoryUsage,
  MemoryWrite,
  Merge,
  Notification,
  Project,
  Request,
  ScheduledTask,
  SkillPackage,
  ModelProfile,
  Workflow,
  WorkflowArtifact,
  Settings,
  SystemStatus,
  UserProfile,
  VaultState,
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
  // 里程碑 3（m3-spec 2.1）。memoryUsage、memoryRepos、userProfile 的键也是 id 字段（记忆编号、Dot 编号或 profile、profile）。
  memories: Memory;
  memoryUsage: MemoryUsage;
  memoryWrites: MemoryWrite;
  memoryRepos: MemoryRepo;
  userProfile: UserProfile;
  dotCompactions: DotCompaction;
  // 里程碑 4（m4-spec 2.2、13.2）：外部智能体条目。runtime.deleted 从读模型里删掉。
  agentRuntimes: AgentRuntime;
  // 里程碑 5（m5-spec 5.1、7.1、13.4）：外部程序的令牌、定时任务。
  apiTokens: ApiToken;
  scheduledTasks: ScheduledTask;
  skillPackages: SkillPackage;
  modelProfiles: ModelProfile;
  workflows: Workflow;
  workflowArtifacts: WorkflowArtifact;
  // 里程碑 7（m7-spec 12.1、12.5）：登记的 SSH 服务器。machine.deleted 从读模型里删掉。
  machines: Machine;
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
  "memories",
  "memoryUsage",
  "memoryWrites",
  "memoryRepos",
  "userProfile",
  "dotCompactions",
  "agentRuntimes",
  "apiTokens",
  "scheduledTasks",
  "skillPackages",
  "modelProfiles",
  "workflows",
  "workflowArtifacts",
  "machines",
];

/** 平台自己的状态（m5-spec 9.6、10.5，读模型 platform_state 表）：键 → 值。 */
export interface PlatformState {
  vault: VaultState;
  data_dir: DataDirState;
  /**
   * 里程碑 6（m6-spec 4.7）：全局暂停的标记。platform.paused 写快照，platform.resumed 写 null（行留着，值是 JSON 的 null）。
   * 读出来是 null 就是没暂停：从没暂停过（没有这一行）和继续以后一样。
   */
  paused: PlatformPause | null;
  /**
   * 里程碑 7（m7-spec 3.4，D-351）：这个 OpenDots 实例在服务器上的实例编号，由 remote.instance_created 投影。
   * 只认第一条：以后再有（不该有）也不覆盖，重放、重建读模型、搬数据目录后都不变。
   */
  remote_instance: { instanceId: string };
}
export type PlatformStateKey = keyof PlatformState;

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
 * 标量字段可以是顶层字段或对象内的路径，SQLite 翻译成列比较或 json_extract。
 */
type FieldPaths<T, Leaf, Depth extends readonly unknown[] = [1, 1, 1]> = Depth extends readonly [unknown, ...infer Rest]
  ? {
      [K in keyof T & string]-?: NonNullable<T[K]> extends Leaf
        ? K
        : NonNullable<T[K]> extends readonly unknown[]
          ? never
          : NonNullable<T[K]> extends object
            ? `${K}.${FieldPaths<NonNullable<T[K]>, Leaf, Rest>}`
            : never;
    }[keyof T & string]
  : never;
type FieldValue<T, Path extends string> = Path extends `${infer Head}.${infer Tail}`
  ? Head extends keyof T ? FieldValue<NonNullable<T[Head]>, Tail> : never
  : Path extends keyof T ? T[Path] : never;

/** 顶层标量或至多三层的对象标量路径；数组不能作为查询路径。 */
export type Where<T> = { [K in FieldPaths<T, Scalar>]?: FieldValue<T, K> | readonly FieldValue<T, K>[] | Range<NonNullable<FieldValue<T, K>>> };

export interface FindOptions<T> {
  /** 排序字段（顶层标量字段）。默认按主键。 */
  orderBy?: keyof T & string;
  desc?: boolean;
  limit?: number;
}

/**
 * 能求和的字段：至多三层的数值字段路径（比如 costUsd、usage.costUsd、autoReview.usage.costUsd）。数组字段不算。
 */
export type SumField<T> = FieldPaths<T, number>;

function valueAt(e: unknown, path: string): unknown {
  let v = e;
  for (const k of path.split(".")) {
    if (typeof v !== "object" || v === null) return undefined;
    v = (v as Record<string, unknown>)[k];
  }
  return v;
}

/** 实体上 path 处的数；不是有限的数（null、缺的、别的类型）时返回 null，求和时不计。 */
export function numberAt(e: unknown, path: string): number | null {
  const v = valueAt(e, path);
  return typeof v === "number" && Number.isFinite(v) ? v : null;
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
  for (const [k, want] of Object.entries(where)) {
    if (want === undefined) continue;
    const have = valueAt(e, k);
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

/** Only the fields needed for stable display numbers and links; never an execution input. */
export type WorkOrderIndexEntry = Pick<WorkOrder, "id" | "title" | "createdAt">;

export interface StateView {
  /** Optional prefilter. Draft adds pending writes and checks each candidate again. */
  pendingSteerIds?(): readonly string[];
  /** Resting agents with messages or answers, in the default agent ID order. */
  pendingRestingAgents?(): readonly Entities["agents"][];
  /** Ephemeral origin grants are unavailable in replay and after a restart. */
  permitCurrent?(commandId: string, dotId: string): boolean;
  get<C extends Collection>(c: C, id: string): Entities[C] | null;
  find<C extends Collection>(c: C, where: Where<Entities[C]>, opts?: FindOptions<Entities[C]>): Entities[C][];
  /** Optional display projection. Same visibility, filtering and default id order as find(workOrders). */
  workOrderIndex?(where: Where<WorkOrder>): WorkOrderIndexEntry[];
  /** 符合条件的有几条（和 find 同样的条件）。只要个数时用它：SQLite 用 COUNT，不读出、不解析整行。 */
  count<C extends Collection>(c: C, where: Where<Entities[C]>): number;
  /**
   * 符合条件的行（和 find 同样的条件）里 field 的和：值为 null、缺的不计（和 SQL 的 SUM 一样），一行都没有时是 0。
   * 只要和时用它：SQLite 用 TOTAL 只读这一列（日花费：dot_turns.cost_usd、info_tasks.cost_usd，见 005_info_task_cost.sql），
   * 不读出、不解析整行，信息搜集的结果全文再长也不读（D-03）。浮点数相加的次序可能和逐行相加不同，末几位可能有出入。
   */
  sum<C extends Collection>(c: C, field: SumField<Entities[C]>, where: Where<Entities[C]>): number;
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
  /** 平台自己的状态（密钥库、数据目录，m5-spec 9.6、10.5）。还没记过时为 null。 */
  platformState<K extends PlatformStateKey>(key: K): PlatformState[K] | null;
}
