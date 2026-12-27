// SPDX-License-Identifier: GPL-3.0-or-later
// 系统通知的分类（m5-spec 第 8 节，m6-spec 5.8）：哪些事件要弹、归哪个分类、标题和正文怎么写。
// 网页的通知器（web/src/lib/notifier.ts）和服务转给托盘的气泡（server/src/control/notify.ts）共用这一份，
// 分类开关照旧用 settings.notify（所有地方一致，不变量 11）。都是纯函数：不看开关、不去重、不看焦点，那些归各自的调用方。
//
// 点了去哪（href）是网页的 hash 路由：网页传自己的 links（web/src/lib/router.ts），服务传 NOTIFY_LINKS（照同样的路由拼，
// 网页的单测核对两边一致）。种类的文字照网页 i18n/zh.ts 的原话抄过来，网页的单测同样核对一致。
import type { AgentTurnStatus, NotificationKind, RequestKind } from "./enums.ts";
import type { Delivery, Notification, Request } from "./entities.ts";
import type { StoredEvent } from "./events.ts";
import type { Settings } from "./settings.ts";

export type NotifySettings = Settings["notify"];
/** settings.notify 里的分类开关（不含 suppressWhenFocused、kindOnly 两个选项）。 */
export type NotifyCategory = Exclude<keyof NotifySettings, "suppressWhenFocused" | "kindOnly">;

/** 分类，按 m5-spec 第 8.2 节表里的顺序（设置页照这个顺序列）。 */
export const NOTIFY_CATEGORIES: readonly NotifyCategory[] = [
  "pendingRequests",
  "dotQuestion",
  "workOrderFinished",
  "dotTrouble",
  "budget",
  "vault",
  "scheduleFired",
  "agentTurnEnded",
  // 里程碑 7（m7-spec 2.6 第 5 条、13.2）
  "machineLink",
];

/** 通知的种类 → 分类（第 8.2 节的表）。表里没有的种类不弹系统通知，只进收件箱（照样算进标题计数）。 */
export const NOTIFICATION_CATEGORY: Partial<Record<NotificationKind, NotifyCategory>> = {
  work_order_closed: "workOrderFinished",
  dot_auto_paused: "dotTrouble",
  dot_error: "dotTrouble",
  context_full: "dotTrouble",
  compaction_failed: "dotTrouble",
  dot_builtin_tool: "dotTrouble",
  budget_warning: "budget",
  budget_reached: "budget",
  work_order_budget_reached: "budget",
  schedule_missed: "budget",
  cost_untracked: "budget",
  price_unknown: "budget",
  vault_unlock_failures: "vault",
  // 里程碑 7（m7-spec 2.6 第 5 条、2.7）：分类是"机器连接"
  machine_link: "machineLink",
  machine_cleaned: "machineLink",
  // install_moved（换了安装位置，m6-spec 4.9 第 2 点）没有分类：只进收件箱，不弹（B 块定的）。
  // autostart_repointed（自启改了指向，m6-spec 6.5）也没有分类：网页进收件箱，托盘由服务另发一条气泡（E 块），分类了的话会再转一次。
};

/** 要弹的东西是从哪来的：网页按它查缓存（"已经知道的"不弹），服务按它查读模型。 */
export type NotifySource = "request" | "notification" | "delivery" | "turn" | "vault";

/** 一条要弹的东西。tag 是请求或通知的编号（同一个编号只弹一次）。 */
export interface NotifyCandidate {
  tag: string;
  source: NotifySource;
  category: NotifyCategory;
  /** 种类的文字（标题的前半）。 */
  kind: string;
  dotId: string | null;
  /** 一行标题（正文）。 */
  line: string;
  href: string;
}

/** 真正显示出来的：标题、正文（kindOnly 时为空）、点了去哪。 */
export interface NotifyShown {
  tag: string;
  title: string;
  body: string;
  href: string;
}

/** 点了去哪：网页的 hash 路由（网页传 router.ts 的 links）。 */
export interface NotifyLinks {
  inbox(): string;
  dot(dotId: string): string;
  workOrder(workOrderId: string): string;
  agent(agentId: string): string;
}

const enc = encodeURIComponent;

/** 服务这边拼的链接：和网页 router.ts 的 links 同样的 hash 路由（网页的单测核对一致）。 */
export const NOTIFY_LINKS: NotifyLinks = {
  inbox: () => "#/inbox",
  dot: (dotId) => `#/dots/${enc(dotId)}`,
  workOrder: (workOrderId) => `#/work-orders/${enc(workOrderId)}`,
  agent: (agentId) => `#/agents/${enc(agentId)}`,
};

/** 正文最多多少个字（按码点）。 */
export const NOTIFY_BODY_MAX = 120;

