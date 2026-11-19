// SPDX-License-Identifier: GPL-3.0-or-later
// Claude 当 Dot 的大脑（m5-spec 第 4 节）：runner 协议 v2 的 Dot 模式、钩子、contextUsage、oneshot.run。
// B 块的文件；骨架返回 null（还没有 Claude 的 Dot 驱动），app.ts 已经接好。代理令牌按 owner 发（proxy/tokens.ts 的 ProxyOwner）。
import type { DotBrainDriver } from "@opendots/contracts";
import type { BlockDeps } from "../wiring.ts";

export function createClaudeDotBrain(_deps: BlockDeps): DotBrainDriver | null {
  // B 块实现。
  return null;
}
