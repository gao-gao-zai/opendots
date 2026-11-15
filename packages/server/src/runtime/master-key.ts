// SPDX-License-Identifier: GPL-3.0-or-later
// 主密钥文件放在哪（design 10.2、D-78 第 2 点"和数据目录分开存放"），以及从旧位置（<数据目录>/master.key）搬过来。
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, posix, relative, resolve, win32 } from "node:path";

export const MASTER_KEY_ENV = "OPENDOTS_MASTER_KEY_FILE";

export interface MasterKeyLocationInput {
  env?: Readonly<Record<string, string | undefined>>;
  platform?: NodeJS.Platform;
  home?: string;
}

/**
 * 主密钥文件的默认位置：OPENDOTS_MASTER_KEY_FILE 优先；否则放在系统的配置目录里——
 * Linux 等：$XDG_CONFIG_HOME/opendots/master.key（没设或不是绝对路径时用 ~/.config）；
 * macOS：~/Library/Application Support/OpenDots/master.key；Windows：%APPDATA%\OpenDots\master.key。
 */
export function defaultMasterKeyFile(input: MasterKeyLocationInput = {}): string {
  const env = input.env ?? process.env;
  const platform = input.platform ?? process.platform;
  const home = input.home ?? homedir();
  const p = platform === "win32" ? win32 : posix;
  const override = env[MASTER_KEY_ENV];
  if (override) return p.isAbsolute(override) ? p.normalize(override) : p.resolve(override);
  if (platform === "win32") return p.join(env.APPDATA || p.join(home, "AppData", "Roaming"), "OpenDots", "master.key");
  if (platform === "darwin") return p.join(home, "Library", "Application Support", "OpenDots", "master.key");
  const xdg = env.XDG_CONFIG_HOME;
  const base = xdg && p.isAbsolute(xdg) ? xdg : p.join(home, ".config");
  return p.join(base, "opendots", "master.key");
}

/** 旧版本放主密钥的位置（数据目录里）。拒绝读取也要继续挡住它。 */
export function legacyMasterKeyFile(dataDir: string, platform: NodeJS.Platform = process.platform): string {
  return (platform === "win32" ? win32 : posix).join(dataDir, "master.key");
}

export type MasterKeyMigration = "none" | "moved" | "removed_duplicate";

export class MasterKeyConflictError extends Error {
  constructor(legacyFile: string, keyFile: string) {
    super(
      `主密钥文件冲突：旧位置 ${legacyFile} 和新位置 ${keyFile} 都有主密钥，而且内容不同。` +
        `OpenDots 不知道该用哪一个，拒绝启动。请确认哪一个能解开已保存的密钥，删掉（或移走备份）另一个后再启动。`,
    );
    this.name = "MasterKeyConflictError";
  }
}

function readIfExists(file: string): Buffer | null {
  try {
    return readFileSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** 写入并落盘：先写临时文件、fsync，再改名成目标文件，最后 fsync 目录（目录 fsync 只是尽力而为）。 */
function writeDurably(file: string, data: Buffer): void {
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.migrating-${process.pid}`;
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, file);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {
      // 临时文件删不掉不影响报错
    }
    throw e;
  }
  try {
    const dfd = openSync(dir, "r");
    try {
      fsyncSync(dfd);
    } finally {
      closeSync(dfd);
    }
  } catch {
    // Windows 上不能打开目录做 fsync
  }
}

/**
 * 把旧位置的主密钥搬到新位置：
 * 只有旧的 → 写新的（落盘）再删旧的；两个都有且一样 → 删旧的；两个都有但不一样 → 抛 MasterKeyConflictError；
 * 旧的不存在或新旧是同一个路径 → 什么都不做。
 * 中途崩溃也安全：改名之后、删旧文件之前崩溃，下次启动看到两个一样的，删旧的即可。
 */
export function migrateLegacyMasterKey(input: { legacyFile: string; keyFile: string }): MasterKeyMigration {
  const { legacyFile, keyFile } = input;
  if (resolve(legacyFile) === resolve(keyFile)) return "none";
  const old = readIfExists(legacyFile);
  if (!old) return "none";
  const current = readIfExists(keyFile);
  if (current) {
    if (!current.equals(old)) throw new MasterKeyConflictError(legacyFile, keyFile);
    unlinkSync(legacyFile);
    return "removed_duplicate";
  }
  writeDurably(keyFile, old);
  unlinkSync(legacyFile);
  return "moved";
}

/** 主密钥文件是否落在数据目录里（显式指定成这样时只提醒，不拒绝）。 */
export function isInsideDir(dir: string, file: string): boolean {
  const rel = relative(resolve(dir), resolve(file));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/** 启动时（建主密钥之前）调用：搬旧位置的主密钥；主密钥被显式放进数据目录时提醒一句。冲突时抛错，拒绝启动。 */
export function prepareMasterKeyFile(
  paths: { dataDir: string; masterKeyFile: string },
  logger: { info(msg: string, extra?: unknown): void; warn(msg: string, extra?: unknown): void },
): MasterKeyMigration {
  const legacyFile = legacyMasterKeyFile(paths.dataDir);
  if (isInsideDir(paths.dataDir, paths.masterKeyFile)) {
    logger.warn("主密钥文件在数据目录里，备份数据目录时会连主密钥一起带走（D-78 第 2 点要求分开放）", { masterKeyFile: paths.masterKeyFile });
  }
  const result = migrateLegacyMasterKey({ legacyFile, keyFile: paths.masterKeyFile });
  if (result === "moved") logger.info("主密钥文件已从数据目录搬到单独的位置", { from: legacyFile, to: paths.masterKeyFile });
  if (result === "removed_duplicate") logger.info("数据目录里留有一份相同的旧主密钥，已删除", { removed: legacyFile, kept: paths.masterKeyFile });
  return result;
}
