// SPDX-License-Identifier: GPL-3.0-or-later
import type { Agent } from "@opendots/contracts";

const LABELS: Record<string, string> = {
  preparing: "正在准备工作目录", ready: "工作目录就绪", cleaning: "正在清理工作文件", cleaned: "工作文件已清理", missing: "工作目录丢失",
  invalid: "工作目录校验失败",
};

export function hostEnvironmentLabel(state: string): string {
  return LABELS[state] ?? state;
}

/** 服务端仍会核对整棵进程树；页面只在明确停止或未加载的空闲会话提供清理入口。 */
export function canCleanHostEnvironment(a: Agent): boolean {
  return a.executionKind === "host" && !a.sessionLoaded && ["idle", "completed", "interrupted", "stopped", "failed", "archived"].includes(a.status)
    && !!a.hostEnvironment && ["ready", "missing"].includes(a.hostEnvironment.state);
}

export function canReopenHostEnvironment(a: Agent): boolean {
  return a.executionKind === "host" && !a.sessionLoaded && ["idle", "completed", "interrupted", "stopped", "failed", "archived"].includes(a.status)
    && !!a.hostEnvironment && ["cleaned", "missing"].includes(a.hostEnvironment.state);
}
