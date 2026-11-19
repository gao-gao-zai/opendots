// SPDX-License-Identifier: GPL-3.0-or-later
// 搬家失败、取消、崩溃后回滚时收拾目标目录（m5-spec 10.3 最后一段、10.6 的表；审查 E2-R3、E2-HTTP-1、E2-R7）。
// - 只删复制写进去的东西：进程里失败时按复制时记下的清单，崩溃后启动时按旧目录现在的样子（复制会写的那些）认。
//   不在清单里的（同步软件、别的程序在搬家途中放进来的）留着不删，也不 rm -rf 整个目录。
// - 目录本身只有是 OpenDots 建的才删（你事先建好的空目录留着）。
// - RELOCATING.json 最后删：删到一半崩溃，下次启动还认得出这是我们的半份拷贝，接着删。
import { chmodSync, existsSync, lstatSync, readdirSync, rmdirSync, statSync, unlinkSync, type Stats } from "node:fs";
import { DB_FILE, SKIP_TOP, type EntryType } from "./copy.ts";
import { fsyncDir, pathFor, readRelocating, RELOCATING_FILE } from "./location.ts";

/** 顶层那几样复制、核对时会写的（数据库的 backup() 和它的临时文件、核对的探测文件、RELOCATING.json 的临时文件）。 */
const TOP_ARTIFACT = new RegExp(`^(${DB_FILE.replace(".", "\\.")}(-wal|-shm|-journal)?|\\.opendots-probe-\\d+|${RELOCATING_FILE.replace(".", "\\.")}\\.tmp-.+)$`);

export function isCopyArtifact(rel: string, type: EntryType): boolean {
  return type === "file" && !rel.includes("/") && TOP_ARTIFACT.test(rel);
}

export function entryType(st: Stats): EntryType | null {
  if (st.isSymbolicLink()) return "symlink";
  if (st.isDirectory()) return "dir";
  if (st.isFile()) return "file";
  return null;
}

/** 复制会往目标里写的东西：旧目录（去掉跳过的）每一项的相对路径（`/` 分隔）和类型。旧目录不在、读不了的部分算没有。 */
export function copyPlan(from: string, platform: NodeJS.Platform = process.platform): Map<string, EntryType> {
  const m = pathFor(platform);
  const out = new Map<string, EntryType>();
  const walk = (rel: string) => {
    let names: string[];
    try {
      names = readdirSync(rel === "" ? from : m.join(from, ...rel.split("/")));
    } catch {
      return;
    }
    for (const name of names) {
      if (rel === "" && SKIP_TOP.has(name)) continue;
      const childRel = rel === "" ? name : `${rel}/${name}`;
      let st: Stats;
      try {
        st = lstatSync(m.join(from, ...childRel.split("/")));
      } catch {
        continue;
      }
      const t = entryType(st);
      if (!t) continue;
      out.set(childRel, t);
      if (t === "dir") walk(childRel);
    }
  };
  walk("");
  return out;
}

/** 目录改成自己能写（只读目录里的东西删不掉，审查 E2-R5）。Windows 上不用。 */
export function makeWritable(dir: string, platform: NodeJS.Platform = process.platform): void {
  if (platform === "win32") return;
  try {
    const mode = statSync(dir).mode & 0o7777;
    if ((mode & 0o700) !== 0o700) chmodSync(dir, mode | 0o700);
  } catch {
    // 改不了的，删的时候会报出来
  }
}

export interface RemoveCopyInput {
  to: string;
  moveId: string;
  /** 目标目录是不是 OpenDots 建的：是才连目录一起删。 */
  createdDir: boolean;
  /** 这一项是不是复制写进去的（相对路径用 `/` 分隔）。顶层那几样（isCopyArtifact）总算是。 */
  ours(rel: string, type: EntryType): boolean;
  platform?: NodeJS.Platform;
  /** 测试注入：每删一样东西之前调（抛错就是删到一半崩溃了）。 */
  beforeRemove?(path: string): void;
}

export interface RemoveCopyResult {
  /** 目标里的 RELOCATING.json：是这次的（ours）、没有（missing，什么都没删）、是别的搬家的（other，什么都没删）。 */
  marker: "ours" | "missing" | "other";
  /** 目标目录删掉了（或者本来就不在）。 */
  removedDir: boolean;
  /** 不是复制写进去的，留着没删。 */
  foreign: string[];
  /** 删不掉的。 */
  failed: string[];
}

/**
 * 删掉复制写进目标的东西（只在目标里有同一个 moveId 的 RELOCATING.json 时）。先删别的，RELOCATING.json 最后删，
 * 目录是我们建的、又删空了才删目录。有不是我们写的东西：那些留着，我们写的照删，RELOCATING.json 也删（目录还给你）；
 * 有删不掉的：RELOCATING.json 留着（还是半份拷贝，OpenDots 不在上面启动）。
 */
