// SPDX-License-Identifier: GPL-3.0-or-later
// main.ts 启动时定数据目录（m5-spec 10.1）：第 0 步没做完的搬家 → 环境变量 → 指针 → 默认；再确认这个目录能在上面启动（10.6）。
import { assertStartable, DATA_DIR_ENV, resolveDataDir, samePath, type DataDirSource, type ResolvedDataDir } from "./location.ts";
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

/**
 * 同进程重启的下一轮报什么来源（10.8 dataDir.source）：数据目录没变就照旧；搬到了新目录一般是指针说了算，
 * 可设了 OPENDOTS_DATA_DIR 的时候下次启动还是环境变量说了算（10.1，指着旧目录会被拒绝，10.6），
 * 所以照旧报 env，检查也接着提醒要改它（审查 E2-HTTP-4）。
 */
export function nextRoundSource(
  prev: { source: DataDirSource; dataDir: string },
  nextDataDir: string,
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
): DataDirSource {
  if (samePath(prev.dataDir, nextDataDir, platform)) return prev.source;
  return env[DATA_DIR_ENV] ? "env" : "pointer";
}
