// SPDX-License-Identifier: GPL-3.0-or-later
// 设置 → 数据目录（m5-spec 第 10 节、11.2）的纯逻辑和文字：来源、各部分的名字、搬家的步骤（填路径 → 检查结果 → 确认 → 进度）、
// 进度的阶段、上次搬家的结果、旧目录。界面在 DataDirSettings.tsx、gate/MaintenancePage.tsx。
import type { ActiveRelocation, DataDirCheckResult, DataDirSource, LastRelocation, RelocationPhase } from "../../api/dataDir.ts";
import { formatBytes } from "../../lib/format.ts";

export const dataDirText = {
  section: "数据目录",
  lead: "Dot、任务单、记忆、工作区、输出都在数据目录里。可以把它整个搬到本机的另一个位置，搬完一切照常；不是换电脑。",
  move: "搬到别的位置",
  restartNote:
    "搬家像一次重启：正在跑的 Agent 会停下，记为“已中断”，搬完后 Dot 会收到通知，由它决定让哪些接着做；Agent 不会自己续跑。到时 Codex 的 Agent 接着用原来的线程（工作目录换成新位置），Claude、dsh 的 Agent 开新会话，带上接续说明。Claude 上的 Dot 会新开会话接替（要生成一次摘要）。",
  previousNote:
    "确认新位置没问题后可以删掉。旧目录里的工作区已经停用（.git 改了名），不要改回来在那里用 git：它们和新位置共用项目里的记录。",
  deleteBody: "会整个删掉这个旧目录；如果旧的主密钥文件在默认位置、也不是现在用的那个，一起删掉。删了不能恢复。",
} as const;

/**
 * 确认那一步的"一律复制"说明。取消以后没被改过的是现在用的这个数据目录，写出路径（审查 F-14：
 * 不说"旧目录"，那个词留给下面"旧目录"一节，指搬走以后留下的目录）。
 */
export function copyNoteText(here: string): string {
  return `一律复制、核对通过才切换；搬完旧目录原样留着当备份。复制、核对的时候可以取消，取消后在原地重启，现在的数据目录 ${here} 没被改过。`;
}

export function sourceText(source: DataDirSource): { label: string; note: string | null } {
  switch (source) {
    case "env":
      return { label: "环境变量 OPENDOTS_DATA_DIR", note: "搬完要把这个环境变量改成新位置，否则下次启动会被拒绝。" };
    case "pointer":
      return { label: "网页上搬家时记下的位置", note: null };
    case "default":
      return { label: "默认位置", note: null };
  }
}

/**
 * 顶层各部分的名字（审查 F-09：照服务端实际建的目录和文件写）。认不出的照原样显示。
 * 外部智能体装在 acp/；汇报在 reports/；Claude 组件在 claude-sdk/；bin/ 是 Windows 上管进程用的小程序，empty-hooks/ 是平台跑 git 时指给它的空钩子目录。
 */
const PART_LABELS: Record<string, string> = {
  "opendots.db": "数据库",
  "opendots.db-wal": "数据库（附带文件）",
  "opendots.db-shm": "数据库（附带文件）",
  "opendots.db-journal": "数据库（附带文件）",
  worktrees: "工作区",
  outputs: "输出",
  reports: "汇报",
  logs: "日志",
  memory: "记忆",
  dots: "Dot",
  agents: "Agent",
  info: "信息搜集",
  acp: "外部智能体",
  "claude-sdk": "Claude 组件",
  tmp: "临时文件",
  bin: "其他（管进程的小程序）",
  "empty-hooks": "其他（空目录）",
  "instance.lock": "其他（防止同时开两个的锁）",
  "instance.json": "其他（防止同时开两个的锁）",
};

export function partLabel(name: string): string {
  return PART_LABELS[name] ?? name;
}

// ---------- 搬家的步骤 ----------

export type RelocateStep = "target" | "check" | "confirm";

