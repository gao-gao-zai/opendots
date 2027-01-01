// SPDX-License-Identifier: GPL-3.0-or-later
// 界面文案（m1-spec 1.2：先只有中文，但文案从第一天起放进语言文件）。
import type {
  AgentPreset,
  AgentStatus,
  CheckRunStatus,
  CommandConfigKind,
  CommandConfigStatus,
  DeliveryKind,
  DeliverySource,
  DeliveryStatus,
  DotMailKind,
  DotPauseReason,
  DotRole,
  DotStatus,
  InfoFailureKind,
  InfoMode,
  InfoTaskStatus,
  ItemStatus,
  ItemType,
  MergeStatus,
  NotificationKind,
  PlanStepStatus,
  RequestKind,
  RequestStatus,
  ResponseCapability,
  SendMode,
  TurnEndKind,
  WindowsSandboxMode,
  WorkOrderOrigin,
  WorkOrderStatus,
  WorkOrderTrigger,
  WorkspaceKind,
  WorkspaceStatus,
  Agent,
  AgentTurn,
  SearchSourceConfig,
  CompactionStatus,
  CompactionTrigger,
  MemoryOrigin,
  MemoryType,
  MemoryWriteOp,
  ScheduledTaskStatus,
} from "@opendots/contracts";

export const dotStatus: Record<DotStatus, string> = {
  idle: "空闲",
  running: "运行中",
  paused: "已暂停",
  error: "出错",
  context_full: "上下文已满",
};

export const dotPauseReason: Record<DotPauseReason, string> = {
  user: "你暂停的",
  runaway_tool_calls: "失控保护：这一批的工具调用次数到了上限",
  runaway_model_requests: "失控保护：这一批的模型请求次数到了上限",
  // 三种花费上限一个叫法（审查 DOT-5）：日上限沿用失控保护的设置项，但对你来说就是"今天的花费上限"
  daily_cost: "今天的花费到了上限",
  // 里程碑 5（m5-spec 6.5、2.14、2.15）
  monthly_cost: "这个月的花费到了上限",
  total_cost: "平台总的花费到了上限",
  account_limit: "大脑的额度用完了",
  builtin_tool: "大脑调了自带的工具",
  // 里程碑 6（m6-spec 4.7）：全局暂停（网页顶上的横幅或托盘菜单的"暂停"）
  platform: "你暂停了所有工作",
};

export const workOrderStatus: Record<WorkOrderStatus, string> = {
  submitted: "待接受",
  working: "进行中",
  input_required: "需要补充信息",
  completed: "完成",
  partially_completed: "部分完成",
  failed: "失败",
  canceled: "已取消",
  rejected: "已拒绝",
};

// ---- 里程碑 2 的新枚举（m2-spec 7.3） ----

export const dotRole: Record<DotRole, string> = {
  chief: "总 Dot",
  specialist: "专业 Dot",
};

/** 任务单的来源：谁交代的。 */
export const workOrderOrigin: Record<WorkOrderOrigin, string> = {
  user: "你交代的",
  dot: "总 Dot 下发的",
};

/** 卡片上的短写：来源一栏只写"你""总 Dot"。 */
export const workOrderOriginShort: Record<WorkOrderOrigin, string> = {
  user: "你",
  dot: "总 Dot",
};

/** 总 Dot 下的单是不是由你的消息引起的（m2-spec 3.4，平台尽力判断）。 */
export const workOrderTrigger: Record<WorkOrderTrigger, string> = {
  user: "由你的消息引起",
  other: "不是你的消息直接引起的",
};

export const dotMailKind: Record<DotMailKind, string> = {
  help: "求助",
  notice: "通知",
};

export const infoMode: Record<InfoMode, string> = {
  local: "读本地",
  web: "联网",
};

export const infoTaskStatus: Record<InfoTaskStatus, string> = {
  awaiting_approval: "等你批准",
  queued: "排队中",
  running: "进行中",
  completed: "完成",
  failed: "失败",
  stopped: "已停止",
  interrupted: "已中断",
};

export const infoFailureKind: Record<InfoFailureKind, string> = {
  timeout: "超时",
  limit: "到了上限",
  model: "模型出错",
  interrupted: "平台重启时被中断",
  stopped: "被停下",
  other: "其他原因",
};

export const searchSourceKind: Record<SearchSourceConfig["kind"], string> = {
  brave: "Brave Search",
  tavily: "Tavily",
  searxng: "SearXNG",
  model_native: "模型自带的搜索",
  deepseek: "DeepSeek 搜索",
};

export const infoSourceKind: Record<"url" | "file" | "mcp", string> = {
  url: "网页",
  file: "文件",
  mcp: "MCP 工具",
};

export const planStepStatus: Record<PlanStepStatus, string> = {
  pending: "待办",
  in_progress: "进行中",
  done: "完成",
  blocked: "受阻",
  skipped: "跳过",
};

export const workspaceKind: Record<WorkspaceKind, string> = {
  project_root: "项目根目录",
  existing_dir: "现有目录",
  worktree: "worktree",
  merge_temp: "合并检查（临时）",
};

export const workspaceStatus: Record<WorkspaceStatus, string> = {
  creating: "创建中",
  initializing: "初始化中",
  ready: "就绪",
  init_failed: "初始化失败",
  removing: "清理中",
  removed: "已清理",
};

export const agentStatus: Record<AgentStatus, string> = {
  queued: "排队中",
  starting: "启动中",
  running: "运行中",
  waiting: "等待回复",
  finishing: "收尾中",
  idle: "空闲",
  completed: "已汇报",
  limited: "额度受限",
  stopping: "停止中",
  stopped: "已停止",
  interrupted: "已中断",
  failed: "失败",
  archived: "已归档",
};

export const queuedReason: Record<NonNullable<Agent["queuedReason"]>, string> = {
  concurrency: "并发名额已满",
  host_environment: "电脑任务工作目录正在准备",
  host_concurrency: "电脑任务并发名额已满",
  host_write_lock: "等待其他写入任务及其进程结束，取得主机写入权限",
  workflow_stage: "等待已批准分工的当前阶段完成或结果确认",
  account_limited: "账号额度受限",
  workspace_not_ready: "工作区还没就绪",
  write_lock: "工作区被另一个可写 Agent 占用",
  spawn_approval: "等你批准派活",
  // 里程碑 5（m5-spec 6.5、6.7）
  cost_cap: "花费到了上限",
  work_order_budget: "任务单的预算用完了",
  // 里程碑 6（m6-spec 4.7）：全局暂停时排队的不启动；继续以后照常按排队的先后启动（core/schedule.ts 的 startAgents，D-150）
  platform_paused: "所有工作暂停着，继续以后按先来先到启动",
  // 里程碑 7（m7-spec 4.6 第 7 条）：有机器名时网页写"等机器 gpu1 连上"（lib/machineRefs.ts 的 queuedReasonText）
  machine_unavailable: "等服务器连上",
};

export const preset: Record<AgentPreset, string> = {
  read_only: "只读",
  ask: "每步审批",
  workspace_write: "工作区可写",
  full_access: "完全访问",
};

/** 预设的实际含义（m1-spec 4.6、D-141）。 */
export const presetMeaning: Record<AgentPreset, string> = {
  read_only: "只读沙箱，不能改任何文件，也不会来问你要权限。用来读代码、做规划。",
  ask: "和只读一样能读文件、跑不改东西的命令；写文件、跑会改东西的命令，每一步都进你的收件箱。",
  workspace_write: "能改工作区里的文件，默认不联网；越出沙箱的操作会来问你。日常改代码用。",
  full_access:
    "不在沙箱里运行：能读写你电脑上所有的文件（包括 ~/.ssh、浏览器数据这类私密文件），能执行任何命令，平台做不到拒绝读取，也能读到 OpenDots 的记忆和用户档案。",
};

export const networkMeaning =
  "联网：Agent 运行的命令可以访问网络，能下载依赖，也能把工作区里（以及它读得到的）内容发到外面。";

export const turnStatus: Record<AgentTurn["status"], string> = {
  running: "进行中",
  completed: "完成",
  interrupted: "中断",
  failed: "失败",
};

export const turnKind: Record<AgentTurn["kind"], string> = {
  brief: "任务简报",
  message: "消息",
  followup: "追问汇报",
  limit_resume: "受限后续跑",
  answer: "回答提问",
};

export const turnEndKind: Record<TurnEndKind, string> = {
  normal: "正常结束",
  interrupt: "被中断",
  usage_limit: "额度受限",
  failure: "出错",
};