/**
 * 通知用到的文字，照网页 i18n/zh.ts 的原话（requestKind、notificationKind、turnStatus、notifyText 里的几项）。
 * 网页别处（收件箱、设置页）照旧用 zh.ts 的；这里只给通知用，网页的单测核对两边一致。
 */
export const NOTIFY_TEXT = {
  requestKind: {
    workflow_approval: "模型协作批准",
    agent_approval: "Agent 审批",
    agent_question: "Agent 提问",
    dot_question: "Dot 向你提问",
    workspace_request: "工作区申请",
    spawn_approval: "派活批准",
    command_config_approval: "命令批准",
    dot_proposal: "新建 Dot 的建议",
    builtin_suggestion: "轻量助手的建议",
    info_approval: "信息搜集批准",
    schedule_request: "定时任务申请",
  } satisfies Record<RequestKind, string>,
  notificationKind: {
    usage_warning: "用量提醒",
    dot_auto_paused: "Dot 自动暂停",
    dot_error: "Dot 出错",
    context_full: "上下文已满",
    stop_timed_out: "停止超时",
    approval_waiting: "审批在等你",
    question_waiting: "提问在等回答",
    merge_needs_clean_worktree: "合并前请先处理工作目录",
    platform_lock_file: "项目目录里有平台留下的锁文件",
    init_failed: "初始化失败",
    agent_limited_no_reset: "Agent 受限且没有恢复时间",
    codex_login_required: "Codex 需要重新登录",
    driver_version: "外部智能体版本提示",
    restart_summary: "重启摘要",
    checkpoint_failed: "检查点提交失败",
    work_order_stalled: "任务单停滞",
    work_order_overdue: "任务单过了截止时间",
    work_order_unaccepted: "任务单一直没被接受",
    work_order_closed: "任务单已结束",
    goal_follow_up: "目标接续待办",
    agent_update: "你直接管的 Agent 有新情况",
    dot_wake_limited: "Dot 之间可能在来回",
    info_mcp_changed: "MCP 工具变了，要你重新确认",
    compaction_failed: "压缩失败",
    user_profile_changed: "总 Dot 改了用户档案",
    api_token_claimed: "令牌已被领取",
    api_token_expiring: "令牌快到期",
    budget_warning: "花费快到上限",
    budget_reached: "花费到了上限",
    budget_resumed: "花费上限已恢复",
    work_order_budget_reached: "任务单的预算用完了",
    schedule_missed: "定时任务错过了",
    price_unknown: "模型价格未知",
    dot_builtin_tool: "Dot 的大脑调了自带的工具",
    vault_unlock_failures: "解锁口令多次输错",
    vault_reset: "密钥库已重置",
    workspace_repair_failed: "工作区修复失败",
    runtime_reinstall_needed: "外部智能体要重新安装",
    cost_untracked: "花费没有计量",
    // 里程碑 6（m6-spec 4.9 第 2 点）
    install_moved: "安装位置变了",
    autostart_repointed: "自启改了指向",
    // 里程碑 7（m7-spec 2.6、2.7）
    machine_link: "服务器连接",
    machine_cleaned: "服务器上的进程已清理",
    // 里程碑 7（m7-spec 10.3）
    project_clone: "服务器上 clone 没成",
  } satisfies Record<NotificationKind, string>,
  turnStatus: {
    running: "进行中",
    completed: "完成",
    interrupted: "中断",
    failed: "失败",
  } satisfies Record<AgentTurnStatus, string>,
  /** 通知标题里的种类（"种类 · Dot 名"）。 */
  kind: {
    vaultLocked: "密钥库已锁定",
    scheduleFired: "定时任务到点",
    agentTurnEnded: "Agent 一轮结束",
  },
  vaultLockedBody: "口令模式下开机后要先解锁，Dot、Agent 和定时任务才会跑。",
  agentTurnBody: (agent: string, status: string) => `${agent}：${status}`,
} as const;

/** 和网页 i18n/zh.ts 的 label 一样：没有键时是"—"，表里没有的原样返回。 */
export function notifyLabel(map: Readonly<Record<string, string>>, key: string | null | undefined): string {
  if (!key) return "—";
  return map[key] ?? key;
}

/**
 * 去掉控制字符（m6-spec 5.8，v0.6）：U+0000～U+001F、U+007F～U+009F（换行、制表符也在内）换成空格，再把空白合成一个空格、去掉头尾的。
 * 系统通知拿到的是以 0 结尾的字符串：正文以 U+0000 开头时等于空正文（气泡被收掉），中间的 U+0000 会把后面的悄悄截掉。托盘的气泡再去一次。
 */
export function notifyClean(text: string): string {
  // oxlint-disable-next-line no-control-regex -- 就是要找出控制字符
  return text.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim();
}

/** 一行纯文本：去掉控制字符（notifyClean），超过 120 个字（按码点）截断加"…"。 */
export function notifyOneLine(text: string, max = NOTIFY_BODY_MAX): string {
  const flat = notifyClean(text);
  const chars = Array.from(flat);
  return chars.length <= max ? flat : `${chars.slice(0, max - 1).join("")}…`;
}

