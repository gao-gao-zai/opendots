// SPDX-License-Identifier: GPL-3.0-or-later
// 登录时自启的判断（m6-spec 6.2～6.5，E 块）：托盘原样报注册表的事实（autostart.facts），这里判断状态、选动作。都是纯函数：
// 不碰注册表、不发消息、不看时钟。谁在什么时候问、做完再报给托盘，在 control/autostart-flow.ts；网页的两条路由在 http/autostart.ts。
//
// 状态（第 6.2 节的表，autostartStatus）：
// - Run 里没有 OpenDots（runValue 为 null，或者是空的）：off。
// - Run 的值指向这一份：exe 路径和 selfCommand 的不分大小写比（/ 和 \ 算一样，\\?\ 前缀去掉），路径带不带引号都认，
//   参数（--autostart）原样比（托盘认参数分大小写）。StartupApproved 是启用（见下）为 on，不是为 disabled_by_you。
// - 指向这一份的 exe，但参数不一样（没有 --autostart、多了别的）：other_copy，limitNote 写明，"改成这一份"（repoint）就改正了。
//   不算 on：登录时托盘会当成手动启动、打开浏览器；也不算"指向别的 exe"。（E 块定的，spec 没写。）
// - 指向别的 exe：targetExists 为 true 是 other_copy，false 是 moved（托盘只在确定不在时报 false，查不了的报 true）。
//   Run 的值看不懂（引号不配对）的，也照"别的 exe"算，otherPath 是原文。
// - selfCommand 看不懂（托盘不会报这样的）：unsupported。没有托盘连着、托盘 2 秒没回的 unsupported 不在这里（http/autostart.ts 的 unsupportedAutostart）。
//   "开发版、Linux"没有托盘（托盘只有 Windows 的安装版和压缩包版有），落在"没有托盘连着"那一条。
//
// StartupApproved\Run 的值（approvedState）：
// - 没有这个值：启用。全 0（含空的）：启用（Electron 的认法）。
// - 至少 4 个字节：看第一个 DWORD（小端）：2 或 6 启用，3 是你在任务管理器里关了。长度不是 12 字节的也只看它：后 8 个字节是关掉的时间，只是记录。
// - 别的值、不到 4 个字节又不是全 0、不是十六进制：认不出。照表里"StartupApproved 不是启用"算 disabled_by_you，limitNote 写明。
//   理由：程序自己从不写 StartupApproved（6.2"你关掉的，程序自己永远不改回去"），认不出时给你"重新打开"按钮、由你点，
//   比当成开着、让你以为登录时会启动更稳妥；判错了也只是显示，不会自动改什么。（E 块定的。）
import type { AutostartAction, AutostartInfo, AutostartStatus, TrayLaunchedBy, TrayMessageOf } from "@opendots/contracts";

/** 托盘原样报的注册表事实（autostart.facts 去掉 t、id）。 */
export type AutostartFacts = Omit<TrayMessageOf<"autostart.facts">, "t" | "id">;

/** Run 里的命令行不超过 260 个字符（微软文档，第 6.1 节）：超了托盘也拒绝写，这里先挡下、说明原因。 */
export const RUN_COMMAND_MAX_CHARS = 260;

/** StartupApproved 第一个 DWORD 表示启用的值、表示被你关了的值（第 6.2 节）。 */
const APPROVED_ENABLED = new Set([2, 6]);
const APPROVED_DISABLED = 3;

// ---------- 命令行 ----------

/** Run 的值拆成 exe 和参数。 */
export interface RunCommand {
  /** exe 的路径（去掉引号）。 */
  exe: string;
  /** 后面的参数，空白合成一个空格、去掉头尾的空白。 */
  args: string;
}

/**
 * 拆 Run 的值（照托盘 Autostart.ExtractExePath 的取法）：开头（去掉前导空白）是引号就取引号里面的，没有配对的引号算看不懂（null）；
 * 不带引号时取到第一个"以 .exe 结尾、后面是空白或到头"的位置，没有 .exe 时取第一个空白之前的。空的为 null。
 */
