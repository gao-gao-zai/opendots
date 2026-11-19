// SPDX-License-Identifier: GPL-3.0-or-later
// 数据目录从哪里来、放在哪的几个小文件（m5-spec 10.1、10.3、10.6）：
// - 指针 `<配置目录>/data-dir.json`：网页搬家时由 OpenDots 写（临时文件、fsync、改名）；
// - 搬家记录 `<配置目录>/relocations/<moveId>.json`（records.ts）；
// - 旧目录里的 `MOVED-TO.json {moveId, to, movedAt, gitFilesRenamed}`、新目录里的 `RELOCATING.json {moveId, from}`。
// 配置目录同 D-171 第 1 点（runtime/master-key.ts 的 masterKeyConfigDir）。
// 路径比较用规范路径（D-171 第 2 点的写法：解析符号链接，目录还不存在时解析到最近一层存在的上级；Windows 不分大小写）。
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { posix, win32 } from "node:path";
import { defaultDataDir } from "../master-key.ts";

export const POINTER_FILE = "data-dir.json";
export const RELOCATIONS_DIR = "relocations";
export const MOVED_TO_FILE = "MOVED-TO.json";
export const RELOCATING_FILE = "RELOCATING.json";
export const DATA_DIR_ENV = "OPENDOTS_DATA_DIR";

/** 数据目录是怎么定下来的（m5-spec 10.8 的 dataDir.source）。 */
export type DataDirSource = "env" | "pointer" | "default";

export function pathFor(platform: NodeJS.Platform): typeof posix {
  return platform === "win32" ? win32 : posix;
}

/**
 * 规范路径：解析符号链接（还不存在的部分接在最近一层存在的上级后面），Windows 统一成小写。
 * 只在 platform 就是本机系统时才读文件系统（测试里模拟 Windows 时只做字符串上的规范化）。
 */
export function canonicalPath(p: string, platform: NodeJS.Platform = process.platform, realpath: (p: string) => string = realpathSync.native): string {
  const m = pathFor(platform);
  let out = m.resolve(p);
  if (platform === process.platform) {
    const rest: string[] = [];
    let cur = out;
    for (;;) {
      try {
        out = m.join(realpath(cur), ...rest.reverse());
        break;
      } catch {
        const parent = m.dirname(cur);
        if (parent === cur) break;
        rest.push(m.basename(cur));
        cur = parent;
      }
    }
  }
  return platform === "win32" ? out.toLowerCase() : out;
}

export function samePath(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  return canonicalPath(a, platform) === canonicalPath(b, platform);
}

/** child 等于 parent 或者在它下面（两个都要已经是规范路径）。按整段比：`/a/b` 不在 `/a/bc` 里。 */
export function insideCanonical(child: string, parent: string, platform: NodeJS.Platform = process.platform): boolean {
  if (child === parent) return true;
  const sep = pathFor(platform).sep;
  const base = parent.endsWith(sep) ? parent : parent + sep;
  return child.startsWith(base);
}

/** 规范化以后 child 等于 parent 或者在它下面。 */
export function isInsidePath(child: string, parent: string, platform: NodeJS.Platform = process.platform): boolean {
  return insideCanonical(canonicalPath(child, platform), canonicalPath(parent, platform), platform);
}

// ---------- 原子写 ----------

const WIN_RETRY = new Set(["EBUSY", "EPERM", "EACCES"]);

function errCode(e: unknown): string | undefined {
  return (e as NodeJS.ErrnoException | null)?.code;
}

/** Windows 上改名替换已有文件时被杀毒软件占用会失败：重试 3 次（m5-spec 10.9）。 */
function renameWithRetry(from: string, to: string, platform: NodeJS.Platform): void {
  for (let i = 0; ; i++) {
    try {
      renameSync(from, to);
      return;
    } catch (e) {
      if (platform !== "win32" || i >= 3 || !WIN_RETRY.has(errCode(e) ?? "")) throw e;
    }
  }
}