export const reportStatus: Record<string, string> = {
  done: "完成",
  partial: "部分完成",
  blocked: "受阻",
  failed: "失败",
};

export const itemType: Record<ItemType, string> = {
  user_message: "发给 Agent",
  assistant_message: "Agent 回复",
  reasoning: "推理",
  command: "命令",
  file_change: "文件改动",
  approval_request: "审批请求",
  question: "提问",
  compaction: "上下文压缩",
  error: "错误",
  notice: "说明",
  tool_call: "工具调用",
};

export const itemStatus: Record<ItemStatus, string> = {
  in_progress: "进行中",
  completed: "完成",
  failed: "失败",
  declined: "已拒绝",
};

export const requestKind: Record<RequestKind, string> = {
  agent_approval: "Agent 审批",
  agent_question: "Agent 提问",
  dot_question: "Dot 向你提问",
  workspace_request: "工作区申请",
  spawn_approval: "派活批准",
  workflow_approval: "模型协作批准",
  command_config_approval: "命令批准",
  dot_proposal: "新建 Dot 的建议",
  builtin_suggestion: "轻量助手的建议",
  info_approval: "信息搜集批准",
  schedule_request: "定时任务申请",
};

export const requestStatus: Record<RequestStatus, string> = {
  pending: "待处理",
  answered: "已回答",
  resolved: "已送达",
  expired: "已过期",
  cancelled: "已撤销",
};

export const responseCapability: Record<ResponseCapability, string> = {
  live: "对方正在等，回复会直接送到",
  message: "对方已不在等这个回调，你的答案会作为一条新消息发给它",
  not_resumable: "已经没法回复了",
  platform: "平台请求",
};

export const notificationKind: Record<NotificationKind, string> = {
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
  // 里程碑 3（m3-spec 6.3、7.8）
  compaction_failed: "压缩失败",
  user_profile_changed: "总 Dot 改了用户档案",
  // 里程碑 5（m5-spec 13.3）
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
  // 里程碑 6（m6-spec 6.5）
  autostart_repointed: "自启改了指向",
  // 里程碑 7（m7-spec 2.6、2.7）
  machine_link: "服务器连接",
  machine_cleaned: "服务器上的进程已清理",
  project_clone: "服务器上 clone 没成",
};

export const deliveryKind: Record<DeliveryKind, string> = {
  user_message: "你的消息",
  user_reply: "你的回复",
  user_agent_action: "你操作了 Agent",
  agent_report: "Agent 汇报",
  agent_no_report: "Agent 未汇报",
  interim: "Agent 中间消息",
  agent_question: "Agent 提问",
  agent_error: "Agent 异常",
  agent_limited: "Agent 受限",
  agent_stopped: "Agent 已停止",
  agent_message_undelivered: "Agent 消息未送达",
  check_result: "项目检查结果",
  check_artifacts: "检查产物提醒",
  scope_violation: "改动越界提醒",
  conflict_warning: "冲突预检提醒",
  merge_result: "合并结果",
  merge_conflict: "合并冲突",
  merge_check_failed: "合并检查失败",
  target_branch_busy: "目标分支正在被 Agent 使用",
  init_failed: "初始化失败",
  plan_dependency_ready: "计划依赖已满足",
  watchdog: "看门狗提醒",
  platform_notice: "平台通知",
  work_order: "总 Dot 下的任务单",
  work_order_update: "任务单更新",
  work_order_result: "任务单结果",
  work_order_canceled: "总 Dot 取消的理由",
  forwarded_report: "原样转交的 Agent 报告",
  dot_mail: "Dot 之间的消息",
  agent_handover: "你交来的 Agent",
  handover_requests: "交接时待处理的请求",
  patrol: "巡检摘要",
  stall_detected: "停滞提醒",
  info_result: "信息搜集结果",
  info_failed: "信息搜集没有完成",
  // 里程碑 3（m3-spec 6.3）
  memory_changed: "你改了它的记忆",
  user_profile: "用户档案更新了",
  // 里程碑 5（m5-spec 7.4、6.5）
  scheduled_task: "定时任务",
  budget_notice: "花费上限提醒",
};

/**
 * 信封里除了投递以外的条目：状态板的状态更新和完整版（m2-spec 3.3），平台生成、不是投递；
 * 以及查询工具结果里包起来的段落（server/src/dot/read-tools.ts：别的 Dot 写的任务单段落、引用的原单、
 * 信息搜集的出错原文，agent_read 的几种内容，workspace_read 读到的文件）。
 */
export const envelopeKind: Record<string, string> = {
  ...deliveryKind,
  status_update: "状态更新",
  status_board: "完整状态板",
  work_order_text: "任务单里对方写的",
  work_order_origin: "引用的原单",
  info_failure: "信息搜集出错的原文",
  messages: "Agent 的消息",
  timeline: "Agent 的执行记录",
  changes: "Agent 的改动",
  doc_diff: "文档的改动",
  report: "Agent 的汇报",
  workspace_tree: "工作区的目录树",
  workspace_files: "工作区的文件清单",
  workspace_branches: "工作区的分支",
  workspace_log: "工作区的提交记录",
  workspace_diffstat: "工作区的改动统计",
  workspace_doc_toc: "文档目录",
  workspace_doc_section: "文档章节",
  // 里程碑 3（m3-spec 6.1、7.4～7.6）
  memory_index: "记忆索引",
  memory: "一条记忆",
  compaction: "压缩后的新会话",
  compaction_flush: "压缩前存记忆",
  compaction_request: "请 Dot 写摘要",
  compaction_summary: "压缩摘要",
  earlier_user_message: "你之前说过的话",
};

/** 投递 attrs 里的 rule（看门狗提醒，m2-spec 5.4、5.6）：core 实际写进 attrs 的几种。 */
export const watchdogRule: Record<string, string> = {
  repeated_error: "同一个错误反复出现",
  command_loop: "同一条命令反复跑",
  turn_failures: "连续几轮失败",
  work_order_deadline: "过了截止时间",
  work_order_unaccepted: "一直没接受",
};

export const deliverySource: Record<DeliverySource, string> = {
  user: "你",
  platform: "平台",
  agent: "Agent",
  external: "外部内容",
  dot: "其他 Dot",
};

export const deliveryStatus: Record<DeliveryStatus, string> = {
  held: "暂存",
  pending: "待送达",
  delivered: "已送达",
  dropped: "已丢弃",
};

export const commandConfigKind: Record<CommandConfigKind, string> = {
  check: "检查命令",
  init: "初始化命令",
};

export const commandConfigStatus: Record<CommandConfigStatus, string> = {
  proposed: "待批准",
  approved: "已批准",
  rejected: "已拒绝",
  superseded: "已取代",
};

export const checkRunStatus: Record<CheckRunStatus, string> = {
  running: "进行中",
  passed: "通过",
  failed: "失败",
  timed_out: "超时",
  cancelled: "已取消",
};

export const mergeStatus: Record<MergeStatus, string> = {
  queued: "排队中",
  preparing: "准备中",
  checking: "检查中",
  applying: "合并中",
  merged: "已合并",
  conflicted: "有冲突",
  check_failed: "检查未通过",
  blocked: "受阻",
  failed: "失败",
};

export const sendMode: Record<SendMode, string> = {
  queue: "排队",
  steer: "插话",
  interrupt_then_send: "打断后发送",
};

export const sendModeHint: Record<SendMode, string> = {
  queue: "这一轮收尾后再发；Agent 空闲时立刻开新一轮",
  steer: "立即送进正在进行的这一轮",
  interrupt_then_send: "先中断这一轮，命令都结束后开新一轮发出去",
};

export const windowsSandboxMode: Record<WindowsSandboxMode, string> = {
  auto: "自动",
  mxc: "mxc",
  elevated: "elevated",
};

// ---- 里程碑 3：记忆和压缩（m3-spec 2.1、9.2） ----

export const memoryType: Record<MemoryType, string> = {
  preference: "偏好",
  fact: "事实",
  procedure: "做法",
  lesson: "教训",
  reference: "参考",
};

export const memoryTypeHint: Record<MemoryType, string> = {
  preference: "用户的偏好和要求",
  fact: "项目、环境里的事实",
  procedure: "怎么做一件事",
  lesson: "踩过的坑、得到的教训",
  reference: "去哪里找、找谁",
};

export const memoryOrigin: Record<MemoryOrigin, string> = {
  user: "用户告诉的",
  self: "自己总结的",
  agent: "Agent 汇报的",
  dot: "其他 Dot 说的",
  external: "外部内容",
};

export const memoryWriteOp: Record<MemoryWriteOp, string> = {
  create: "新建",
  update: "修改",
  delete: "删除",
  restore: "恢复",
  profile: "改档案",
};

