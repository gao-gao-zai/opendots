// SPDX-License-Identifier: GPL-3.0-or-later
// Codex 当 Dot 的大脑（m5-spec 第 3 节）：app-server 的 Dot 驱动、buildDotThreadParams、dotToolCheck、自检。
// A 块的文件；骨架返回 null（还没有 Codex 的 Dot 驱动），app.ts 已经接好。
import type { DotBrainDriver } from "@opendots/contracts";
import type { BlockDeps } from "../wiring.ts";

export function createCodexDotBrain(_deps: BlockDeps): DotBrainDriver | null {
  // A 块实现。
  return null;
}
