// SPDX-License-Identifier: GPL-3.0-or-later
// 通用 ACP 适配器（m4-spec 第 4 节）：按条目的启动命令起智能体进程，用 ACP（@agentclientprotocol/sdk，Apache-2.0）说话。
// 里程碑 4 骨架：先只确认 SDK 装得上、类型查得过，驱动由 B 块写。
import * as acp from "@agentclientprotocol/sdk";
import type { RuntimeKind } from "@opendots/contracts";

export const ACP_DRIVER_KIND: RuntimeKind = "acp";

/** SDK 说的 ACP 协议版本（initialize 时和智能体协商）。 */
export const ACP_PROTOCOL_VERSION: number = acp.PROTOCOL_VERSION;

/** 测过的 SDK 版本（package.json 里锁定）。 */
export const ACP_SDK_VERSION = "2.7.0";