export const compactionTrigger: Record<CompactionTrigger, string> = {
  threshold: "自动",
  emergency: "紧急",
  manual: "手动",
};

/** 正在压缩的阶段（徽标"正在压缩：…"）。 */
export const compactionPhase: Record<CompactionStatus, string> = {
  saving_memory: "存记忆",
  summarizing: "生成摘要",
  swapping: "换会话",
  completed: "完成",
  failed: "失败",
};

/** Codex、Claude 上的 Dot 主动压缩的阶段（m5-spec 2.12，审查 DOT-4）：对方自己压缩，压缩后补回状态板，不换会话。 */
export const compactionPhaseExternal: Record<CompactionStatus, string> = {
  saving_memory: "存记忆",
  summarizing: "对方在压缩",
  swapping: "补回状态板",
  completed: "完成",
  failed: "失败",
};

/** 按种类取标签，取不到时原样显示。 */
export function label(map: Readonly<Record<string, string>>, key: string | null | undefined): string {
  if (!key) return "—";
  return map[key] ?? key;
}

export const t = {
  appName: "OpenDots",
  nav: {
    dots: "Dot 对话",
    hierarchy: "层级图",
    workOrders: "任务单",
    agents: "Agent",
    info: "信息搜集",
    inbox: "收件箱",
    memory: "记忆",
    schedules: "定时任务",
    settings: "设置",
  },
  stream: {
    connecting: "正在连接",
    replaying: "正在补齐",
    live: "实时",
    reconnecting: "重新连接中",
    closed: "已断开",
  },
  /** 侧栏（components/Sidebar.tsx）。 */
  shell: {
    newDot: "新建 Dot",
    dotSection: "Dot",
    createChief: "创建总 Dot",
    createChiefTitle: "总 Dot 把你交代的事分给各个专业 Dot。只能有一个",
    noDots: "还没有 Dot",
    collapse: "收起侧栏",
    expand: "展开侧栏",
    nav: "主导航",
    workSection: "工作",
    agentsRunning: (n: number) => `${n} 个运行中`,
    dotPending: (n: number) => `${n} 件事等你处理（要你回复的请求、未读通知）`,
    inboxRequests: (n: number) => `${n} 件事要你回复`,
    inboxUnread: (n: number) => `${n} 条未读通知`,
    /**
     * Dot 在导航里的状态（components/DotState.tsx）：侧栏头像上的点、对话页顶栏、层级图、设置里的 Dot 列表。
     * Dot 自己出错、暂停、上下文满了时照旧写 dotStatus 里的那几个词，别的按它名下的事写这三个。
     */
    dotState: { run: "任务进行中", wait: "等你", idle: "空闲" },
    dotWaiting: (n: number) => `${n} 件事等你回复`,
    dotAgentsRunning: (n: number) => `${n} 个 Agent 运行中`,
    dotTurnRunning: "Dot 正在处理",
    /** 底部的连接状态：这台机器上的服务、事件流到了哪一步。 */
    conn: {
      connecting: "本机 · 正在连接",
      replaying: "本机 · 正在补齐",
      live: "本机 · 已连接",
      reconnecting: "本机 · 重新连接中",
      closed: "本机 · 已断开",
    },
  },
  /** 主题（设置 · 外观，lib/theme.ts）。 */
  theme: {
    label: "主题",
    system: "跟随系统",
    light: "浅色",
    dark: "深色",
  },
  /** 设置页的外壳、保存条和新加的确认框（pages/settings/*、DotForm）。 */
  settings: {
    title: "设置",
    sections: "设置分类",
    appearance: "外观",
    themeHint: "默认跟随系统",
    unsaved: (n: number) => `有 ${n} 项改动还没保存`,
    revert: "还原",
    problems: "要先改好才能保存",
    noLimit: "不设",
    emptyText: "空",
    more: "更多操作",
    moveUp: "往前移",
    moveDown: "往后移",
    enabled: "启用",
    secretValue: "写入密钥",
    secretValueHint: "写进去之后网页上看不到它的值",
    removeSecretTitle: (name: string) => `删除密钥 ${name}？`,
    removeSecretBody: "删除后，用到这个密钥名的供应商、Dot 和来源就拿不到它了。",
    removeSourceTitle: (name: string) => `删除来源“${name}”？`,
    removeMcpTitle: (name: string) => `删除 MCP 服务“${name}”？`,
    removeListBody: "从这一页的表单里拿掉，保存设置后才生效。",
    clearModelTitle: "不设信息搜集的模型？",
    clearModelBody: "保存后，Dot 发起信息搜集时会直接报错。",
    cleanWorkspaceTitle: "清理这个工作区？",
    cleanWorkspaceBody: "删掉平台建的 worktree 目录，分支保留。目录里没提交的改动会一起丢掉。",
    purgeTitle: "改写所有包含它的事件和文件？",
    purgeBody: "平台把所有包含这些内容的事件和文件原地改写成脱敏版本。改写不可撤销。",
    selected: "当前",
    /** 数字框超出范围时浏览器提示的话（components/numberText.ts）。 */
    numberNaN: "请填一个数",
    numberMin: (min: string) => `不能小于 ${min}`,
    numberMax: (max: string) => `不能大于 ${max}`,
    numberInt: "请填整数",
    /** 新建 Dot、新建 Agent 的表单底部：点了提交还有没填好的。 */
    fixAbove: (n: number) => `还有 ${n} 处没填好，见上面标出的地方`,
    /** 工作区的“…”菜单。 */
    copyPath: "复制路径",
    copyBranch: "复制分支名",
    copiedPath: "已复制路径",
    copiedBranch: "已复制分支名",
    copyFailed: "没能复制，浏览器不让写剪贴板",
    /** 工作区是谁在用（设置 · 工作区、新建 Agent 的工作区选择）。 */
    wsAgents: (title: string, n: number) => (n > 1 ? `Agent「${title}」等 ${n} 个` : `Agent「${title}」`),
    wsBranch: "分支",
    wsBase: "起点",
  },
  /** 没有配对的整页（App.tsx 的 PairingGate）。body 照 m6-spec 10.2 的原话：托盘的菜单，和终端里的 p 回车（打印新的配对链接）。 */
  auth: {
    // 过期、被吊销后也是这一页，所以不说"还没有"。托盘的"配对新的浏览器"用默认浏览器打开配对页；按住 Shift 点只复制地址、
    // 同样开 2 分钟的配对窗口（托盘的 TrayApp.cs、TrayCore.cs，server 的 control/pairing.ts）。终端 p 打印的链接 5 分钟内有效（http/auth.ts）。
    title: "这个浏览器没有配对",
    body: "在任务栏右下角的 OpenDots 图标上点右键，选“配对新的浏览器”，它会用系统默认的浏览器打开配对页。这个浏览器不是默认浏览器的话，按住 Shift 再点这一项，会复制配对页的地址，2 分钟内粘贴到这个浏览器的地址栏里打开。在终端里运行的，在终端里输入 p 回车，用这个浏览器打开打印出来的配对链接（5 分钟内有效）。",
    retry: "我已经配对了，重新检查",
  },
  common: {
    loading: "加载中…",
    empty: "暂无",
    save: "保存",
    saving: "正在保存…",
    saved: "已保存",
    cancel: "取消",
    confirm: "确认",
    create: "新建",
    send: "发送",
    sending: "正在发送…",
    retry: "重试",
    close: "关闭",
    edit: "修改",
    remove: "删除",
    approve: "批准",
    reject: "拒绝",
    markRead: "标为已读",
    yes: "是",
    no: "否",
    none: "无",
    showJson: "原始数据",
    loadMore: "加载更多",
    unknownError: "出错了",
    networkError: "无法连接到 OpenDots 服务",
  },
} as const;

// ---- 里程碑 4 · 设置 · 外部智能体（E1，m4-spec 11.2 第一条）：pages/settings/Runtime*.tsx 用。 ----
// 类型用 import("…") 写在这里，不动文件顶上的 import（另一块也往这个文件里加）。

/** 条目状态的叫法（状态点旁边的字）；probing 是网页自己知道"刚请它检测、结果还没回来"；停用的不管检测结果，一律"已停用"。 */
export const runtimeStateLabel: Record<import("@opendots/contracts").RuntimeState | "probing" | "disabled", string> = {
  ready: "可用",
  needs_auth: "要登录",
  not_installed: "没装",
  error: "出错",
  unknown: "未知",
  probing: "检测中",
  disabled: "已停用",
};