/** 检查通过、警告都勾了，才能往下走。 */
export function canProceed(result: DataDirCheckResult | null, accepted: ReadonlySet<string>): boolean {
  return !!result && result.ok && result.warnings.every((w) => accepted.has(w.code));
}

/** 检查结果的空间那一行："要 1.2 GB，剩 30 GB"。查不到剩余空间时只写要多少。 */
export function spaceText(r: Pick<DataDirCheckResult, "requiredBytes" | "freeBytes">): string {
  return r.freeBytes === null ? `要 ${formatBytes(r.requiredBytes)}（查不到剩余空间）` : `要 ${formatBytes(r.requiredBytes)}，剩 ${formatBytes(r.freeBytes)}`;
}

/** 确认那一步："正在跑的 Agent 2 个、正在处理消息的 Dot 1 个"。都没有时写"现在没有正在跑的"。 */
export function runningText(running: { agents: number; dots: number }): string {
  if (running.agents === 0 && running.dots === 0) return "现在没有正在跑的 Agent，也没有正在处理消息的 Dot。";
  return `正在跑的 Agent ${running.agents} 个、正在处理消息的 Dot ${running.dots} 个。`;
}

// ---------- 进度 ----------

export const PHASE_TEXT: Record<RelocationPhase, string> = {
  quiescing: "正在停下 Dot、Agent 和定时任务",
  copying: "正在复制",
  verifying: "正在核对",
  master_key: "正在放主密钥",
  switching: "正在切换到新位置",
  restarting: "正在用新位置重启",
  failed: "没搬成，正在原地重启",
  crashed: "中途出了意外",
  exiting: "出了意外，OpenDots 正在退出：要你重新启动它",
};

/** 停下、复制、核对的时候能取消（10.3）。 */
export function canCancel(phase: RelocationPhase): boolean {
  return phase === "quiescing" || phase === "copying" || phase === "verifying";
}

/**
 * 进度，0～100；没搬成、出了意外时是 null（不画进度条，审查 F-14）。
 * 复制、核对各自从 0 涨到 100（核对时服务端报的是核对过的字节数，要把每个文件重算一遍 sha256，可能和复制一样久）；
 * 总数为 0 时（刚开始、空目录）算 0；核对以后的放主密钥、切换、重启算满。
 */
export function progressPercent(r: Pick<ActiveRelocation, "phase" | "copiedBytes" | "totalBytes">): number | null {
  switch (r.phase) {
    case "quiescing":
      return 0;
    case "copying":
    case "verifying":
      if (r.totalBytes <= 0) return 0;
      return Math.max(0, Math.min(100, Math.floor((r.copiedBytes / r.totalBytes) * 100)));
    case "failed":
    case "crashed":
    case "exiting":
      return null;
    default:
      return 100;
  }
}

export function progressText(r: Pick<ActiveRelocation, "phase" | "copiedBytes" | "totalBytes">): string {
  if (r.phase !== "copying" && r.phase !== "verifying") return PHASE_TEXT[r.phase];
  return `${PHASE_TEXT[r.phase]}：${formatBytes(r.copiedBytes)} / ${formatBytes(r.totalBytes)}`;
}

/** 上次搬家（已经结束的记录）怎么样了；还没结束的（崩溃后下次启动会补完）也照实写。 */
export function lastRelocationText(r: LastRelocation, here: string): string {
  const toHere = r.to === here;
  switch (r.state) {
    case "done":
      return toHere ? `从 ${r.from} 搬到了这里。` : `从这里搬到了 ${r.to}。`;
    case "failed":
      return `上次搬到 ${r.to} 没搬成${r.reason ? `：${r.reason}` : ""}。已经在原地重启，现在的数据目录 ${here} 没被改过；可以换个位置再试。`;
    case "switched":
      return "上次搬家已经切换到新位置，善后还没做完：下次启动时会补完。";
    default:
      return "上次搬家中途停了：下次启动时会按记录补完或者撤回。";
  }
}
