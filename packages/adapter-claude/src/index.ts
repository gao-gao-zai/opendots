// SPDX-License-Identifier: GPL-3.0-or-later
// Claude 适配器（m4-spec 5.1）：跑在核心进程里，起 claude-runner、说 runner 的协议（claude-runner/src/protocol.ts，MIT），
// 用 zod 校验 runner 发来的每条消息。里程碑 4 骨架：先只有测过的版本，驱动由 C 块写。
import type { RuntimeKind } from "@opendots/contracts";
import { RUNNER_PROTOCOL_VERSION } from "@opendots/claude-runner/protocol";

export const CLAUDE_DRIVER_KIND: RuntimeKind = "claude";

/** 和 runner 说的协议版本（m4-spec 5.10：不一致时条目标为不可用）。 */
export const CLAUDE_RUNNER_PROTOCOL_VERSION = RUNNER_PROTOCOL_VERSION;

/** 测过的版本（m4-spec 5.10）。 */
export const CLAUDE_TESTED_SDK_VERSION = "0.3.326";
export const CLAUDE_TESTED_CLI_VERSION = "2.1.326";
/** `mcpServersDelivery: "initialize"` 要这个版本（m4-spec 5.10）。 */
export const CLAUDE_MIN_CLI_VERSION = "2.1.261";