/** 条目从哪来（ACP 条目"更多设置"里的来源一行）。 */
export const runtimeSourceLabel: Record<import("@opendots/contracts").RuntimeSource, string> = {
  builtin: "内置",
  registry: "注册表",
  local: "本地命令",
  // 里程碑 7（m7-spec 8.1）：机器连上后自动建的条目
  machine: "服务器",
};

export const rtText = {
  section: "外部智能体",
  sectionDesc: "Agent 由这些外部智能体来跑。停用只挡新派的 Agent，已经派出去的照常跑完。",
  defaultRuntime: "默认外部智能体",
  defaultRuntimeHint: "派 Agent 时没指定就用它。只列启用、可用的",
  unusable: (name: string) => `${name}（现在不可用）`,
  enabledLabel: (name: string) => `启用 ${name}`,
  probe: "重新检测",
  probeFirst: "检测",
  install: "安装",
  installing: "正在安装…",
  installDone: "装好了，接着检测",
  installFailed: "安装失败",
  checksumTitle: "这个发布包没有校验和，还要装吗？",
  checksumBody:
    "注册表没给这台机器的发布包提供 sha256，OpenDots 没法确认下载到的文件和发布的一样。确认后照样下载、解到数据目录里；不放心可以改填本地命令。",
  checksumConfirm: "照样安装",
  never: "还没检测过",
  loggedIn: "已登录",
  codexLogin: "没登录：在终端里运行 codex login，然后点“重新检测”",
  defaultModel: "默认模型",
  modelOwnDefault: "用它自己的默认",
  modelMissing: (m: string) => `${m}（检测结果里没有）`,
  levelsSummary: (s: string) => `档位：${s}`,
  levelUnsupported: "不支持",
  levelSupported: "支持",
  levelsShared: (labels: string, text: string) => `${labels}：${text}`,
  levelDowngrade: (to: string) => `不支持，降为${to}`,
  levelApproval: "派活要你批准",
  levelsNote: "约束强度按联网开关关着算。",
  levelsAcpNote: "除了完全访问，档位由智能体自己实现，OpenDots 没验证；在“更多设置”里按档位填了的才算支持。",
  more: "更多设置",
  menu: (name: string) => `更多操作：${name}`,
  remove: "删除",
  removeTitle: (name: string) => `删除外部智能体“${name}”？`,
  removeBody: "只删这个条目，装好的程序留在数据目录里。有 Agent 用过它（已归档的也算）时删不掉，只能停用。",
  // 认证（Claude，m4-spec 5.6）
  auth: "认证",
  authApiKey: "API 密钥",
  authSubscription: "订阅登录",
  login: "登录",
  loginHint: "在你自己的终端里跑这条命令，进去后输入 /login。OpenDots 不碰这个目录里的登录凭据",
  subscriptionRisk:
    "Anthropic 的条款要求用 Agent SDK 做的应用用 API 密钥认证，也不许转用订阅的登录凭据。OpenDots 夹在你和 Claude Code 之间，算不算违反由你判断，风险由你承担。另外，Agent 执行的命令能读到这个目录里的登录凭据：Claude 挡不住读文件。",
  noConfigDir: "还没读到数据目录，稍后再切换",
  useDir: "用这个配置目录",
  // 模型接口和代理（m4-spec 9.2）
  secret: "模型密钥",
  secretHint: "启用前要选好。还没存的，先到“供应商和密钥”里存",
  secretPlaceholder: "密钥名",
  secretBad: "密钥名不能有空格和斜杠",
  proxy: "经本机代理",
  proxyHint: "智能体只拿到令牌，拿不到真密钥",
  proxyOffTitle: "关掉本机代理？",
  proxyOffConfirm: "关掉代理",
  proxyOffWarning: "真密钥在这个智能体进程的环境变量里，同一用户的任何 Agent 执行的命令，都可能从 /proc 读到它，不只是这个 Agent 自己。",
  proxyOffSecrets: (pairs: string) => `放进环境变量的密钥：${pairs}。`,
  proxyOffMoves: (secret: string, env: string) => `密钥 ${secret} 会放进环境变量 ${env}。`,
  // 更多设置
  codexBinary: "codex 程序",
  codexBinaryHint: "留空时在 PATH 中查找",
  codexBinaryWindowsHint: "留空自动查找 PATH、独立版、npm 和桌面版",
  codexHomeHint: "为空用 ~/.codex",
  windowsSandbox: "Windows 沙箱",
  sandboxState: "沙箱状态",
  sandboxSetup: "初始化 Windows 沙箱",
  sandboxSetupRunning: "正在初始化…",
  sandboxSetupHint: "只对 elevated 模式有用，可能会弹出管理员授权。",
  claudeExecutable: "claude 程序",
  claudeExecutableHint: "为空先用 SDK 自带的 claude，没有再在 PATH 里找。Windows 上只认 claude.exe，npm 装的 claude.cmd 起不了",
  upstream: "上游地址",
  upstreamHint: "Anthropic 兼容的模型接口",
  needUpstream: "要填上游地址",
  source: "来源",
  name: "名字",
  nameHint: "Dot 派活时按名字填：字母、数字、-、中文，最多 40 个字",
  command: "命令",
  commandHint: "程序的路径，或者 PATH 里的名字",
  dshCommandHint: "装好后指向数据目录里的 dsh；PATH 里有 dsh 的也可以填 dsh",
  args: "参数",
  argsHint: "一行一个",
  env: "环境变量",
  envHint: "一行一个 名字=值。不要放密钥",
  envSecretLike: (names: string) => `${names} 看着像密钥：密钥别写在这里`,
  envBad: (line: string) => `看不懂这一行：${line}（要写成 名字=值）`,
  secretEnv: "放进环境变量的密钥",
  secretEnvHint: "一行一个 环境变量名=密钥名。只在没经代理时用：真密钥会进智能体进程的环境变量",
  useModelApi: "经 OpenDots 给它模型密钥",
  useModelApiHint: "上游要是 Anthropic 兼容的接口",
  tokenEnv: "令牌放进哪个环境变量",
  baseUrlEnv: "接口地址放进哪个环境变量",
  levels: "按档位的设置",
  levelsHint: "填了的档位才算支持，完全访问总是支持。都由智能体自己实现，OpenDots 没验证，派活都要你批准",
  modeId: "模式编号",
  modeIdHint: "智能体声明了 modes 的，开会话后切到这个模式",
  levelOn: (level: string) => `支持${level}`,
  save: "保存",
  saved: "已保存",
  // 添加
  addRegistry: "从注册表添加",
  addLocal: "填本地命令",
  registryNote: "列表来自官方 ACP 注册表，打开时拉一次（OpenDots 缓存 10 分钟）。添加后的条目是停用的：先安装，检测通过后再启用。",
  registrySearch: "搜索智能体",
  registryEmpty: "注册表里没有智能体",
  registryNoMatch: "没有匹配的智能体",
  registryAdd: "添加",
  registryAdded: "已添加",
  methodBinary: "二进制",
  localNote: "本机已经装好的 ACP 智能体。添加后的条目是停用的：检测通过后再启用。",
  localSubmit: "添加",
  needName: "要填名字",
  needCommand: "要填命令",
  // 系统（原来“系统和 Codex”里不属于 Codex 的几行，挪到“常规”最下面）
  system: "系统",
  // 内置轻量助手（D-356～D-363）
  builtinRoleNotice: "轻量助手随 OpenDots 自带，仅用于配环境与轻量文件/脚本任务，不建议替代 Codex 或 Claude 从事正式开发。",
  builtinSandboxReady: (mode: string) => mode === "windows_mxc"
    ? "Windows MXC 沙箱已启用：离线私有工作副本，平台敏感路径受保护；Windows 原生权限仍可能允许额外宿主文件读写和注册表读取。暂不支持联网、完全访问及删除回写。"
    : `系统沙箱已启用（${mode}）：离线只读、每步审批与工作区可写免派活批准，文件写入与断网由沙箱强制限制。`,
  builtinSandboxMissing: (reason: string | null) =>
    `当前无系统沙箱（${reason || "Windows / macOS 或未检测到可用 bwrap"}）：派活需你批准，非完全访问档位的命令每条进收件箱确认，且不提供“本会话都允许”。`,
  builtinWindowsSandboxMissing: (reason: string | null) =>
    `Windows 内置沙箱不可用（${reason || "隔离能力尚未通过检测"}）：内置 Agent 已停止启动，不会降级为无沙箱执行。修复后请重新检测。`,
  builtinSandboxShortReady: (mode: string) => `沙箱：${mode}`,
  builtinSandboxShortNone: "无系统沙箱",
  builtinProvider: "供应商",
  builtinProviderHint: "如 openai、anthropic、deepseek、ollama（与“供应商和密钥”里的名字一致）",
  builtinModelId: "模型编号",
  builtinModelIdHint: "留空时无法启用轻量助手；填好供应商和模型编号后会自动保存并检测",
  builtinSecret: "密钥名",
  builtinSecretHint: "密钥库里的名字；留空则沿用对应供应商的默认密钥或环境变量",
  builtinBaseUrl: "自定义接口地址",
  builtinBaseUrlHint: "可选；内置目录里没有的 OpenAI 兼容模型需要填，如 http://127.0.0.1:11434/v1",
  builtinContextWindow: "上下文窗口",
  builtinContextWindowHint: "可选正整数（token 数）；留空按模型目录默认值，轻量助手不做压缩、用满即停并自动汇报",
  builtinMaxRequests: "单次派活最多模型请求",
  builtinMaxRequestsHint: "默认 60 次（1～500），达到上限后停止并自动汇报",
  builtinMaxDuration: "单次派活最长时长（分钟）",
  builtinMaxDurationHint: "默认 30 分钟（1～240），超时后停止并自动汇报",
  builtinNeedProviderAndModel: "供应商和模型编号都要填",
  builtinPositiveInt: (label: string, min: number, max: number) => `${label}必须是 ${min}～${max} 的整数`,
} as const;

