// SPDX-License-Identifier: MIT
// 真 SDK 测试用的 SDK 入口：OPENDOTS_CLAUDE_SDK_DIR 可以是 npm --prefix 的目录、它的 node_modules，或者 SDK 包自己的目录。
import fs from "node:fs";
import path from "node:path";

export function findSdkEntry(dir: string): string | null {
  const candidates = [
    path.join(dir, "node_modules", "@anthropic-ai", "claude-agent-sdk", "sdk.mjs"),
    path.join(dir, "@anthropic-ai", "claude-agent-sdk", "sdk.mjs"),
    path.join(dir, "sdk.mjs"),
  ];
  return candidates.find((c) => fs.existsSync(c)) ?? null;
}

/** 环境变量指到的 SDK 入口；没设或找不到时为 null（测试跳过）。 */
export function realSdkEntry(): string | null {
  const dir = process.env.OPENDOTS_CLAUDE_SDK_DIR;
  return dir ? findSdkEntry(path.resolve(dir)) : null;
}