export function parseRunCommand(value: string): RunCommand | null {
  const s = value.replace(/^[ \t]+/, "");
  if (s.trim() === "") return null;
  let exe: string;
  let rest: string;
  if (s.startsWith('"')) {
    const close = s.indexOf('"', 1);
    if (close < 0) return null;
    exe = s.slice(1, close);
    rest = s.slice(close + 1);
  } else {
    const m = /\.exe(?=[ \t]|$)/i.exec(s);
    const end = m ? m.index + 4 : s.search(/[ \t]/);
    exe = end < 0 ? s : s.slice(0, end);
    rest = end < 0 ? "" : s.slice(end);
  }
  if (exe === "") return null;
  return { exe, args: rest.replace(/\s+/g, " ").trim() };
}

/** 比 exe 路径用：去掉 \\?\ 前缀，/ 当成 \，不分大小写（Windows 的路径不分大小写）。 */
function pathKey(p: string): string {
  const s = p.startsWith("\\\\?\\") && !/^\\\\\?\\UNC\\/i.test(p) ? p.slice(4) : p;
  return s.replace(/\//g, "\\").toLowerCase();
}

/** 两个 exe 路径是不是同一个（第 6.2 节"路径不分大小写比"）。 */
export function sameExe(a: string, b: string): boolean {
  return pathKey(a) === pathKey(b);
}

// ---------- StartupApproved ----------

export type ApprovedState = "enabled" | "disabled" | "unrecognized";

/** StartupApproved\Run 里同名值的十六进制（托盘报的是小写、不带分隔符；这里也容忍大写和空白）→ 启用、你关了、认不出。 */
export function approvedState(hex: string | null): ApprovedState {
  if (hex === null) return "enabled";
  const s = hex.replace(/\s+/g, "");
  if (!/^[0-9a-f]*$/i.test(s) || s.length % 2 !== 0) return "unrecognized";
  const bytes: number[] = [];
  for (let i = 0; i < s.length; i += 2) bytes.push(Number.parseInt(s.slice(i, i + 2), 16));
  if (bytes.every((b) => b === 0)) return "enabled";
  if (bytes.length < 4) return "unrecognized";
  const dword = (bytes[0]! | (bytes[1]! << 8) | (bytes[2]! << 16) | (bytes[3]! << 24)) >>> 0;
  if (APPROVED_ENABLED.has(dword)) return "enabled";
  if (dword === APPROVED_DISABLED) return "disabled";
  return "unrecognized";
}

// ---------- 状态 ----------

/** 判断的结果：状态，加上网页要显示的另一份的路径、说明。 */
export interface AutostartJudgement {
  status: AutostartStatus;
  /** other_copy、moved 时 Run 里指向的那个 exe（看不懂的是 Run 的原文）；别的为 null。 */
  otherPath: string | null;
  /** 给你看的说明（为什么是这个状态）；没有为 null。 */
  note: string | null;
}

/** 给你看的话（网页的 limitNote、409 的原因、托盘的气泡）。 */
export const AUTOSTART_TEXT = {
  selfUnknown: "托盘报的这一份的启动命令看不懂，不能在这里设置登录时启动",
  sameExeOtherArgs: (run: string) => `自启指向的是这一份，但命令和这一份要写的不一样（${run}）；点"改成这一份"改正`,
  approvedUnknown: (hex: string) => `任务管理器里的启用标记认不出（${hex}），按"你关掉了"算；点"重新打开"会写回启用`,
  tooLong: (n: number) => `自启的命令行有 ${n} 个字符，超过了 Windows 的上限 ${RUN_COMMAND_MAX_CHARS} 个，没法写进去。把 OpenDots 放到路径短一点的文件夹里再试。`,
} as const;

/** 第 6.2 节的表：事实 → 状态（带另一份的路径、说明）。 */
export function judgeAutostart(facts: AutostartFacts): AutostartJudgement {
  const self = parseRunCommand(facts.selfCommand);
  if (!self) return { status: "unsupported", otherPath: null, note: AUTOSTART_TEXT.selfUnknown };
  if (facts.runValue === null || facts.runValue.trim() === "") return { status: "off", otherPath: null, note: null };
  const run = parseRunCommand(facts.runValue);
  if (run && sameExe(run.exe, self.exe)) {
    if (run.args !== self.args) return { status: "other_copy", otherPath: run.exe, note: AUTOSTART_TEXT.sameExeOtherArgs(facts.runValue) };
    const approved = approvedState(facts.approved);
    if (approved === "enabled") return { status: "on", otherPath: null, note: null };
    return { status: "disabled_by_you", otherPath: null, note: approved === "unrecognized" ? AUTOSTART_TEXT.approvedUnknown(facts.approved ?? "") : null };
  }
  const otherPath = run ? run.exe : facts.runValue;
  return { status: facts.targetExists ? "other_copy" : "moved", otherPath, note: null };
}

/** 纯函数 autostartStatus(facts)（第 6.2 节）。 */
export function autostartStatus(facts: AutostartFacts): AutostartStatus {
  return judgeAutostart(facts).status;
}

/** 这个动作要写 Run（enable、repoint）而 selfCommand 超过 260 个字符：写不进去的原因；写得进去、不写 Run 的为 null。 */
export function runWriteBlocked(action: AutostartAction, facts: AutostartFacts): string | null {
  if (action !== "enable" && action !== "repoint") return null;
  return facts.selfCommand.length > RUN_COMMAND_MAX_CHARS ? AUTOSTART_TEXT.tooLong(facts.selfCommand.length) : null;
}

/** GET /api/v1/autostart 的那一份（AutostartInfo）：command 是 selfCommand；命令太长、认不出的写进 limitNote。 */
export function autostartInfo(facts: AutostartFacts): AutostartInfo {
  const j = judgeAutostart(facts);
  const notes = [j.note, j.status !== "unsupported" && facts.selfCommand.length > RUN_COMMAND_MAX_CHARS ? AUTOSTART_TEXT.tooLong(facts.selfCommand.length) : null].filter(
    (n): n is string => n !== null,
  );
  return { status: j.status, command: facts.selfCommand, otherPath: j.otherPath, limitNote: notes.length > 0 ? notes.join("\n") : null };
}

/** 这一份 OpenDots 的 exe（selfCommand 里的路径）；看不懂为 null。 */
export function selfExe(facts: AutostartFacts): string | null {
  return parseRunCommand(facts.selfCommand)?.exe ?? null;
}

// ---------- 动作选择 ----------

/**
 * 托盘菜单的"登录时启动"（autostart.set {on}，第 6.3 节）：on 是你想要的结果，不是切换，重复发也安全。
 * - on: true：off → enable，disabled_by_you → reenable，other_copy、moved → repoint，on、unsupported → 不动。
 * - on: false：on → disable，其余不动（别的那一份的值不删；disabled_by_you 本来就是关着的，你在任务管理器里的选择不动）。
 * --autostart 启动时你点的照做（不变量 8，v0.6）。返回 null 是不动。
 */
export function actionForSet(status: AutostartStatus, on: boolean): AutostartAction | null {
  if (!on) return status === "on" ? "disable" : null;
  switch (status) {
    case "off":
      return "enable";
    case "disabled_by_you":
      return "reenable";
    case "other_copy":
    case "moved":
      return "repoint";
    case "on":
    case "unsupported":
      return null;
  }
}

/**
 * 安装程序的勾选框（hello.firstRun {autostart}，第 6.4 节）。不走 6.5 的 moved 改指向（false 时的 moved 是 disable）。
 * - autostart: true：off → enable；other_copy、moved → repoint（E 块定的：6.4 原文"照 enable 写"，可 enable 会删掉 StartupApproved，
 *   等于替你把任务管理器里关掉的那一项打开；repoint 也让这一份登录时启动，但保留你在任务管理器里的开关）；
 *   disabled_by_you → 不动（6.2"你关掉的，程序自己永远不改回去"）；on、unsupported → 不动。
 * - autostart: false：moved → disable（多半是你删掉的压缩包版留下的坏值）；on → disable（E 块定的：Run 已经指向这一份、
 *   你在安装时没勾，就照你这次的选择关掉）；off、other_copy、disabled_by_you、unsupported → 不动。
 */
export function actionForFirstRun(status: AutostartStatus, autostart: boolean): AutostartAction | null {
  if (autostart) {
    switch (status) {
      case "off":
        return "enable";
      case "other_copy":
      case "moved":
        return "repoint";
      case "on":
      case "disabled_by_you":
      case "unsupported":
        return null;
    }
  }
  return status === "moved" || status === "on" ? "disable" : null;
}

/**
 * 启动时查一次（第 6.5 节，hello 不带 firstRun 时）：只有不是 --autostart 启动、状态是 moved 才 repoint；别的都不动。
 * --autostart 启动时程序不自动改 Run 键（第 6.1 节，不变量 8）。不知道怎么启动的（没收到托盘的 hello）也不动。
 */
export function actionForStartup(status: AutostartStatus, launchedBy: TrayLaunchedBy | null): AutostartAction | null {
  if (launchedBy === null || launchedBy === "autostart") return null;
  return status === "moved" ? "repoint" : null;
}

/** 网页的 POST /api/v1/autostart {action}：每种动作在哪些状态下能做（第 6.2、6.3 节；E 块定的表）。 */
export const WEB_ACTION_STATUSES: Readonly<Record<AutostartAction, readonly AutostartStatus[]>> = {
  enable: ["off"],
  disable: ["on", "moved"],
  reenable: ["disabled_by_you"],
  repoint: ["other_copy", "moved"],
};

/** 网页的动作和现在的状态对不上时的原因（回 409）。 */
export const WEB_REFUSAL_TEXT = {
  unsupported: "这种运行方式不支持在这里设置登录时启动",
  enableOn: "登录时启动已经开着了",
  enableDisabledByYou: '你在任务管理器里关掉了 OpenDots 的自启：要打开，请点"重新打开"',
  enableOtherCopy: (p: string) => `自启指向另一份 OpenDots（${p}）：要改成这一份，请点"改成这一份"`,
  enableMoved: (p: string) => `自启指向的 ${p} 已经不在了：要改成这一份，请点"改成这一份"`,
  disableOff: "登录时启动本来就是关着的",
  disableDisabledByYou: "你在任务管理器里关掉了它，登录时本来就不会启动；这里不改你在任务管理器里的选择",
  disableOtherCopy: (p: string) => `自启指向另一份 OpenDots（${p}），不是这一份设的，这里不删；要关掉它，在那一份里关，或者在任务管理器里关`,
  reenable: '只有你在任务管理器里关掉了 OpenDots 的自启时，才能"重新打开"',
  repointSelf: "自启已经指向这一份了",
  repointOff: '还没有设登录时启动，没有可以改的：要打开，请用"登录时启动"的开关',
} as const;

/**
 * 网页的动作现在能不能做：能做返回 null，不能做返回原因（回 409）。
 * - enable 只在 off 时：disabled_by_you 时不能用 enable（它会删掉 StartupApproved，等于替你把任务管理器里关掉的打开），
 *   要用 reenable（场景 167）；other_copy、moved 用 repoint（保留你在任务管理器里的开关）。
 * - disable 在 on、moved 时：moved 指向的 exe 已经不在，删掉这个坏值（和 6.4 的 false 一样）；别的那一份（other_copy）的值不删，
 *   disabled_by_you 的不动（和托盘菜单 6.3 的规则一样）。
 * - reenable 只在 disabled_by_you 时。repoint 在 other_copy、moved 时。
 * - 已经是想要的结果（开着时 enable、关着时 disable）也回 409：POST 只做真的改动，网页拿到原因以后重新读状态。
 * - 要写 Run 的（enable、repoint）命令超过 260 个字符：回 409 说明原因（托盘也会拒绝写）。
 */
export function webActionRefusal(action: AutostartAction, facts: AutostartFacts): string | null {
  const j = judgeAutostart(facts);
  const T = WEB_REFUSAL_TEXT;
  if (j.status === "unsupported") return j.note ?? T.unsupported;
  if (!WEB_ACTION_STATUSES[action].includes(j.status)) {
    const p = j.otherPath ?? "";
    switch (action) {
      case "enable":
        return j.status === "on" ? T.enableOn : j.status === "disabled_by_you" ? T.enableDisabledByYou : j.status === "moved" ? T.enableMoved(p) : T.enableOtherCopy(p);
      case "disable":
        return j.status === "off" ? T.disableOff : j.status === "disabled_by_you" ? T.disableDisabledByYou : T.disableOtherCopy(p);
      case "reenable":
        return T.reenable;
      case "repoint":
        return j.status === "off" ? T.repointOff : T.repointSelf;
    }
  }
  return runWriteBlocked(action, facts);
}
