// SPDX-License-Identifier: GPL-3.0-or-later
// 登录时自启的判断（m6-spec 6.2～6.5，E 块）：状态表、StartupApproved 的认法、四张选动作的表（托盘菜单、安装时的选择、启动时、网页）。
import { AutostartAction, AutostartStatus, TrayLaunchedBy } from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import { unsupportedAutostart } from "../http/autostart.ts";
import {
  AUTOSTART_TEXT,
  RUN_COMMAND_MAX_CHARS,
  WEB_ACTION_STATUSES,
  WEB_REFUSAL_TEXT,
  actionForFirstRun,
  actionForSet,
  actionForStartup,
  approvedState,
  autostartInfo,
  autostartStatus,
  judgeAutostart,
  parseRunCommand,
  runWriteBlocked,
  sameExe,
  selfExe,
  webActionRefusal,
  type AutostartFacts,
} from "./autostart.ts";

const EXE = "C:\\Users\\张三\\AppData\\Local\\Programs\\OpenDots\\OpenDots.exe";
const SELF = `"${EXE}" --autostart`;
const OTHER = "D:\\portable\\OpenDots\\OpenDots.exe";
const ON12 = "020000000000000000000000";
const OFF12 = "030000000000000000000000";

function facts(o: Partial<AutostartFacts> = {}): AutostartFacts {
  return { runValue: null, approved: null, selfCommand: SELF, targetExists: true, ...o };
}

describe("parseRunCommand、sameExe（照托盘 ExtractExePath 的取法）", () => {
  it.each([
    ["带引号", SELF, { exe: EXE, args: "--autostart" }],
    ["带引号、前面有空白、参数之间多个空白", `  "${EXE}"   --autostart  `, { exe: EXE, args: "--autostart" }],
    ["不带引号、路径里有空格：取到 .exe", "C:\\Program Files\\OpenDots\\OpenDots.exe --autostart", { exe: "C:\\Program Files\\OpenDots\\OpenDots.exe", args: "--autostart" }],
    ["不带引号、没有参数", "C:\\OpenDots\\OpenDots.EXE", { exe: "C:\\OpenDots\\OpenDots.EXE", args: "" }],
    ["不带引号、不是 .exe：取到第一个空白", "C:\\tools\\run.cmd --x", { exe: "C:\\tools\\run.cmd", args: "--x" }],
    ["引号里没有参数", `"${EXE}"`, { exe: EXE, args: "" }],
    ["引号不配对：看不懂", `"${EXE} --autostart`, null],
    ["空的引号：看不懂", '"" --autostart', null],
    ["空的", "", null],
    ["只有空白", "  \t ", null],
  ])("%s", (_name, value, out) => {
    expect(parseRunCommand(value)).toEqual(out);
  });

  it.each([
    ["大小写不同", EXE, EXE.toUpperCase(), true],
    ["/ 和 \\ 算一样", EXE, EXE.replace(/\\/g, "/"), true],
    ["\\\\?\\ 前缀去掉", EXE, `\\\\?\\${EXE}`, true],
    ["\\\\?\\UNC\\ 不去（是网络路径）", "\\\\?\\UNC\\server\\share\\OpenDots.exe", "UNC\\server\\share\\OpenDots.exe", false],
    ["不同的目录", EXE, OTHER, false],
  ])("sameExe：%s", (_name, a, b, same) => {
    expect(sameExe(a, b)).toBe(same);
  });
});

describe("approvedState：StartupApproved\\Run 的值（第 6.2 节）", () => {
  it.each([
    ["没有这个值：启用", null, "enabled"],
    ["02 加 11 个 0：启用", ON12, "enabled"],
    ["06 加 11 个 0：启用", "060000000000000000000000", "enabled"],
    ["03 加后 8 个字节的时间：你关了", "0300000052a1b3c4d5e6f701", "disabled"],
    ["03，大写的十六进制、带空白也认", "03 00 00 00 AA BB CC DD EE FF 00 11", "disabled"],
    ["全 0：启用（Electron 的认法）", "000000000000000000000000", "enabled"],
    ["空的（0 个字节）：算全 0，启用", "", "enabled"],
    ["只有 4 个字节的 02：启用（只看第一个 DWORD）", "02000000", "enabled"],
    ["13 个字节的 03：你关了（长度不是 12 也只看第一个 DWORD）", "03000000000000000000000000", "disabled"],
    ["第一个 DWORD 是 0x0102（不是 2）：认不出", "020100000000000000000000", "unrecognized"],
    ["第一个 DWORD 是 7：认不出", "070000000000000000000000", "unrecognized"],
    ["第一个 DWORD 是 1：认不出", "010000000000000000000000", "unrecognized"],
    ["不到 4 个字节、又不是全 0：认不出", "0300", "unrecognized"],
    ["奇数个十六进制位：认不出", "03000", "unrecognized"],
    ["不是十六进制：认不出", "zz000000", "unrecognized"],
  ])("%s", (_name, hex, state) => {
    expect(approvedState(hex)).toBe(state);
  });
});

