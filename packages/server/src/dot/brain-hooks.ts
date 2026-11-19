// SPDX-License-Identifier: GPL-3.0-or-later
// 外部大脑驱动在服务端的可选生命周期（m5-spec 2.3、3.3）：不进契约（DotBrainDriver 只管会话），由 ExternalDots 按需调用。
// Codex 的驱动用它在条目探测后重跑 dotToolCheck；没有的驱动（Claude）什么都不实现。
import type { AgentRuntime, DotBrainDriver } from "@opendots/contracts";

export interface DotBrainHooks {
  /** ExternalDots.start() 时调一次（平台已解锁、MCP 服务已起来）。 */
  start?(): Promise<void>;
  /** 条目有变化（探测结果、启用、配置）：ExternalDots 订阅事件流后转给对应种类的驱动。启动时对现有条目也调一次。 */
  runtimeChanged?(rt: AgentRuntime): void;
  /** 平台关闭：停掉后台的核对进程。crash 为 true 时不提交任何东西。 */
  stop?(opts?: { crash?: boolean }): Promise<void>;
  /**
   * 大脑自己会带进 Dot 上下文、平台关不掉的用户级说明文件（m5-spec 2.16，D-314）：Codex 是 CODEX_HOME 里生效的
   * AGENTS.override.md 或 AGENTS.md。没有返回 null。只读文件，不改。
   */
  userInstructions?(): Promise<BrainUserInstructions | null>;
}

/** 生效的用户级说明文件（Codex 的先后顺序见 adapter-codex 的 user-instructions.ts）。 */
export interface BrainUserInstructions {
  path: string;
  file: string;
}

export type HookedDotBrainDriver = DotBrainDriver & DotBrainHooks;

/** 取驱动的可选生命周期；驱动没实现的方法就是 undefined。 */
export function brainHooks(driver: DotBrainDriver | null): DotBrainHooks {
  return (driver ?? {}) as DotBrainHooks;
}