// ---------- 里程碑 4 · E2 块：派 Agent 的表单、审批卡片、Agent 详情、合并跳过检查（m4-spec 11.2、3.5、5.7、6.2、第 10 节） ----------

/** 四档的意思（m4-spec 3.1），不分哪家；各家实际的约束强度另写一行（contracts 的 enforcementText）。 */
export const levelMeaning: Record<AgentPreset, string> = {
  read_only: "读文件，跑不改东西的命令，不会来问你。用来读代码、做规划。",
  ask: "和只读一样；写文件、跑会改东西的命令，每一步都进你的收件箱。",
  workspace_write: "在工作区和自己的临时目录里写文件、跑命令；越出这个范围的进你的收件箱。日常改代码用。",
  full_access: "什么都不问：能读写你电脑上所有的文件（包括 ~/.ssh 这类私密文件），能执行任何命令。",
};

/** 新建 Agent 的表单（pages/agents/AgentForm.tsx）。 */
export const agentForm = {
  runtimeHint: (kind: string, version: string | null) => `${kind}${version ? ` ${version}` : ""} · 只列出启用、可用的，别的在设置里启用`,
  runtimeNone: "在设置的外部智能体里启用一个",
  runtimeEmpty: "没有可用的外部智能体",
  // 里程碑 7（m7-spec 11.1、13.2）：服务器上的电脑任务、项目
  hostOnLocal: "默认在本机。也可以选登记过的 SSH 服务器：电脑任务会在服务器上以你的账号运行",
  hostOnMachine: (name: string) => `这个电脑任务会在服务器 ${name} 上以你的账号运行；连不上时排队，等它连上`,
  projectOnMachine: (name: string) => `这个项目在服务器 ${name} 上：Agent 也在那台服务器上跑，外部智能体只列那台服务器的`,
  runtimeNoneOnMachine: (name: string, host: boolean) =>
    host
      ? `服务器 ${name} 上还没有验证支持电脑任务的条目：连上、检测过后自动建“Codex@${name}”`
      : `服务器 ${name} 上还没有能用的条目：连上、检测过后自动建“Codex@${name}”“Claude@${name}”`,
  // 里程碑 7（m7-spec 8.3，D-349；接 N1）：服务器上的 Codex 没有沙箱
  noSandboxTitle: "没有沙箱：",
  noSandboxDirect: "你在这里直接新建，提交表单就算批准了这一次，不再另弹批准卡。",
  sandboxProbing: (name: string) =>
    `服务器 ${name} 上 Codex 的沙箱还没探测完（连上、重新检测后自动探测）。要是探测成用不了：完全访问的开工前还要你批准一张写明风险的卡片，别的档位启动不了（转为失败）。`,
  modelsNone: "没取到模型列表，用默认模型",
  defaultModel: "默认模型",
  defaultModelNamed: (model: string) => `默认模型（${model}）`,
  downTo: (to: string) => `降为${to}`,
  unsupported: "不支持",
  enforcementOn: (name: string, enforcement: string) => `在「${name}」上：${enforcement}`,
  networkDefault: "默认不联网",
  networkWebToolsOnly: "关着只挡得住网页工具，命令照样能联网",
  networkOpen: "这个智能体在这一档关不住网",
  networkFullAccess: "完全访问不限网络",
} as const;

/** 请求卡（components/RequestCard.tsx）。 */
export const requestCard = {
  requestedLevel: (requested: string) => `请求的是${requested}`,
  enforcement: (text: string) => `约束强度：${text}`,
  spawnWhy: (reason: string) => `要你批准：${reason}`,
  blockedPath: (path: string) => `涉及路径：${path}`,
  sessionRules: (rules: string) => `以后这个会话里 ${rules} 都不再问`,
  approveSpawn: "批准派出",
  multi: "可多选",
  other: "其他…",
  ownPlaceholder: "自己写一个回答",
  answerPlaceholder: "你的回答",
  answerAll: "每个问题都要回答",
} as const;

/** Agent 详情和抽屉里的 Agent 面板（pages/agents/*）。 */
export const agentFacts = {
  runtimeAndLevel: "智能体 · 权限",
  networkInherent: "联网开关关着，但这个智能体在这一档关不住网",
  costShort: "花费",
  costNote: "Claude 估算",
  costTitle: "Claude 按价目表在本地算的会话累计花费，不是账单",
  // 订阅登录的 Claude 也报 total_cost_usd，但不按用量计费（m5-spec 6.1，审查 AG-1）
  costSubLabel: "按价目表折算",
  costSubNote: "走订阅额度，不计入花费",
  costSubTitle: "Claude 按价目表在本地算的会话累计。订阅登录不按用量计费：这个数不计入花费，花费上限也管不到",
  proxyLabel: "模型调用",
  proxyShort: (requests: number, input: string, output: string) => `${requests} 次 · 入 ${input} · 出 ${output}`,
  proxyTitle: (requests: number, input: string, cacheRead: string, cacheWrite: string, output: string) =>
    `经本机代理的模型调用（平台重启后从零算）：${requests} 次请求；输入 ${input}，缓存读 ${cacheRead}，缓存写 ${cacheWrite}；输出 ${output}`,
  interruptMayNotStop: "这个智能体不一定停得下正在跑的命令",
} as const;

/** 合并前的检查没有沙箱、跑不了时（m4-spec 第 10 节，pages/dots/drawer/rows.tsx 的合并记录）。 */
export const mergeSkip = {
  why: "本机没有装 Codex，合并前的检查没有沙箱可用，没有跑，所以没有合并。要合并只能由你来点。",
  /** 里程碑 7（m7-spec 8.3、6.6）：服务器上的项目，检查在服务器上跑，没跑是因为那台服务器上 Codex 的沙箱用不了（W1 留给 U2）。 */
  whyOn: (machine: string) => `服务器 ${machine} 上 Codex 的沙箱用不了，合并前的检查没有跑，所以没有合并。要合并只能由你来点。`,
  button: "不跑检查直接合并",
  confirmTitle: "不跑检查直接合并？",
  confirm: "直接合并",
  /** subject："任务单 #9「导入招商银行 CSV 流水」的改动"或"分支 docs-cmb"。 */
  confirmBody: (subject: string, target: string, machine: string | null = null) =>
    `会把${subject}合进 ${target}，合并前的项目检查一条都不跑。只在你确认过这些改动时这样做；${
      machine ? `服务器 ${machine} 上的沙箱能用之后（装好 bubblewrap、在机器页重新检测），合并会照常检查。` : "装上 Codex 之后的合并会照常检查。"
    }`,
  into: (target: string) => `合进 ${target}`,
} as const;

// ---------- 快捷键（D-278）：lib/keybindings.ts、设置的"快捷键"页（pages/settings/ShortcutsSettings.tsx） ----------

