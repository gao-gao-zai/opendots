// SPDX-License-Identifier: GPL-3.0-or-later
// 换了安装位置（m6-spec 4.9 第 2 点）：你加进 Claude、Codex 的 opendots-mcp 命令写死了 Node 和小程序的路径
// （cli/shim-location.ts、mcp-shim.ts 的 nextStepCommands）。从开发版换到安装版、从压缩包换到安装版，这两个路径就变了，
// 旧命令跑不起来。服务在 <配置目录>/install.json 记上次的 nodeExe 和 mcpShim；这次不一样、而且有生效的外部程序令牌时，
// 提交 install.moved，收件箱发一条通知（core 的 handlers/install.ts，链到令牌页）。
//
// - 没有 install.json（或者读不出来）、也没有生效的令牌：只记下，不提醒（全新安装第一次启动）。
// - 没有 install.json、但已经有生效的令牌（比如里程碑 5 时领的，那时还不记 install.json）：位置不明，提醒一次（审查 R1）。
// - 位置没变：什么都不做。Windows 上路径不分大小写。
// - 变了、没有生效的令牌（没有领取过、都吊销或过期了）：不提醒，记下新位置（以后新领的令牌打印的就是新命令）。
// - 变了、有生效的令牌：提醒一次。
// 要提醒的都是先提醒、成功了再记下新位置；提醒失败就不记，下次启动再提醒。记下以后同一个位置不再提醒。
// 命令编号按上次的记录（含它的 recordedAt）和这次的位置拼：没来得及记 install.json 就崩溃的，下次启动再提交是同一个编号，
// 命令回执去重只算一次；A→B→A→B 第二次 A→B 时上次的记录是另一次记下的，编号不一样，照常提醒（审查 R2）。
// install.json 只是这台机器上的事实，不进事件库；内容只有路径，没有密钥。
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { posix, win32 } from "node:path";
import type { InstallLocation } from "@opendots/contracts";
import { installMovedText } from "@opendots/core";
import { writeFileAtomic } from "./data-dir/location.ts";

export const INSTALL_RECORD_FILE = "install.json";

/**
 * 你终端里那条 opendots-mcp 命令用到的两个路径（contracts 的 InstallLocation，install.moved 的载荷也用它）：
 * nodeExe 是跑服务的 Node（layout 的 nodeExe，就是 process.execPath）；mcpShim 是小程序（layout 的 mcpShim，解析过链接的真实路径），找不到为 null。
 */
export type { InstallLocation };

export interface InstallRecord extends InstallLocation {
  version: 1;
  recordedAt: string;
}

/** 收件箱通知的文字（m6-spec 4.9 第 2 点原话）在 core 的 handlers/install.ts，这里转出去给测试核对。 */
export { INSTALL_MOVED_TEXT, INSTALL_MOVED_TITLE, INSTALL_UNKNOWN_TEXT, INSTALL_UNKNOWN_TITLE } from "@opendots/core";

/** 没有上次的记录时，命令编号里代替 recordedAt 的固定标记。 */
const NO_RECORD = "no-record";

export interface InstallMovedNotice {
  /**
   * 按上次的记录（含 recordedAt，没有记录时是固定标记）和这次的位置拼：提交了、没来得及记 install.json 就崩溃的，
   * 下次启动再提交是同一个编号，只算一次；同样的两个位置来回换，每一次的上次记录不同，编号也不同。
   */
  commandId: string;
  /** 收件箱里的标题、正文（和 core 处理 install.moved 时写的一样，记日志用）。 */
  title: string;
  body: string;
  /** 上次的位置；null 是位置不明（没有 install.json，但已经有生效的令牌）。 */
  previous: InstallLocation | null;
  current: InstallLocation;
}

export type InstallCheckOutcome = "first" | "same" | "moved_without_tokens" | "notified" | "unknown_notified" | "notify_failed";

export interface InstallCheckInput {
  configDir: string;
  current: InstallLocation;
  platform?: NodeJS.Platform;
  now: string;
  /** 有没有生效的外部程序令牌（领取过、没吊销、没过期）。 */
  hasActiveTokens: () => boolean;
  /** 发收件箱通知（app.ts 默认提交 install.moved，commandId 用 n.commandId）。抛错算没发成：不记新位置，下次启动再发。 */
  notify: (n: InstallMovedNotice) => Promise<void>;
  logger?: { info(msg: string, meta?: Record<string, unknown>): void; warn(msg: string, meta?: Record<string, unknown>): void };
}