export function removeCopiedTarget(input: RemoveCopyInput): RemoveCopyResult {
  const platform = input.platform ?? process.platform;
  const m = pathFor(platform);
  const out: RemoveCopyResult = { marker: "missing", removedDir: false, foreign: [], failed: [] };
  if (!existsSync(input.to)) {
    out.removedDir = true;
    return out;
  }
  let marker;
  try {
    marker = readRelocating(input.to, platform);
  } catch {
    out.marker = "other";
    return out;
  }
  if (!marker) return out;
  if (marker.moveId !== input.moveId) {
    out.marker = "other";
    return out;
  }
  out.marker = "ours";
  const ours = (rel: string, type: EntryType) => isCopyArtifact(rel, type) || input.ours(rel, type);
  const abs = (rel: string) => (rel === "" ? input.to : m.join(input.to, ...rel.split("/")));

  /** 删一个目录里我们写的东西；返回删完以后这个目录是不是空了。 */
  const clear = (rel: string): boolean => {
    const dir = abs(rel);
    makeWritable(dir, platform);
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      out.failed.push(dir);
      return false;
    }
    let empty = true;
    for (const name of names) {
      if (rel === "" && name === RELOCATING_FILE) {
        empty = false;
        continue;
      }
      const childRel = rel === "" ? name : `${rel}/${name}`;
      const p = abs(childRel);
      let st: Stats;
      try {
        st = lstatSync(p);
      } catch {
        continue;
      }
      const t = entryType(st);
      if (!t || !ours(childRel, t)) {
        out.foreign.push(childRel);
        empty = false;
        continue;
      }
      if (t === "dir") {
        if (!clear(childRel)) {
          empty = false;
          continue;
        }
        try {
          input.beforeRemove?.(p);
          rmdirSync(p);
        } catch (e) {
          if (isInjected(e)) throw e;
          out.failed.push(p);
          empty = false;
        }
        continue;
      }
      try {
        input.beforeRemove?.(p);
        unlinkSync(p);
      } catch (e) {
        if (isInjected(e)) throw e;
        out.failed.push(p);
        empty = false;
      }
    }
    return empty;
  };

  clear("");
  if (out.failed.length > 0) return out;
  // 我们写的都删了：最后删 RELOCATING.json，目录是我们建的、空了就删目录
  const markerFile = m.join(input.to, RELOCATING_FILE);
  try {
    input.beforeRemove?.(markerFile);
    unlinkSync(markerFile);
    fsyncDir(input.to);
  } catch (e) {
    if (isInjected(e)) throw e;
    out.failed.push(markerFile);
    return out;
  }
  if (input.createdDir && out.foreign.length === 0) {
    try {
      input.beforeRemove?.(input.to);
      rmdirSync(input.to);
      fsyncDir(m.dirname(input.to));
      out.removedDir = true;
    } catch (e) {
      if (isInjected(e)) throw e;
      out.failed.push(input.to);
    }
  }
  return out;
}

/** 测试注入的错误（模拟崩溃）原样抛出去，不当成删不掉。 */
function isInjected(e: unknown): boolean {
  return e instanceof Error && e.name === "SimulatedCrash";
}

/** 收拾结果写成一句话（搬家记录的原因、日志用）。 */
export function describeRemoval(r: RemoveCopyResult, to: string, createdDir: boolean): string {
  const list = (xs: string[]) => `${xs.slice(0, 5).join("、")}${xs.length > 5 ? `等 ${xs.length} 样` : ""}`;
  if (r.marker === "missing") return `新目录 ${to} 里没有这次搬家的 ${RELOCATING_FILE}，认不出哪些是复制进去的，没有删`;
  if (r.marker === "other") return `新目录 ${to} 里的 ${RELOCATING_FILE} 不是这次搬家的，没有删`;
  if (r.failed.length > 0) return `新目录 ${to} 没删完（删不掉：${list(r.failed)}）`;
  if (r.foreign.length > 0) return `复制进新目录 ${to} 的东西已经删掉；里面还有不是复制进去的（${list(r.foreign)}），留着没删`;
  if (createdDir) return "新目录已经删掉";
  return `复制进新目录 ${to} 的东西已经删掉（目录是你事先建的，留着）`;
}

/**
 * 递归删除整个目录（10.7 删旧目录），删不掉的收集起来。只读的目录先改成自己能写再删里面的东西（审查 E2-R5）；
 * Windows 上 git 的包文件是只读的：删不掉先改成可写再删。
 */
export function removeTree(p: string, failures: string[], opts: { platform?: NodeJS.Platform; beforeRemove?(path: string): void } = {}): void {
  const platform = opts.platform ?? process.platform;
  const m = pathFor(platform);
  let st;
  try {
    st = lstatSync(p);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") failures.push(p);
    return;
  }
  if (st.isDirectory()) {
    makeWritable(p, platform);
    let names: string[];
    try {
      names = readdirSync(p);
    } catch {
      failures.push(p);
      return;
    }
    const before = failures.length;
    for (const n of names) removeTree(m.join(p, n), failures, opts);
    if (failures.length > before) return;
    try {
      opts.beforeRemove?.(p);
      rmdirSync(p);
    } catch {
      failures.push(p);
    }
    return;
  }
  try {
    opts.beforeRemove?.(p);
    unlinkSync(p);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EACCES") {
      try {
        chmodSync(p, 0o666);
        unlinkSync(p);
        return;
      } catch {
        // 落到下面
      }
    }
    failures.push(p);
  }
}