/** 设置 · 快捷键，和输入框下面那行说明。 */
export const kbText = {
  section: "快捷键",
  lead: "只存在这个浏览器里，改了马上生效。不带 Ctrl、Alt、⌘ 的字母、数字、符号键在输入框里不触发。菜单、对话框里的方向键、Esc、Tab 是固定的，不在这里改。",
  groups: { composer: "输入框", ui: "界面", nav: "跳转" },
  actions: {
    "composer.send": "发送消息",
    "composer.focus": "聚焦输入框",
    "drawer.close": "关闭抽屉",
    "sidebar.toggle": "收起/展开侧栏",
    "nav.newDot": t.shell.newDot,
    "nav.hierarchy": t.nav.hierarchy,
    "nav.workOrders": t.nav.workOrders,
    "nav.agents": t.nav.agents,
    "nav.inbox": t.nav.inbox,
    "nav.info": t.nav.info,
    "nav.memory": t.nav.memory,
    "nav.settings": t.nav.settings,
  },
  none: "未设置",
  add: "添加",
  capture: "按下组合键…",
  reset: "恢复默认",
  resetAll: "全部恢复默认",
  resetAllTitle: "全部恢复默认？",
  resetAllBody: "改过的快捷键都换回默认的键。",
  remove: (key: string) => `去掉 ${key}`,
  keysOf: (label: string) => `${label}的快捷键`,
  /** 录键时不收的键（设置页那一行下面的红字）。 */
  typesText: "这个键会打出字，不能在输入框里用",
  operatesPage: (mods: string) => `这个键要用来操作网页，得和 ${mods} 一起按`,
  browserKeeps: "浏览器自己用这个组合，网页收不到",
  usedBy: (label: string) => `已用于“${label}”`,
  moveHere: "改用在这里",
  /** 输入框下面的说明（components/Composer.tsx）。 */
  sendEnter: "Enter 发送 · Shift + Enter 换行",
  sendKeys: (keys: readonly string[]) => `${keys.join(" 或 ")} 发送`,
  sendButtonOnly: "点发送按钮发送",
  /** 抽屉右上角的关闭键。 */
  closeWith: (key: string) => `关闭（${key}）`,
} as const;

// ---------- 里程碑 5：系统通知（m5-spec 第 8 节，lib/notifier.ts、设置的"通知"页） ----------

export const notifyText = {
  section: "通知",
  /**
   * m5-spec 8.5 的如实标注，里程碑 6 照 m6-spec 5.8、10.2 改：托盘只看有没有任何网页会话的事件流连着（server 的 control/notify.ts），
   * 不管浏览器允没允许通知，所以网页开着、浏览器没允许时两边都不弹；标签页被休眠了、事件流还连着的也一样。
   * 托盘 10 秒内最多发一条，多出来的到点一起发，几条合成"还有 N 条，打开 OpenDots 查看"。
   */
  honest:
    "开着 OpenDots 网页（在后台标签也行）、而且这个浏览器允许了系统通知时，由网页弹出；所有浏览器里的 OpenDots 网页都关掉以后，由托盘弹出气泡（只在 Windows 的安装版和压缩包版里）。网页开着时托盘不弹：浏览器没允许通知，或者把标签休眠了，就两边都不弹。托盘的气泡同一时刻只显示一条，10 秒内最多一条，多的合成“还有 N 条”。",
  browserTitle: "这个浏览器",
  browserHint: "权限是浏览器按地址给的：别的浏览器、别的地址要各开一次。",
  enable: "开启系统通知",
  permissionLabel: "系统通知",
  permission: {
    granted: "已允许",
    default: "未决定",
    denied: "已拒绝",
    unsupported: "这个浏览器不支持",
    // 浏览器支持，是这个地址不让弹（不是安全上下文，审查 F-NT-4）
    insecure: "这个地址不能弹",
  },
  deniedHint: "浏览器已经拒绝了这个网页的通知。要改，去浏览器的网站设置里把这个地址的通知改成允许，再回来刷新。",
  unsupportedHint: "这个浏览器没有网页通知（Notification）。页面在前台时照样有页内提示和标题计数。",
  defaultHint: "点按钮后浏览器会问你一次。",
  grantedHint: "这个浏览器会弹系统通知。别的浏览器、别的地址要各开一次。",
  insecure: (port: string) =>
    `这个地址不是安全上下文，浏览器不给弹通知。改用 http://127.0.0.1:${port} 或 http://localhost:${port} 打开；这两个算两个地址，权限要各开一次。`,
  categoriesTitle: "弹哪些",
  // 只弹新出现的：网页认"事件流连上之前缓存里已经有的"（lib/notifier.ts 的 known），托盘认"这一轮服务挂上来时库里已经有的"
  // （server 的 control/notify.ts），所以分开写。
  categoriesHint: "存在服务端，所有浏览器和托盘的气泡共用。只弹新出现的：网页弹它连上事件流以后出现的，托盘弹 OpenDots 这次启动以后出现的；之前就有的不弹。",
  categories: {
    pendingRequests: ["待你处理", "收件箱里新出现的待处理请求，和侧栏的计数一样算"],
    dotQuestion: ["Dot 提问", "Dot 向你提的问题"],
    workOrderFinished: ["任务单结束", "完成或失败"],
    dotTrouble: ["Dot 出状况", "自动暂停、出错、上下文满、压缩失败、大脑调了自带的工具"],
    budget: ["预算", "花费快到上限、到了上限、任务单预算用完、定时任务错过、花费没有计量、模型价格未知"],
    vault: ["密钥库", "解锁口令连错 5 次、锁定中等你解锁"],
    scheduleFired: ["定时任务触发", "定时任务到点，叫醒了 Dot"],
    agentTurnEnded: ["Agent 一轮结束", "每个 Agent 的每一轮结束都弹，比较多"],
    // 里程碑 7（m7-spec 2.6 第 5 条、13.2）
    machineLink: ["机器连接", "和服务器的连接断了（上面的 Agent 已停下）、重新连上后清掉了上一次留下的进程"],
  },
  howTitle: "怎么弹",
  suppressWhenFocused: ["前台时不弹", "页面在前台而且有焦点时，只在页面右下角提示一下"],
  kindOnly: ["只显示种类", "通知里只写是什么事、哪个 Dot，不写内容"],
  test: "试弹一条",
  testTitle: "OpenDots · 试一下",
  testBody: "系统通知能弹出来。",
  /** 通知标题里的种类（"种类 · Dot 名"）。 */
  kind: {
    vaultLocked: "密钥库已锁定",
    scheduleFired: "定时任务到点",
    agentTurnEnded: "Agent 一轮结束",
  },
  vaultLockedBody: "口令模式下开机后要先解锁，Dot、Agent 和定时任务才会跑。",
  agentTurnBody: (agent: string, status: string) => `${agent}：${status}`,
  titleNote: "不管开没开系统通知，网页的标题前都会写上待你处理的请求数加需要注意的未读通知数，图标上加一个红点。",
  toastClose: "关闭提示",
  toastRegion: "页内提示",
} as const;

