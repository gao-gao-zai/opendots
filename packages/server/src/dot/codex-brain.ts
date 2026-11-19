// SPDX-License-Identifier: GPL-3.0-or-later
// Codex 当 Dot 的大脑（m5-spec 第 3 节）：app-server 的 Dot 驱动、buildDotThreadParams、dotToolCheck、自检。
// A 块的文件；app.ts 已经接好。
import type { ProcessManager } from "@opendots/contracts";
import type { BlockDeps } from "../wiring.ts";
import type { HookedDotBrainDriver } from "./brain-hooks.ts";

/** 测试用的替换（OpenDotsOptions.dotBrains.codex）：场景测试换成假的 app-server。 */
export interface CodexDotBrainOverrides {
  /** 包一层进程管理器：假 app-server 照样经真的进程管理器起一个子进程（登记、结束走真代码），标准输入输出接到进程内的假对象。 */
  processManager?: (real: ProcessManager) => ProcessManager;
}

export function createCodexDotBrain(_deps: BlockDeps, _overrides: CodexDotBrainOverrides = {}): HookedDotBrainDriver | null {
  // A 块实现。
  return null;
}