/** 通知点了去哪：任务单的去任务单，Dot 的去 Dot，别的去收件箱。 */
function notificationHref(n: Notification, links: NotifyLinks): string {
  if (n.workOrderId) return links.workOrder(n.workOrderId);
  if (n.dotId) return links.dot(n.dotId);
  return links.inbox();
}

const TERMINAL_TURN: ReadonlySet<string> = new Set(["completed", "interrupted", "failed"]);

/**
 * 事件 → 要弹的东西（还没看开关、去重、焦点、"已经知道的"）。agentName 用来写 Agent 一轮结束的正文。
 * - 请求：状态是 pending 的；dot_question 归"Dot 提问"，其余归"待你处理"（和侧栏一样，所有待处理的都算）。
 * - 通知：未读的，按 NOTIFICATION_CATEGORY 归类。
 * - 投递：定时任务叫醒 Dot 的（scheduled_task），只在到点那一下（pending 或 held）。
 * - Agent 的一轮：结束了的（完成、被打断、失败）。
 */
export function notifyCandidateOf(event: StoredEvent, agentName: (id: string) => string | null, links: NotifyLinks): NotifyCandidate | null {
  const body = event.body;
  const T = NOTIFY_TEXT;
  switch (body.type) {
    case "request.updated": {
      const r: Request = body.payload;
      if (r.status !== "pending") return null;
      const category: NotifyCategory = r.kind === "dot_question" ? "dotQuestion" : "pendingRequests";
      return { tag: r.id, source: "request", category, kind: notifyLabel(T.requestKind, r.kind), dotId: r.dotId, line: notifyOneLine(r.title), href: links.inbox() };
    }
    case "notification.updated": {
      const n: Notification = body.payload;
      if (n.status !== "unread") return null;
      const category = NOTIFICATION_CATEGORY[n.kind];
      if (!category) return null;
      return { tag: n.id, source: "notification", category, kind: notifyLabel(T.notificationKind, n.kind), dotId: n.dotId, line: notifyOneLine(n.title), href: notificationHref(n, links) };
    }
    case "delivery.updated": {
      const d: Delivery = body.payload;
      // 只在到点那一下弹：投递刚出现时是 pending 或 held。后来送到（delivered）的那次更新不弹，不然 Dot 暂停很久后恢复时
      // 会弹一条"定时任务到点"，像是又触发了一次（审查 F-NT-5）。同一个投递只弹一次，pending 之后的 delivered 也按编号去重。
      if (d.kind !== "scheduled_task" || (d.status !== "pending" && d.status !== "held")) return null;
      return {
        tag: d.id,
        source: "delivery",
        category: "scheduleFired",
        kind: T.kind.scheduleFired,
        dotId: d.dotId,
        line: notifyOneLine(d.text),
        href: links.dot(d.dotId),
      };
    }
    case "agent_turn.updated": {
      const turn = body.payload;
      if (!TERMINAL_TURN.has(turn.status)) return null;
      const name = agentName(turn.agentId) ?? "Agent";
      return {
        tag: turn.id,
        source: "turn",
        category: "agentTurnEnded",
        kind: T.kind.agentTurnEnded,
        dotId: turn.dotId ?? null,
        line: notifyOneLine(T.agentTurnBody(name, notifyLabel(T.turnStatus, turn.status))),
        href: links.agent(turn.agentId),
      };
    }
    default:
      return null;
  }
}

/** 密钥库锁着（网页看 GET /system 的 gate 变成 locked）：tag 带上当时的事件序号，同一次锁定各个标签页算同一条。 */
export function vaultLockedNotifyCandidate(seq: number | null, links: NotifyLinks): NotifyCandidate {
  return {
    tag: `vault-locked:${seq ?? 0}`,
    source: "vault",
    category: "vault",
    kind: NOTIFY_TEXT.kind.vaultLocked,
    dotId: null,
    line: NOTIFY_TEXT.vaultLockedBody,
    // 密钥库的设置页还没有（归后面的块）：先去收件箱
    href: links.inbox(),
  };
}

/** 标题"种类 · Dot 名"（没有 Dot 的只写种类），正文一行；kindOnly 时正文为空。 */
export function notifyShownOf(c: NotifyCandidate, settings: NotifySettings, dotName: (id: string) => string | null): NotifyShown {
  const name = c.dotId ? dotName(c.dotId) : null;
  // 标题也去掉控制字符（Dot 名是你起的，第 5.8 节"标题、正文"）；正文的 line 已经是 notifyOneLine 过的
  return { tag: c.tag, title: notifyClean(name ? `${c.kind} · ${name}` : c.kind), body: settings.kindOnly ? "" : c.line, href: c.href };
}
