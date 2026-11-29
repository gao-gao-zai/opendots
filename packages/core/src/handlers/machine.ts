// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 7（m7-spec 12.2）：机器的命令。先放占位，K3 块填 machine.*（登记、改、删、确认指纹和身份、连接、刷新），
// K4 块填 machine.link、machine.cleaned、machine.abandon_processes，L1 块填 project.clone。
// 占位一律拒绝：还没接上的远端功能绝不悄悄落到本机（m7-spec 12.4）。
import type { CommandType } from "@opendots/contracts";
import type { HandlerMap } from "../decide.ts";
import { reject } from "./helpers.ts";

/** 第 7 个里程碑新加的命令。 */
export const MACHINE_COMMANDS = [
  "machine.create",
  "machine.update",
  "machine.delete",
  "machine.confirm_host_key",
  "machine.confirm_identity",
  "machine.connect",
  "machine.disconnect",
  "machine.abandon_processes",
  "machine.install_claude_sdk",
  "machine.refresh",
  "project.clone",
  "machine.host_key_result",
  "machine.link",
  "machine.facts",
  "machine.cleaned",
] as const satisfies readonly CommandType[];

type MachineCommand = (typeof MACHINE_COMMANDS)[number];
type H = Pick<HandlerMap, MachineCommand>;

function notYet(): never {
  reject("invalid_state", "SSH 服务器的功能还没做好");
}

export const machineHandlers: H = Object.fromEntries(MACHINE_COMMANDS.map((t) => [t, notYet])) as unknown as H;