/** 设置 → API 令牌（m5-spec 第 5 节、11.2）。 */
export const tokenText = {
  section: "API 令牌",
  sectionDesc: "给你终端里的程序用（Claude Code、Codex、脚本），它们拿令牌经 MCP 或接口以你的名义操作 OpenDots。令牌只在领取那一次交给程序，OpenDots 只存它的哈希。",
  create: "新建令牌",
  createTitle: "新建令牌",
  empty: "还没有令牌。",
  name: "名字",
  nameHint: "1～60 字，会写进 Dot 收到的消息里（\"经「名字」\"），在没吊销的令牌里不能重名。",
  namePlaceholder: "比如：笔记本上的 Claude Code",
  scope: "档位",
  scopes: {
    read: ["只读", "能看所有数据、订阅事件流。不能改任何东西。"],
    operate: ["可操作", "另外能和 Dot 对话、暂停继续 Dot、派 Agent 和给它发消息、回答 Agent 和 Dot 的提问、取消任务单。不能新建或修改项目、Dot、设置。"],
    admin: ["管理", "另外能新建和修改项目、工作区、Dot，改设置，写入密钥（永远读不出），写记忆，管定时任务，调高花费上限。"],
  },
  approvalsWebOnly: "审批只能你在网页上处理。",
  adminLimit: "不能改程序路径、模型地址和密钥、审批开关。",
  expiry: "有效期",
  expiryChoices: { "7d": "7 天", "30d": "30 天", "90d": "90 天", "1y": "1 年", never: "永不过期" },
  submit: "建好并给出配对码",
  nameIssues: {
    empty: "要填名字",
    long: "名字最多 60 字",
    control: "名字不能有换行和控制字符",
    duplicate: "已经有一个没吊销的令牌叫这个名字",
  },
  state: { pending: "等待领取", active: "有效", expired: "已过期", revoked: "已吊销" },
  createdAt: "建立",
  claimedAt: "领取",
  lastUsedAt: "最后使用",
  expiresAt: "到期",
  never: "永不",
  revokedAt: "吊销",
  details: "详情",
  revoke: "吊销",
  revokeTitle: (name: string) => `吊销令牌「${name}」？`,
  revokeBody: "之后用它的请求一律被拒，开着的连接 1 秒内断开。已经被接受的操作不撤销：它建的 Agent、发出的消息照常，要停在网页上停。吊销了不能恢复，要用就新建一个。",
  // 配对码
  pairingTitle: "配对码",
  pairingHint: "5 分钟内有效，用一次就作废。配对码只显示在这个标签页里，刷新或重启 OpenDots 后要重新生成。",
  pairingLeft: (left: string) => `还剩 ${left}`,
  pairingExpired: "配对码已过期，没被用掉的令牌还在等领取。",
  pairingNone: "这个标签页里没有能用的配对码（刷新过页面，或者是在别处建的）。",
  regenerate: "重新生成配对码",
  regenerateHint: "旧的配对码马上作废。",
  copy: "复制",
  copied: "已复制",
  tabs: { claude: "Claude Code", codex: "Codex", other: "其他程序" },
  stepPair: "1. 在终端里领取令牌（用 OpenDots 的 Node 跑小程序 opendots-mcp，路径已经填好，复制就能运行）：",
  stepPairUnknown: "1. 在终端里领取令牌（用安装包附带的 Node 跑小程序 opendots-mcp.mjs；这个版本的 OpenDots 没告诉网页它们在哪，尖括号要换成真实路径）：",
  shell: { powershell: "PowerShell：", cmd: "命令提示符（cmd）：" },
  stepPairNote: "它把令牌写进只有你能读的令牌文件，令牌本身不打印，然后打印下一步的命令，路径都已经填好。",
  stepAdd: (app: string) => `2. 接到 ${app}（照上一步打印的运行；重新配对时先运行第一条删掉旧的）：`,
  pathsNote: "网页不知道 Node、opendots-mcp.mjs 和配置目录在哪，下面的尖括号要换成真实路径；照抄上一步打印的最省事。",
  pathsKnown: "路径是运行 OpenDots 的这台机器上的，和上一步打印的一样。在别的机器上的终端里用时，照那边 pair 打印的运行。",
  // 已领取的令牌：重新接到 Claude Code、Codex（m6-spec 4.9：安装位置变了的通知链到令牌页，要有能复制的命令）。
  // 这里没有"上一步"：路径那句不说"和上一步打印的一样"（安装位置变了以后正好不一样）。
  reconnectTitle: "接到 Claude Code、Codex",
  reconnectIntro: "安装位置变了，或者要接到另一个程序时，运行下面两条：第一条删掉旧的，第二条按这次的位置重新加。令牌文件还是原来那个，不用重新领取。",
  reconnectInstaller: "安装版的路径不带版本号，升级以后不用重新加；挪了安装位置、或者从压缩包版换成安装版时才要重新运行。",
  reconnectPathsKnown: "路径是运行 OpenDots 的这台机器上的。在别的机器上的终端里用时，照那边 pair 打印的运行。",
  reconnectPathsNote: "网页不知道 Node、opendots-mcp.mjs 和配置目录在哪，下面的尖括号要换成真实路径。",
  otherIntro: "能设请求头的程序（脚本、别的 MCP 客户端）可以不用小程序，自己领取后直接连：",
  otherClaim: "领取（只能用一次，响应里的 token 只出现这一次，自己存好）：",
  otherUse: "之后每个请求带上请求头：",
  otherMcp: (url: string) => `MCP 端点：${url}/mcp；接口：${url}/api/v1/…（和网页同一套）。令牌不能放在地址里。`,
  otherAccept: "调 /mcp 时请求头 Accept 要同时带 application/json 和 text/event-stream。",
  otherTicket: (url: string) =>
    `不能设请求头的程序（比如浏览器的 EventSource）连事件流：先带着令牌 POST ${url}/api/v1/stream-tickets 拿一张临时凭证，60 秒内用 ${url}/api/v1/events?ticket=<临时凭证> 连一次，用过就作废，断线重连要重新拿。`,
  otherWarn: "不要把令牌直接写进 ~/.claude.json 或 ~/.codex/config.toml（claude mcp add --header 就会这样）：这两个文件不在拒绝读取清单里，Agent 能读到。",
  // 详情
  detailTitle: "令牌详情",
  rename: "改名",
  renameSave: "保存名字",
  renameHint: "改了以后，Dot 以后收到的消息里写新名字；已经收到的不改。",
  // 过期、吊销的下一步（审查 F-TK-2）
  nextStep: {
    expired: "已过期，不能再用。要继续用就新建一个令牌，再在终端里重新配对（先删掉旧的配置）。",
    revoked: "已吊销，不能再用，也不能恢复。要继续用就新建一个令牌，再在终端里重新配对（先删掉旧的配置）。",
  },
  activityTitle: "最近的操作",
  activityEmpty: "还没有用它做过操作（只记提交的命令，读数据不记）。",
  activityRejected: "被拒绝",
  notFound: "没有这个令牌（可能已经被删掉了）。",
  // 网页会话
  webTitle: "网页会话",
  webDesc: "配对过的浏览器。吊销后那个浏览器的下一个请求就要重新配对（在终端里打开配对链接）。",
  webEmpty: "没有别的网页会话。",
  webCurrent: "这个浏览器",
  webName: (n: number) => `浏览器 ${n}`,
  webExpires: "过期",
  webRevokeTitle: (current: boolean) => (current ? "吊销这个浏览器的会话？" : "吊销这个网页会话？"),
  webRevokeBody: (current: boolean) =>
    current ? "相当于在这个浏览器上退出：之后要在终端里重新打开配对链接才能用。" : "那个浏览器的下一个请求就要重新配对。",
  // 如实标注
  honestTitle: "如实标注",
  honestRows: [
    ["令牌只能做它那一档的事；审批、令牌管理、外部智能体条目只能在网页上；管理档也不能改地址加密钥、启动程序、审批开关这类设置", "平台强制"],
    ["吊销以后，后面的请求和命令都被拒", "平台强制"],
    ["长期令牌不出现在地址、日志、事件、回执里", "平台强制"],
    ["外部程序派 Agent 照 Dot 的批准规则", "平台强制"],
    [
      "令牌文件只有你能读",
      "尽力而为：Linux、macOS 靠 0600，Windows 靠 %APPDATA% 的默认权限；Codex 只读、工作区可写的 Agent 读不到（拒绝读取）；完全访问、Claude、dsh 的 Agent 能读到",
    ],
    ["OpenDots 自己的 Agent、Dot 不加载你的 opendots MCP", "尽力而为"],
    ["防住以你身份运行的恶意程序", "防不住：它能读令牌文件，也能直接做你能做的一切"],
  ] as const,
  honestRule: "说法",
  honestStrength: "力度",
  selfAgentsNote:
    "OpenDots 自己的 Agent 和 Dot 用不上你的令牌，但这只是尽力而为：平台给它们的服务叫 opendots_agent、opendots_dot，Codex Agent 的线程里关掉你名叫 opendots 的那一条；你把服务改了名，或者 Agent 是完全访问的，就挡不住。",
  /** 详情里的操作：命令种类写成人话（认不出的原样写）。 */
  commandType: {
    "dot.message.send": "给 Dot 发消息",
    "dot.archive": "归档 Dot",
    "dot.pause": "暂停 Dot",
    "dot.resume": "继续 Dot",
    "dot.retry": "让 Dot 重试",
    "dot.compact": "压缩 Dot 的上下文",
    "dot.session.start_new": "给 Dot 新开会话",
    "dot.create": "新建 Dot",
    "dot.update": "修改 Dot",
    "work_order.cancel": "取消任务单",
    "work_order.set_budget": "设任务单预算",
    "agent.create": "新建 Agent",
    "agent.message.send": "给 Agent 发消息",
    "agent.interrupt": "打断 Agent",
    "agent.stop": "停止 Agent",
    "agent.reopen": "重新打开 Agent",
    "agent.archive": "归档 Agent",
    "agent.handover": "把 Agent 交给 Dot",
    "request.respond": "回答提问",
    "info.stop": "停止信息搜集",
    "notification.read": "标记通知已读",
    "project.create": "新建项目",
    "project.update": "修改项目",
    "command_config.propose": "提议检查命令",
    "workspace.create": "新开工作区",
    "workspace.reinit": "重新初始化工作区",
    "workspace.remove": "清理工作区",
    "settings.update": "改设置",
    "secret.put": "写入密钥",
    "secret.delete": "删除密钥",
    "memory.create": "写记忆",
    "memory.update": "改记忆",
    "memory.delete": "删记忆",
    "memory.revert": "撤销记忆的改动",
    "user_profile.update": "改用户档案",
    "schedule.create": "新建定时任务",
    "schedule.update": "修改定时任务",
    "schedule.pause": "暂停定时任务",
    "schedule.resume": "恢复定时任务",
    "schedule.delete": "删除定时任务",
    "api_token.claim": "领取令牌",
  } as Readonly<Record<string, string>>,
} as const;