describe("autostartStatus：第 6.2 节的表", () => {
  it.each<[string, Partial<AutostartFacts>, AutostartStatus, string | null]>([
    ["Run 里没有：off", { runValue: null }, "off", null],
    ["Run 的值是空的：off", { runValue: "" }, "off", null],
    ["Run 的值只有空白：off", { runValue: "   " }, "off", null],
    ["等于 selfCommand、StartupApproved 没有：on", { runValue: SELF }, "on", null],
    ["路径大小写不同：on", { runValue: `"${EXE.toUpperCase()}" --autostart` }, "on", null],
    ["路径没加引号：on", { runValue: `${EXE} --autostart` }, "on", null],
    ["路径用 /：on", { runValue: `"${EXE.replace(/\\/g, "/")}" --autostart` }, "on", null],
    ["参数前后多了空白：on", { runValue: `"${EXE}"    --autostart ` }, "on", null],
    ["StartupApproved 02：on", { runValue: SELF, approved: ON12 }, "on", null],
    ["StartupApproved 06：on", { runValue: SELF, approved: "060000000000000000000000" }, "on", null],
    ["StartupApproved 全 0：on", { runValue: SELF, approved: "000000000000000000000000" }, "on", null],
    ["StartupApproved 03：disabled_by_you", { runValue: SELF, approved: OFF12 }, "disabled_by_you", null],
    ["StartupApproved 认不出：按 disabled_by_you 算", { runValue: SELF, approved: "070000000000000000000000" }, "disabled_by_you", null],
    ["同一个 exe、参数大小写不同（托盘认参数分大小写）：other_copy", { runValue: `"${EXE}" --AUTOSTART` }, "other_copy", EXE],
    ["同一个 exe、没有 --autostart：other_copy", { runValue: `"${EXE}"` }, "other_copy", EXE],
    ["同一个 exe、多了参数：other_copy", { runValue: `"${EXE}" --autostart --x` }, "other_copy", EXE],
    ["别的 exe、还在：other_copy", { runValue: `"${OTHER}" --autostart`, targetExists: true }, "other_copy", OTHER],
    ["别的 exe、已经不在：moved", { runValue: `"${OTHER}" --autostart`, targetExists: false }, "moved", OTHER],
    ["别的 exe、不在，StartupApproved 是 03 也是 moved（只看自己的才看它）", { runValue: `"${OTHER}" --autostart`, targetExists: false, approved: OFF12 }, "moved", OTHER],
    ["网络路径（托盘查不了报在）：other_copy", { runValue: '"\\\\server\\share\\OpenDots.exe" --autostart', targetExists: true }, "other_copy", "\\\\server\\share\\OpenDots.exe"],
    ["Run 的值看不懂（引号不配对）、不在：moved，otherPath 是原文", { runValue: `"${OTHER} --autostart`, targetExists: false }, "moved", `"${OTHER} --autostart`],
    ["selfCommand 看不懂：unsupported", { runValue: SELF, selfCommand: '"C:\\broken' }, "unsupported", null],
  ])("%s", (_name, f, status, otherPath) => {
    expect(autostartStatus(facts(f))).toBe(status);
    expect(judgeAutostart(facts(f)).otherPath).toBe(otherPath);
  });

  it("说明：认不出的启用标记、同一个 exe 参数不一样、selfCommand 看不懂都写进 limitNote；别的为 null", () => {
    expect(autostartInfo(facts({ runValue: SELF, approved: "070000000000000000000000" })).limitNote).toBe(AUTOSTART_TEXT.approvedUnknown("070000000000000000000000"));
    expect(autostartInfo(facts({ runValue: `"${EXE}"` })).limitNote).toBe(AUTOSTART_TEXT.sameExeOtherArgs(`"${EXE}"`));
    expect(autostartInfo(facts({ selfCommand: '"C:\\broken' })).limitNote).toBe(AUTOSTART_TEXT.selfUnknown);
    expect(autostartInfo(facts({ runValue: SELF, approved: OFF12 }))).toEqual({ status: "disabled_by_you", command: SELF, otherPath: null, limitNote: null });
    expect(autostartInfo(facts({ runValue: `"${OTHER}" --autostart`, targetExists: false }))).toEqual({ status: "moved", command: SELF, otherPath: OTHER, limitNote: null });
  });

  it("没有托盘连着（开发版、Linux、终端里跑）、托盘 2 秒没回：unsupported（C3 的话）", () => {
    expect(unsupportedAutostart("no_tray")).toEqual({
      status: "unsupported",
      command: null,
      otherPath: null,
      limitNote: "这种运行方式不支持在这里设置：没有托盘连着（在终端里运行时，托盘和自启不可用）",
    });
    expect(unsupportedAutostart("timeout").limitNote).toBe("托盘 2 秒内没有回答，过一会儿再试");
  });

  it("selfExe：这一份的 exe", () => {
    expect(selfExe(facts())).toBe(EXE);
    expect(selfExe(facts({ selfCommand: '"C:\\broken' }))).toBeNull();
  });
});

