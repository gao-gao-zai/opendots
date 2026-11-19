// SPDX-License-Identifier: GPL-3.0-or-later
// 搬家时的主密钥（m5-spec 10.3 第 5 步、10.5 第 2 点）：按 D-171 第 3 点独占放一份（临时文件、fsync、硬链接），绝不覆盖。
// 新位置已经有一把一样的算成功；不一样就停下报错，不碰它。比较的是整个文件（口令模式下是包装后的文件，文件头里有 keyId）。
import { closeSync, fsyncSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { fsyncDir } from "./location.ts";

export type KeyPlacement = "placed" | "same" | "missing_source";

export class KeyPlacementConflict extends Error {
  constructor(source: string, dest: string) {
    super(`新位置 ${dest} 已经有一把主密钥，而且和 ${source} 不一样。OpenDots 没有碰它，搬家停下了。这把很可能属于别的数据目录，请不要删掉它。`);
    this.name = "KeyPlacementConflict";
  }
}

function readOrNull(file: string): Buffer | null {
  try {
    const b = readFileSync(file);
    return b.length > 0 ? b : null;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR") return null;
    throw e;
  }
}

const LINK_UNSUPPORTED = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"]);

/** 把 source 的主密钥独占地放到 dest。临时文件叫 `<dest>.migrating-<进程号>`（启动时 cleanStaleMigrationFiles 会清理残留）。 */
export function placeKeyCopy(source: string, dest: string, link: (a: string, b: string) => void = linkSync): KeyPlacement {
  const data = readOrNull(source);
  if (!data) return "missing_source";
  const existing = readOrNull(dest);
  if (existing) {
    if (existing.equals(data)) return "same";
    throw new KeyPlacementConflict(source, dest);
  }
  const dir = dirname(dest);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${dest}.migrating-${process.pid}`;
  const fd = openSync(tmp, "wx", 0o600);
  let placed = false;
  try {
    try {
      writeFileSync(fd, data);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      link(tmp, dest);
      placed = true;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? "";
      if (code === "EEXIST") placed = false;
      else if (LINK_UNSUPPORTED.has(code)) {
        // 不支持硬链接的文件系统：直接独占建
        const fd2 = openSync(dest, "wx", 0o600);
        try {
          writeFileSync(fd2, data);
          fsyncSync(fd2);
        } finally {
          closeSync(fd2);
        }
        placed = true;
      } else throw e;
    }
  } finally {
    try {
      unlinkSync(tmp);
    } catch {
      // 留给下次启动清理
    }
  }
  if (placed) fsyncDir(dir);
  // 再读一次：必须和源一模一样（别的进程抢先放了一把不一样的，就是冲突）
  const now = readOrNull(dest);
  if (!now || !now.equals(data)) throw new KeyPlacementConflict(source, dest);
  return placed ? "placed" : "same";
}

/** 两个路径是不是同一个文件（判断不了的当作是：宁可不删）。 */
function sameKeyFile(a: string, b: string): boolean {
  if (a === b) return true;
  try {
    const sa = statSync(a, { bigint: true });
    const sb = statSync(b, { bigint: true });
    return sa.ino !== 0n && sa.dev === sb.dev && sa.ino === sb.ino;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

/**
 * 删掉放到 dest 的那份主密钥副本（搬家回滚、确认搬家时选"不是"）：只在它和 source 一模一样、又不是同一个文件时删
 * （不一样的可能属于别的数据目录，不碰；source 不在了认不出来，也不删）。删完 `keys/<编号>/` 空了就一起删。
 */
export function removeKeyCopy(source: string, dest: string): boolean {
  const copy = readOrNull(dest);
  if (!copy) return false;
  const orig = readOrNull(source);
  if (!orig || !orig.equals(copy) || sameKeyFile(source, dest)) return false;
  unlinkSync(dest);
  const dir = dirname(dest);
  fsyncDir(dir);
  try {
    if (basename(dirname(dir)) === "keys" && readdirSync(dir).length === 0) rmdirSync(dir);
  } catch {
    // 删不掉空目录不要紧
  }
  return true;
}