/** 目录 fsync：尽力而为（Windows 上做不了，D-171）。 */
export function fsyncDir(dir: string): void {
  try {
    const fd = openSync(dir, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // 做不了就算了
  }
}

/** 临时文件写好、fsync，再改名成目标（m5-spec 10.3 第 7 步的写法）。 */
export function writeFileAtomic(file: string, content: string, opts: { mode?: number; platform?: NodeJS.Platform } = {}): void {
  const platform = opts.platform ?? process.platform;
  const dir = pathFor(platform).dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  const fd = openSync(tmp, "wx", opts.mode ?? 0o600);
  try {
    try {
      writeFileSync(fd, content);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameWithRetry(tmp, file, platform);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {
      // 已经改过名了，或者删不掉
    }
    throw e;
  }
  fsyncDir(dir);
}

function readJson(file: string): unknown {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (e) {
    if (errCode(e) === "ENOENT" || errCode(e) === "ENOTDIR") return undefined;
    throw e;
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new DataDirStartupError(`${file} 不是有效的 JSON，OpenDots 不知道该怎么办，没有启动。看一下里面的内容，修好或者删掉它再启动。`);
  }
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

// ---------- 指针 ----------

export interface DataDirPointer {
  version: 1;
  dataDir: string;
  moveId: string | null;
  updatedAt: string;
}

export function pointerFile(configDir: string, platform: NodeJS.Platform = process.platform): string {
  return pathFor(platform).join(configDir, POINTER_FILE);
}

export function readPointer(configDir: string, platform: NodeJS.Platform = process.platform): DataDirPointer | null {
  const file = pointerFile(configDir, platform);
  const v = readJson(file);
  if (v === undefined) return null;
  if (!isObj(v) || v.version !== 1 || typeof v.dataDir !== "string" || !pathFor(platform).isAbsolute(v.dataDir)) {
    throw new DataDirStartupError(`指针文件 ${file} 的内容认不出来（要有 version: 1 和绝对路径 dataDir）。修好它，或者删掉它从默认位置启动。`);
  }
  return { version: 1, dataDir: v.dataDir, moveId: typeof v.moveId === "string" ? v.moveId : null, updatedAt: typeof v.updatedAt === "string" ? v.updatedAt : "" };
}

export function writePointer(configDir: string, p: DataDirPointer, platform: NodeJS.Platform = process.platform): void {
  writeFileAtomic(pointerFile(configDir, platform), `${JSON.stringify(p, null, 2)}\n`, { platform });
}

// ---------- 两个标记文件 ----------

export interface MovedToMarker {
  version: 1;
  moveId: string;
  to: string;
  movedAt: string;
  /** 改过名的旧 worktree 副本的 `.git`（改名后的完整路径，m5-spec 10.5 第 4 点）。回到旧目录时照着改回来。 */
  gitFilesRenamed: string[];
}

export interface RelocatingMarker {
  version: 1;
  moveId: string;
  from: string;
}

export function readMovedTo(dir: string, platform: NodeJS.Platform = process.platform): MovedToMarker | null {
  const file = pathFor(platform).join(dir, MOVED_TO_FILE);
  const v = readJson(file);
  if (v === undefined) return null;
  if (!isObj(v) || typeof v.moveId !== "string" || typeof v.to !== "string") throw new DataDirStartupError(`${file} 的内容认不出来。`);
  return {
    version: 1,
    moveId: v.moveId,
    to: v.to,
    movedAt: typeof v.movedAt === "string" ? v.movedAt : "",
    gitFilesRenamed: Array.isArray(v.gitFilesRenamed) ? v.gitFilesRenamed.filter((x): x is string => typeof x === "string") : [],
  };
}

export function writeMovedTo(dir: string, m: MovedToMarker, platform: NodeJS.Platform = process.platform): void {
  writeFileAtomic(pathFor(platform).join(dir, MOVED_TO_FILE), `${JSON.stringify(m, null, 2)}\n`, { platform });
}

export function readRelocating(dir: string, platform: NodeJS.Platform = process.platform): RelocatingMarker | null {
  const file = pathFor(platform).join(dir, RELOCATING_FILE);
  const v = readJson(file);
  if (v === undefined) return null;
  if (!isObj(v) || typeof v.moveId !== "string") throw new DataDirStartupError(`${file} 的内容认不出来。`);
  return { version: 1, moveId: v.moveId, from: typeof v.from === "string" ? v.from : "" };
}

export function writeRelocating(dir: string, m: RelocatingMarker, platform: NodeJS.Platform = process.platform): void {
  writeFileAtomic(pathFor(platform).join(dir, RELOCATING_FILE), `${JSON.stringify(m, null, 2)}\n`, { platform });
}

/** 删掉 RELOCATING.json（只删这个 moveId 的）。不存在算已经删过。 */
export function removeRelocating(dir: string, moveId: string, platform: NodeJS.Platform = process.platform): void {
  const cur = readRelocating(dir, platform);
  if (!cur) return;
  if (cur.moveId !== moveId) throw new Error(`${dir} 里的 ${RELOCATING_FILE} 属于另一次搬家（${cur.moveId}），没有删`);
  unlinkSync(pathFor(platform).join(dir, RELOCATING_FILE));
  fsyncDir(dir);
}

// ---------- 启动时定数据目录（10.1 第 1～3 步） ----------

/** 数据目录定不下来、或者这个目录不能用：只打印原因，不打印调用栈（main.ts）。 */
export class DataDirStartupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DataDirStartupError";
  }
}

export interface DataDirResolveInput {
  env: Readonly<Record<string, string | undefined>>;
  home: string;
  platform?: NodeJS.Platform;
  configDir: string;
}

export interface ResolvedDataDir {
  dataDir: string;
  source: DataDirSource;
}

/**
 * 10.1 第 1～3 步：OPENDOTS_DATA_DIR → 指针 → 默认 ~/.opendots。指针指的目录不存在就拒绝启动（不在默认位置悄悄新建一个空的）。
 * 第 0 步（没做完的搬家）在 recovery.ts，要先做。
 */
export function resolveDataDir(input: DataDirResolveInput): ResolvedDataDir {
  const platform = input.platform ?? process.platform;
  const m = pathFor(platform);
  const fromEnv = input.env[DATA_DIR_ENV];
  if (fromEnv) return { dataDir: m.resolve(fromEnv), source: "env" };
  const ptr = readPointer(input.configDir, platform);
  if (ptr) {
    if (!existsSync(ptr.dataDir)) {
      throw new DataDirStartupError(
        `指针文件 ${pointerFile(input.configDir, platform)} 指的数据目录 ${ptr.dataDir} 不存在，OpenDots 没有启动（不在默认位置悄悄新建一个空的，那样看起来像数据全丢了）。` +
          `如果数据目录挪走了，把它放回去，或者改这个文件里的 dataDir；要从头开始，就删掉 ${POINTER_FILE}。`,
      );
    }
    return { dataDir: m.resolve(ptr.dataDir), source: "pointer" };
  }
  return { dataDir: defaultDataDir(input.home, platform), source: "default" };
}

/**
 * 这个目录能不能在上面启动（10.6）：有 MOVED-TO.json 的已经搬走了，报错写明搬到了哪里；有 RELOCATING.json 的是搬到一半的拷贝。
 * 不存在的目录（第一次启动）可以。
 */
export function assertStartable(dataDir: string, source: DataDirSource, platform: NodeJS.Platform = process.platform): void {
  if (!existsSync(dataDir)) return;
  const moved = readMovedTo(dataDir, platform);
  if (moved) {
    const how =
      source === "env"
        ? `你用环境变量 ${DATA_DIR_ENV} 指定了这个目录：把它改成新位置 ${moved.to}。`
        : `要接着用新位置，什么都不用做（检查一下 ${POINTER_FILE} 是不是指着它）。`;
    throw new DataDirStartupError(
      `数据目录 ${dataDir} 已经搬到 ${moved.to}（${moved.movedAt}，搬家 ${moved.moveId}），OpenDots 不在旧目录上启动。${how}` +
        `真要回到旧目录（里面的数据停在搬家那一刻）：删掉 ${MOVED_TO_FILE}，再把里面 gitFilesRenamed 列的 .git.moved-${moved.moveId} 逐个改回 .git。` +
        `注意新旧两份共用项目里的 git 记录，不要两边同时用。`,
    );
  }
  const relocating = readRelocating(dataDir, platform);
  if (relocating) {
    throw new DataDirStartupError(
      `数据目录 ${dataDir} 是搬家（${relocating.moveId}，从 ${relocating.from}）复制到一半的拷贝，里面有 ${RELOCATING_FILE}，OpenDots 不在上面启动。` +
        `原来的目录 ${relocating.from} 没有动过；确认不要这份拷贝后可以删掉 ${dataDir}。`,
    );
  }
}