describe("命令行不超过 260 个字符（第 6.1 节）", () => {
  const longExe = `C:\\${"很长的文件夹名".repeat(40)}\\OpenDots.exe`;
  const long = `"${longExe}" --autostart`;
  const at = `"C:\\${"a".repeat(RUN_COMMAND_MAX_CHARS - 2 - 3 - 12 - 12)}OpenDots.exe" --autostart`;

  it("超了：要写 Run 的 enable、repoint 挡下（说明原因），disable、reenable 照做；260 个整正好能写", () => {
    expect(long.length).toBeGreaterThan(RUN_COMMAND_MAX_CHARS);
    expect(at.length).toBe(RUN_COMMAND_MAX_CHARS);
    expect(runWriteBlocked("enable", facts({ selfCommand: long }))).toBe(AUTOSTART_TEXT.tooLong(long.length));
    expect(runWriteBlocked("repoint", facts({ selfCommand: long }))).toBe(AUTOSTART_TEXT.tooLong(long.length));
    expect(runWriteBlocked("disable", facts({ selfCommand: long }))).toBeNull();
    expect(runWriteBlocked("reenable", facts({ selfCommand: long }))).toBeNull();
    expect(runWriteBlocked("enable", facts({ selfCommand: at }))).toBeNull();
    expect(AUTOSTART_TEXT.tooLong(300)).toBe("自启的命令行有 300 个字符，超过了 Windows 的上限 260 个，没法写进去。把 OpenDots 放到路径短一点的文件夹里再试。");
  });

  it("GET 的 limitNote 写明；网页的 enable 回 409 说原因", () => {
    expect(autostartInfo(facts({ selfCommand: long }))).toEqual({ status: "off", command: long, otherPath: null, limitNote: AUTOSTART_TEXT.tooLong(long.length) });
    expect(webActionRefusal("enable", facts({ selfCommand: long }))).toBe(AUTOSTART_TEXT.tooLong(long.length));
    // 两条说明都有的：换行连起来
    expect(autostartInfo(facts({ selfCommand: long, runValue: `"${longExe}"` })).limitNote).toBe(`${AUTOSTART_TEXT.sameExeOtherArgs(`"${longExe}"`)}\n${AUTOSTART_TEXT.tooLong(long.length)}`);
  });
});

const STATUSES = AutostartStatus.options;

describe("托盘菜单的'登录时启动'（autostart.set {on}，第 6.3 节）", () => {
  const TABLE: Record<AutostartStatus, { on: AutostartAction | null; off: AutostartAction | null }> = {
    on: { on: null, off: "disable" },
    off: { on: "enable", off: null },
    disabled_by_you: { on: "reenable", off: null },
    other_copy: { on: "repoint", off: null },
    moved: { on: "repoint", off: null },
    unsupported: { on: null, off: null },
  };
  it.each(STATUSES)("%s", (status) => {
    expect(actionForSet(status, true)).toBe(TABLE[status].on);
    expect(actionForSet(status, false)).toBe(TABLE[status].off);
  });
});

describe("安装时的选择（hello.firstRun，第 6.4 节）", () => {
  const TABLE: Record<AutostartStatus, { yes: AutostartAction | null; no: AutostartAction | null }> = {
    off: { yes: "enable", no: null },
    on: { yes: null, no: "disable" },
    // 你关掉的，程序自己永远不改回去
    disabled_by_you: { yes: null, no: null },
    other_copy: { yes: "repoint", no: null },
    // false 时删掉坏值，不按 6.5 改指向这一份
    moved: { yes: "repoint", no: "disable" },
    unsupported: { yes: null, no: null },
  };
  it.each(STATUSES)("%s", (status) => {
    expect(actionForFirstRun(status, true)).toBe(TABLE[status].yes);
    expect(actionForFirstRun(status, false)).toBe(TABLE[status].no);
  });
});

