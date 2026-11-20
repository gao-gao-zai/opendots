// SPDX-License-Identifier: GPL-3.0-or-later
// 设置 → 常规的"启动和托盘"一节和系统信息里的安装方式（m6-spec 6.2、6.3、6.5、6.6、10.2）的纯逻辑和文字。
// StartupSettings.tsx、SystemInfoSection.tsx 用它们，测试直接调。
// 自启的状态是服务按托盘报的注册表事实判断的（server 的 runtime/autostart.ts），网页只照状态显示，不自己猜。
import type { AutostartAction, AutostartInfo, InstallChannel, InstallInfo } from "@opendots/contracts";

export const startupText = {
  section: "启动和托盘",
  autostart: "登录时启动",
  /** 第 6.6 节，照原话写。 */
  passphraseNote: "口令模式下，开机后不解锁，Dot、Agent 和定时任务都不会跑。",
  /** 第 10.2 节，照原话写（没有托盘连着时）。 */
  noTray: "在终端里运行时，托盘和自启不可用。",
  /** 第 10.2 节（6.5），照原话写：压缩包版没有卸载程序，删了文件夹 Run 里还留着一条坏掉的。 */
  zipDelete: "删掉这个文件夹之前，先关掉“登录时启动”。",
  /** 第 6.5 节"挪走以后的第一次登录不会自启，没法补救，网页上写明"。 */
  zipMove: "挪了这个文件夹的话，挪完以后的第一次登录不会自动启动；手动启动一次以后，自启会改成指向新的位置。",
  // 第 6.2 节的表
  unsupported: "这种运行方式不支持在这里设置",
  disabledByYou: "你在任务管理器里关掉了",
  reenable: "重新打开",
  otherCopy: (path: string | null) => (path ? `自启指向另一份 OpenDots：${path}` : "自启指向另一份 OpenDots"),
  repoint: "改成这一份",
  /** moved 一般由托盘自动改写（6.5），网页看到时照实写、也给"改成这一份"。 */
  moved: (path: string | null) => (path ? `自启指向的那一份 OpenDots 已经不在了：${path}` : "自启指向的那一份 OpenDots 已经不在了"),
  checking: "正在问托盘……",
  applying: "正在改……",
} as const;

/** "登录时启动"那一行右边放什么。 */
export type AutostartControl =
  /** 开关：on 是开着（6.2 表里 on、off 两行）。 */
  | { kind: "switch"; on: boolean }
  /** 一句说明加一个按钮（disabled_by_you、other_copy、moved）。 */
  | { kind: "action"; note: string; label: string; action: AutostartAction }
  /** 不支持：只有一句说明。 */
  | { kind: "unsupported"; note: string };

export interface AutostartView {
  control: AutostartControl;
  /** 服务给的说明（limitNote：不支持的原因、命令超过 260 个字符写不进去等）；和上面重复的不再写。 */
  limitNote: string | null;
}

/**
 * 照第 6.2 节的表：on、off 给开关；disabled_by_you 给"重新打开"（reenable）；other_copy、moved 给"改成这一份"（repoint）；
 * unsupported 写"这种运行方式不支持在这里设置"。trayConnected 是 GET /system 的 tray.connected：没有托盘连着时
 * 这一节另写"在终端里运行时，托盘和自启不可用"，服务给的"没有托盘连着"那条原因就不再重复。
 */
export function autostartView(info: AutostartInfo, trayConnected: boolean): AutostartView {
  const limitNote = info.status === "unsupported" && !trayConnected ? null : info.limitNote;
  switch (info.status) {
    case "on":
      return { control: { kind: "switch", on: true }, limitNote };
    case "off":
      return { control: { kind: "switch", on: false }, limitNote };
    case "disabled_by_you":
      return { control: { kind: "action", note: startupText.disabledByYou, label: startupText.reenable, action: "reenable" }, limitNote };
    case "other_copy":
      return { control: { kind: "action", note: startupText.otherCopy(info.otherPath), label: startupText.repoint, action: "repoint" }, limitNote };
    case "moved":
      return { control: { kind: "action", note: startupText.moved(info.otherPath), label: startupText.repoint, action: "repoint" }, limitNote };
    case "unsupported":
      return { control: { kind: "unsupported", note: startupText.unsupported }, limitNote };
  }
}

/** 开关拨到 next：开 → enable，关 → disable（只在 on、off 两种状态下有开关）。 */
export function switchAction(next: boolean): AutostartAction {
  return next ? "enable" : "disable";
}

/** 有没有托盘连着（老的后台没有 tray 这一项，当作没有）。 */
export function trayConnected(system: { tray?: { connected: boolean } | undefined } | undefined): boolean {
  return system?.tray?.connected === true;
}

/** 压缩包版（Windows，有托盘和自启）才写删文件夹、挪文件夹的两句（6.5）；Linux 的压缩包没有托盘和自启。 */
export function zipNotes(install: Pick<InstallInfo, "channel"> | undefined): string[] {
  return install?.channel === "zip" ? [startupText.zipDelete, startupText.zipMove] : [];
}

// ---------- 系统信息里的安装方式（10.2） ----------

export const installText = {
  channel: {
    installer: "安装版",
    zip: "压缩包版（Windows）",
    tar: "压缩包版（Linux）",
    dev: "开发版（直接跑源码）",
  } satisfies Record<InstallChannel, string>,
  /** 开发版的安装位置、commit 是 null：照实写没有。 */
  devNone: "没有（开发版直接跑源码）",
  /** 不是开发版却没有（不该出现）：照实写不知道。 */
  unknown: "不知道",
  builtAt: (time: string) => `构建于 ${time}`,
} as const;

/** 安装方式的文字；认不出的（以后的新渠道）原样写。 */
export function channelText(channel: string): string {
  return (installText.channel as Record<string, string>)[channel] ?? channel;
}

/** 可能为 null 的一项：开发版写"没有（开发版直接跑源码）"，别的写"不知道"。 */
export function orNone(value: string | null, channel: string): string {
  if (value) return value;
  return channel === "dev" ? installText.devNone : installText.unknown;
}
