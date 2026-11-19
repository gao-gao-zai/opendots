// SPDX-License-Identifier: GPL-3.0-or-later
// main.ts 启动时定数据目录（m5-spec 10.1）：第 0 步没做完的搬家 → 环境变量 → 指针 → 默认；再确认这个目录能在上面启动（10.6）。
import { assertStartable, resolveDataDir, type ResolvedDataDir } from "./location.ts";
import { recoverUnfinishedMoves, type RecoveryOutcome } from "./switch.ts";

export interface StartupInput {
  env: Readonly<Record<string, string | undefined>>;
  home: string;
  configDir: string;
  platform?: NodeJS.Platform;
  now?: () => string;
  log?: (msg: string, extra?: unknown) => void;
}

export function resolveStartupDataDir(input: StartupInput): ResolvedDataDir & { recovery: RecoveryOutcome } {
  const platform = input.platform ?? process.platform;
  const now = input.now ?? (() => new Date().toISOString());
  const recovery = recoverUnfinishedMoves({ configDir: input.configDir, now, platform, ...(input.log ? { log: input.log } : {}) });
  const r = resolveDataDir({ env: input.env, home: input.home, configDir: input.configDir, platform });
  assertStartable(r.dataDir, r.source, platform);
  return { ...r, recovery };
}