describe("启动时查一次（第 6.5 节）", () => {
  it.each(STATUSES)("%s", (status) => {
    for (const by of TrayLaunchedBy.options) {
      // 只有不是 --autostart 启动、moved 才 repoint
      expect(actionForStartup(status, by), by).toBe(by !== "autostart" && status === "moved" ? "repoint" : null);
    }
    expect(actionForStartup(status, null)).toBeNull();
  });
});

describe("网页的 POST {action}（第 6.2、6.3 节）：动作对不上状态回 409", () => {
  const FACTS_OF: Record<AutostartStatus, AutostartFacts> = {
    on: facts({ runValue: SELF }),
    off: facts(),
    disabled_by_you: facts({ runValue: SELF, approved: OFF12 }),
    other_copy: facts({ runValue: `"${OTHER}" --autostart`, targetExists: true }),
    moved: facts({ runValue: `"${OTHER}" --autostart`, targetExists: false }),
    unsupported: facts({ selfCommand: '"C:\\broken' }),
  };
  const ALLOWED: Record<AutostartAction, AutostartStatus[]> = {
    enable: ["off"],
    disable: ["on", "moved"],
    reenable: ["disabled_by_you"],
    repoint: ["other_copy", "moved"],
  };
  const REFUSAL: Record<AutostartAction, Partial<Record<AutostartStatus, string>>> = {
    enable: {
      on: WEB_REFUSAL_TEXT.enableOn,
      disabled_by_you: WEB_REFUSAL_TEXT.enableDisabledByYou,
      other_copy: WEB_REFUSAL_TEXT.enableOtherCopy(OTHER),
      moved: WEB_REFUSAL_TEXT.enableMoved(OTHER),
      unsupported: AUTOSTART_TEXT.selfUnknown,
    },
    disable: {
      off: WEB_REFUSAL_TEXT.disableOff,
      disabled_by_you: WEB_REFUSAL_TEXT.disableDisabledByYou,
      other_copy: WEB_REFUSAL_TEXT.disableOtherCopy(OTHER),
      unsupported: AUTOSTART_TEXT.selfUnknown,
    },
    reenable: {
      on: WEB_REFUSAL_TEXT.reenable,
      off: WEB_REFUSAL_TEXT.reenable,
      other_copy: WEB_REFUSAL_TEXT.reenable,
      moved: WEB_REFUSAL_TEXT.reenable,
      unsupported: AUTOSTART_TEXT.selfUnknown,
    },
    repoint: {
      on: WEB_REFUSAL_TEXT.repointSelf,
      off: WEB_REFUSAL_TEXT.repointOff,
      disabled_by_you: WEB_REFUSAL_TEXT.repointSelf,
      unsupported: AUTOSTART_TEXT.selfUnknown,
    },
  };

  it("事实和状态对得上", () => {
    for (const s of STATUSES) expect(autostartStatus(FACTS_OF[s]), s).toBe(s);
  });

  it.each(AutostartAction.options)("%s", (action) => {
    expect([...WEB_ACTION_STATUSES[action]]).toEqual(ALLOWED[action]);
    for (const s of STATUSES) {
      const allowed = ALLOWED[action].includes(s);
      expect(webActionRefusal(action, FACTS_OF[s]), `${action} @ ${s}`).toBe(allowed ? null : REFUSAL[action][s]);
    }
  });

  it("场景 167：disabled_by_you 时只有 reenable 能做（enable 会删掉 StartupApproved，替你把任务管理器里关掉的打开）", () => {
    const f = FACTS_OF.disabled_by_you;
    expect(AutostartAction.options.filter((a) => webActionRefusal(a, f) === null)).toEqual(["reenable"]);
  });

  it("要写 Run 的动作在命令太长时也回 409（状态对得上也一样）", () => {
    const long = `"C:\\${"x".repeat(300)}\\OpenDots.exe" --autostart`;
    expect(webActionRefusal("repoint", facts({ selfCommand: long, runValue: `"${OTHER}"`, targetExists: false }))).toBe(AUTOSTART_TEXT.tooLong(long.length));
    expect(webActionRefusal("disable", facts({ selfCommand: long, runValue: `"${OTHER}"`, targetExists: false }))).toBeNull();
  });
});