function pathFor(platform: NodeJS.Platform): typeof posix {
  return platform === "win32" ? win32 : posix;
}

export function installRecordFile(configDir: string, platform: NodeJS.Platform = process.platform): string {
  return pathFor(platform).join(configDir, INSTALL_RECORD_FILE);
}

/** 读 install.json；没有、读不出来、内容不对都当没有（只是丢一次提醒，不挡启动）。 */
export function readInstallRecord(configDir: string, platform: NodeJS.Platform = process.platform): InstallRecord | null {
  let v: unknown;
  try {
    v = JSON.parse(readFileSync(installRecordFile(configDir, platform), "utf8"));
  } catch {
    return null;
  }
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  if (typeof o.nodeExe !== "string" || !(o.mcpShim === null || typeof o.mcpShim === "string")) return null;
  return { version: 1, nodeExe: o.nodeExe, mcpShim: o.mcpShim, recordedAt: typeof o.recordedAt === "string" ? o.recordedAt : "" };
}

export function writeInstallRecord(configDir: string, loc: InstallLocation, now: string, platform: NodeJS.Platform = process.platform): void {
  const rec: InstallRecord = { version: 1, nodeExe: loc.nodeExe, mcpShim: loc.mcpShim, recordedAt: now };
  writeFileAtomic(installRecordFile(configDir, platform), `${JSON.stringify(rec, null, 2)}\n`, { platform });
}

function samePath(a: string | null, b: string | null, platform: NodeJS.Platform): boolean {
  if (a === null || b === null) return a === b;
  const p = pathFor(platform);
  const na = p.normalize(a);
  const nb = p.normalize(b);
  return platform === "win32" ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

/** 两个位置一样（Windows 上不分大小写）。 */
export function sameInstallLocation(a: InstallLocation, b: InstallLocation, platform: NodeJS.Platform = process.platform): boolean {
  return samePath(a.nodeExe, b.nodeExe, platform) && samePath(a.mcpShim, b.mcpShim, platform);
}

export function installMovedNotice(prev: InstallRecord | null, current: InstallLocation): InstallMovedNotice {
  const key = createHash("sha256")
    .update(JSON.stringify([prev ? prev.recordedAt : NO_RECORD, prev?.nodeExe ?? null, prev?.mcpShim ?? null, current.nodeExe, current.mcpShim]))
    .digest("hex")
    .slice(0, 16);
  const previous: InstallLocation | null = prev ? { nodeExe: prev.nodeExe, mcpShim: prev.mcpShim } : null;
  return { commandId: `cmd:install-moved:${key}`, ...installMovedText(previous, current), previous, current };
}

/** 启动时核对一次（app.ts 的第 6 步里调）。不抛错：读写 install.json、发通知出的错都只记日志。 */
export async function checkInstallLocation(input: InstallCheckInput): Promise<InstallCheckOutcome> {
  const platform = input.platform ?? process.platform;
  const write = (): boolean => {
    try {
      writeInstallRecord(input.configDir, input.current, input.now, platform);
      return true;
    } catch (e) {
      input.logger?.warn("记不下安装位置（install.json）", { error: e instanceof Error ? e.message : String(e) });
      return false;
    }
  };
  const prev = readInstallRecord(input.configDir, platform);
  if (prev && sameInstallLocation(prev, input.current, platform)) return "same";
  const previous: InstallLocation | null = prev ? { nodeExe: prev.nodeExe, mcpShim: prev.mcpShim } : null;
  if (!input.hasActiveTokens()) {
    if (prev) input.logger?.info("安装位置变了，没有生效的外部程序令牌，不提醒", { previous, current: input.current });
    write();
    return prev ? "moved_without_tokens" : "first";
  }
  // 有生效的令牌：位置变了，或者没有上次的记录（位置不明）。先提醒，成功了再记。
  try {
    await input.notify(installMovedNotice(prev, input.current));
  } catch (e) {
    input.logger?.warn("安装位置变了（或者不知道上次的位置），提醒没发出去，下次启动再发", {
      previous,
      current: input.current,
      error: e instanceof Error ? e.message : String(e),
    });
    return "notify_failed";
  }
  input.logger?.info(prev ? "安装位置变了，已提醒重新复制 opendots-mcp 的命令" : "没有上次的安装位置记录、有生效的令牌，已提醒核对 opendots-mcp 的命令", {
    previous,
    current: input.current,
  });
  write();
  return prev ? "notified" : "unknown_notified";
}