/** Dot 的大脑（m5-spec 2.1、4.11、11.2）：Dot 表单的"大脑"一节、设置里的"Dot 的大脑"、Dot 页头部。 */
export const brainText = {
  section: "Dot 的大脑",
  formTitle: "大脑",
  formDesc: "Dot 用什么来想事情。外部大脑用你已经配好的 Codex 或 Claude Code 条目，工具和权限和直接调模型 API 时一样。",
  kinds: {
    api: ["直接调模型 API", "用下面填的模型供应商、模型和密钥（默认）"],
    codex: ["Codex", "用外部智能体里的一个 Codex 条目，按它的登录方式计费"],
    claude: ["Claude", "用外部智能体里的一个 Claude Code 条目，按它的登录方式计费"],
  },
  kindShort: { api: "模型 API", codex: "Codex", claude: "Claude" },
  runtime: "条目",
  runtimeHint: "在设置的“外部智能体”里管。用不了的灰着，写了原因。",
  runtimePick: "选一个条目",
  noRuntime: (kind: string) => `还没有 ${kind} 条目，先到设置的“外部智能体”里加一个。`,
  model: "模型",
  modelHint: "条目探测到的模型；不选用条目的默认模型。",
  modelDefault: (m: string | null) => (m ? `用默认（${m}）` : "用默认"),
  effort: "思考强度",
  effortDefault: "用默认",
  contextWindow: "上下文窗口",
  contextWindowHint: "可选，覆盖对方上报的窗口；为空用对方上报的。",
  /** Codex、Claude 都还没有用真模型验收过：Dot 表单选外部大脑时、Dot 的大脑卡片上照实写。 */
  notAccepted: "这个大脑还没有用真模型验收过：只用模拟的程序测过，真用起来可能遇到还没发现的问题。",
  reason: {
    disabled: "已停用",
    notInstalled: "没装",
    needsAuth: "没登录",
    error: (m: string | null) => (m ? `出错：${m}` : "出错"),
    unchecked: "还没核对过自带工具能不能关掉（到设置的“外部智能体”里点 Codex 的“重新核对”）",
    // 按核对没过的种类写（A 块收尾，网页审查 F-04、FORM-1）：先写结论，再写先做什么；D-308 的勾选放在后面，是另一个选择
    toolCheckStale: (checked: string | null, now: string | null) =>
      `还没核对过 Codex ${now ?? "（版本未知）"} 的自带工具能不能关掉（上次核对的是 ${checked ?? "别的版本"}，版本变了要重新核对）`,
    extraToolsNext: "。先在 Codex 的配置里关掉它，再到外部智能体里“重新核对”",
    ackAlternative: "；也可以勾上下面的“我知道它可能执行只读命令”，不执行命令只靠提示词",
    recheckNext: "。到外部智能体里“重新核对”",
  },
  /** 条目用不了时，选项后面那个去条目卡片处理的链接（A 块收尾，网页审查 FORM-1）。 */
  runtimeFix: {
    disabled: "去外部智能体里启用",
    notInstalled: "去外部智能体里看怎么装",
    needsAuth: "去外部智能体里看怎么登录",
    error: "去外部智能体里看看",
    recheck: "去外部智能体里重新核对",
  },
  /** D-308 的退路（第 16 节第 23 题、11.2）：每个 Dot 单独勾，只能在网页上勾。 */
  ackLabel: "我知道它可能执行只读命令",
  ackHint:
    "这个 Codex 的自带工具关不干净（上面写了核对的结论）。勾上后可以选它：不执行命令只靠提示词，运行中调了自带工具只记下来、不暂停。挡住它的是平台强制的权限配置：只读、整个拒绝读取 /、断网、审批一律拒绝，命令一律失败。只对这个 Dot 生效，只能在网页上勾。",
  ackWithdraw: "收回勾选后，这个 Dot 不能再用核对没通过的 Codex 条目；正跑在退路模式上的会话会被关掉。",
  fallbackHint: "不执行命令只靠提示词（自带工具关不干净，你勾了“我知道它可能执行只读命令”）",
  /** 你在 CODEX_HOME 里的用户级说明（m5-spec 2.16，D-314）：Codex 每一轮把它带进 Dot 的上下文，关不掉。 */
  userInstructions: (path: string) =>
    `${path} 会被 Codex 带进这个 Dot 的上下文，每一轮重新读，关不掉。Dot 会被告知那是你写给编程智能体的规矩、不用照做，但这只靠提示词；不想让 Dot 看到，就把里面的内容挪走。`,
  ackMissing: "这个 Codex 条目的自带工具关不干净：勾上“我知道它可能执行只读命令”才能用它",
  runtimeProblem: (name: string, reason: string) => `条目“${name}”现在用不了：${reason}`,
  /** D-149 的条款提示（第 4.11 节）：选订阅登录的 Claude 条目承载 Dot 时再显示一次；"命令能读到登录凭据"一条分开写。 */
  subscriptionTerms:
    "Anthropic 的条款要求用 Agent SDK 做的应用用 API 密钥认证，也不许转用订阅的登录凭据。OpenDots 夹在你和 Claude Code 之间，算不算违反由你判断，风险由你承担。",
  subscriptionCreds: "Agent 执行的命令能读到这个条目配置目录里的登录凭据；这一条对 Dot 不适用：Dot 不执行命令。",
  subscriptionCost: "订阅，不计费",
  confirmTitle: "换大脑？",
  confirm: "会新开会话，用 OpenDots 记录的对话生成摘要接上。",
  confirmDetail: "在 Dot 下一次空闲时换。新的大脑用不上旧的缓存，生成摘要要调一次模型。",
  confirmOk: "换",
  // 设置 → Dot 的大脑（dotBrain.*）
  settingsDesc: "只对跑在 Codex、Claude 上的 Dot 起作用。",
  idleStopMin: ["空闲多久停进程", "大脑的进程空闲这么久就停掉，下次有事再起、恢复会话（不调模型）；0 是不停"],
  codexAutoCompactFraction: ["Codex 自动压缩的位置", "下发给 Codex 的自动压缩阈值，占上下文窗口的比例（0.05～1）"],
  toolTimeoutSec: ["工具调用的超时", "大脑调一次 OpenDots 的工具最多等多久"],
  compactTimeoutSec: ["压缩的超时", "让大脑按要求压缩上下文最多等多久，超时算压缩失败"],
  summaryTimeoutSec: ["生成摘要的超时", "换大脑、新开会话接替时，用记下的对话生成摘要最多等多久"],
  claudeCacheTtl: ["Claude 的缓存时长", "1 小时的缓存写入贵一些，两次唤醒隔得久时更省；5 分钟的便宜，隔得久就过期"],
  cacheTtl: { "1h": "1 小时", "5m": "5 分钟" },
  reseedMaxChars: [
    "Claude 压缩后直接补回的上限",
    "压缩后要补回的状态板、记忆索引不超过这么多字时由钩子直接补回；超过的，这一轮结束后再追加全文。不要调到 1 万以上：Claude 会把超过 1 万字的钩子输出存成文件、只留开头的预览，Dot 读不到文件，等于没补回",
  ],
  /** Dot 页头部的一格。 */
  statLabel: "大脑",
  defaultModel: "默认模型",
} as const;

// ---- 里程碑 5（m5-spec 7、11.2）：定时任务 ----

export const scheduleStatus: Record<ScheduledTaskStatus, string> = {
  active: "生效中",
  paused: "已暂停",
  ended: "已结束",
  deleted: "已删除",
};

/** 停机错过了怎么办（catchUp）。 */
export const scheduleCatchUp: Record<"once" | "skip", [string, string]> = {
  once: ["补跑一次", "平台没在运行时错过的，起来后补跑一次（错过几次都只补一次）"],
  skip: ["跳过", "错过的不补，等下一次"],
};

/** 时间构造器的三种写法。 */
export const scheduleKind: Record<"once" | "interval" | "daily", string> = {
  once: "一次",
  interval: "每隔一段时间",
  daily: "每天几点",
};

/** 1=周一…7=周日。 */
export const WEEKDAY_SHORT = ["", "一", "二", "三", "四", "五", "六", "日"] as const;
