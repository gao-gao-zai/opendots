// SPDX-License-Identifier: GPL-3.0-or-later
// 搬家前的检查（m5-spec 10.2）：什么都不改。返回问题（有问题就不能搬）、警告（要你勾选）、需要的空间、剩余空间、各部分大小。
// 文件系统的几样操作（statfs、可写检查）可以注入，Windows 的路径规则用 path.win32 测（10.9）。
import { accessSync, constants, lstatSync, readdirSync, statfsSync, statSync } from "node:fs";
import type { DenyReadEntry } from "../env.ts";
import { notCopiedBytes } from "./copy.ts";
import { canonicalPath, insideCanonical, pathFor, type DataDirSource } from "./location.ts";

export interface CheckIssue {
  code: string;
  message: string;
}

export interface DataDirSizes {
  /** 整个数据目录的字节数（lstat 逐个加，硬链接按份算）。 */
  total: number;
  /** 顶层各部分（opendots.db、worktrees、outputs……）的字节数，按大小排。 */
  parts: { name: string; bytes: number }[];
  files: number;
  /** 最长的相对路径有多长（Windows 260 个字符的警告用）。 */
  longestRelPath: number;
}

export interface CheckResult {
  target: string;
  ok: boolean;
  problems: CheckIssue[];
  warnings: CheckIssue[];
  requiredBytes: number;
  freeBytes: number | null;
  sizes: DataDirSizes;
}

export interface StatfsLike {
  type: number;
  bsize: number;
  bavail: number;
}

export interface CheckInput {
  target: string;
  dataDir: string;
  source: DataDirSource;
  /** 项目目录（Project.rootPath）。 */
  projects: readonly string[];
  /** 没删除的 worktree 工作区的路径。 */
  worktrees: readonly string[];
  /** settings.info.allowedDirs（D-205）。 */
  allowedDirs: readonly string[];
  /** OpenDots 的配置目录和主密钥文件（D-171）。 */
  configDir: string;
  masterKeyFile: string;
  denyRead: readonly DenyReadEntry[];
  env: Readonly<Record<string, string | undefined>>;
  platform?: NodeJS.Platform;
  /** 数据目录的大小；不给就现算（measureDataDir）。 */
  sizes?: DataDirSizes;
  statfs?: (p: string) => StatfsLike;
  /** 可写检查，不可写时抛错。 */
  access?: (p: string) => void;
  exists?: (p: string) => "missing" | "dir" | "file";
  isEmptyDir?: (p: string) => boolean;
}

/** 网络文件系统（Linux 的 statfs f_type）：NFS、SMB/CIFS、FUSE 一律拒绝（SQLite 的 WAL 在网络盘上不可靠）。 */
export const NETWORK_FS_TYPES: ReadonlyMap<number, string> = new Map([
  [0x6969, "NFS"],
  [0x517b, "SMB"],
  [0xff534d42, "CIFS"],
  [0xfe534d42, "SMB2"],
  [0x65735546, "FUSE"],
  [0x564c, "NCP"],
  [0x7461636f, "OCFS2"],
  [0x5346414f, "AFS"],
  [0x6b414653, "AFS"],
  [0x013111a8, "IBRIX"],
  [0x0bd00bd0, "Lustre"],
  [0x47504653, "GPFS"],
  [0x19830326, "FhGFS"],
  [0x00c36400, "CephFS"],
]);

export const MIN_EXTRA_BYTES = 512 * 1024 * 1024;

export function requiredBytesFor(total: number): number {
  return Math.ceil(total * 1.1) + MIN_EXTRA_BYTES;
}

/** 同步软件的目录（按路径判断）：OneDrive、Dropbox、iCloud、Google Drive。 */
const SYNC_SEGMENTS: readonly { re: RegExp; name: string }[] = [
  { re: /^onedrive(\b|[ -].*)?$/i, name: "OneDrive" },
  { re: /^dropbox(\b|[ (].*)?$/i, name: "Dropbox" },
  { re: /^icloud ?drive$|^icloud~|^mobile documents$|^com~apple~clouddocs$/i, name: "iCloud" },
  { re: /^google ?drive$|^my drive$|^googledrive$/i, name: "Google Drive" },
];

function syncFolderOf(target: string, env: CheckInput["env"], platform: NodeJS.Platform): string | null {
  const m = pathFor(platform);
  for (const [k, v] of Object.entries(env)) {
    if (!/^onedrive/i.test(k) || !v || !m.isAbsolute(v)) continue;
    if (insideCanonical(canonicalPath(target, platform), canonicalPath(v, platform), platform)) return `OneDrive（${k}=${v}）`;
  }
  const segs = m.resolve(target).split(/[\\/]+/);
  for (const seg of segs) for (const s of SYNC_SEGMENTS) if (s.re.test(seg)) return s.name;
  if (platform === "darwin" && /\/Library\/CloudStorage\//.test(m.resolve(target))) return "云盘（~/Library/CloudStorage）";
  return null;
}

/** 数据目录的大小：lstat 逐个加（不跟符号链接），硬链接按份算；读不了的跳过。 */
export function measureDataDir(dir: string, platform: NodeJS.Platform = process.platform): DataDirSizes {
  const m = pathFor(platform);
  const parts = new Map<string, number>();
  let total = 0;
  let files = 0;
  let longest = 0;
  const walk = (abs: string, rel: string, top: string) => {
    let st;
    try {
      st = lstatSync(abs);
    } catch {
      return;
    }
    if (rel.length > longest) longest = rel.length;
    if (!st.isDirectory()) {
      files += 1;
      total += st.size;
      parts.set(top, (parts.get(top) ?? 0) + st.size);
      return;
    }
    let names: string[];
    try {
      names = readdirSync(abs);
    } catch {
      return;
    }
    for (const n of names) walk(m.join(abs, n), rel === "" ? n : m.join(rel, n), top);
  };
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    // 还没建
  }
  for (const n of names) {
    // 数据库的 -wal、-shm 归到数据库一起
    const top = /^opendots\.db(-wal|-shm|-journal)?$/.test(n) ? "opendots.db" : n;
    parts.set(top, parts.get(top) ?? 0);
    walk(m.join(dir, n), n, top);
  }
  return {
    total,
    files,
    longestRelPath: longest,
    parts: [...parts.entries()].map(([name, bytes]) => ({ name, bytes })).sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name)),
  };
}

function defaultExists(p: string): "missing" | "dir" | "file" {
  try {
    return statSync(p).isDirectory() ? "dir" : "file";
  } catch {
    return "missing";
  }
}

function defaultIsEmptyDir(p: string): boolean {
  try {
    return readdirSync(p).length === 0;
  } catch {
    return false;
  }
}

/** 10.2 的检查。 */
export function checkTarget(input: CheckInput): CheckResult {
  const platform = input.platform ?? process.platform;
  const m = pathFor(platform);
  const problems: CheckIssue[] = [];
  const warnings: CheckIssue[] = [];
  const problem = (code: string, message: string) => problems.push({ code, message });
  const warn = (code: string, message: string) => warnings.push({ code, message });
  const sizes = input.sizes ?? measureDataDir(input.dataDir, platform);
  // 不复制的（npm 的缓存，审查 R5）不要新位置的空间
  const notCopied = notCopiedBytes(sizes.parts);
  const requiredBytes = requiredBytesFor(sizes.total - notCopied);
  const target = input.target.trim();
  const done = (freeBytes: number | null): CheckResult => ({ target, ok: problems.length === 0, problems, warnings, requiredBytes, freeBytes, sizes });

  if (platform === "win32" && (target.startsWith("\\\\") || target.startsWith("//"))) {
    problem("unc_path", "目标是网络路径（\\\\ 开头的 UNC 路径）。SQLite 的 WAL 在网络盘上不可靠，不能搬到这里。");
    return done(null);
  }
  if (target === "" || !m.isAbsolute(target) || (platform === "win32" && !/^[A-Za-z]:[\\/]/.test(target))) {
    problem("not_absolute", "目标要写绝对路径。");
    return done(null);
  }
  const exists = input.exists ?? defaultExists;
  const isEmptyDir = input.isEmptyDir ?? defaultIsEmptyDir;
  const access = input.access ?? ((p: string) => accessSync(p, constants.W_OK));
  const statfs = input.statfs ?? ((p: string) => statfsSync(p));

  // 存在的话要是空目录；上级目录存在、可写
  const kind = exists(target);
  const parent = m.dirname(m.resolve(target));
  if (kind === "file") problem("not_directory", `目标 ${target} 已经存在，而且是文件。`);
  else if (kind === "dir" && !isEmptyDir(target)) problem("not_empty", `目标 ${target} 已经存在，而且里面有东西。要搬到一个不存在的目录或者空目录。`);
  const parentKind = exists(parent);
  if (parentKind !== "dir") problem("parent_missing", `上级目录 ${parent} 不存在。`);
  else {
    try {
      access(kind === "dir" ? target : parent);
    } catch {
      problem("parent_not_writable", `${kind === "dir" ? target : parent} 不能写。`);
    }
  }

  // 和现在的数据目录、项目、worktree、允许读的目录、配置目录、拒绝读取清单的关系（规范路径比，Windows 不分大小写）
  const t = canonicalPath(target, platform);
  const cur = canonicalPath(input.dataDir, platform);
  if (t === cur) problem("same_as_current", "目标就是现在的数据目录。");
  else if (insideCanonical(t, cur, platform)) problem("inside_current", "目标在现在的数据目录里面。");
  else if (insideCanonical(cur, t, platform)) problem("contains_current", "目标包含现在的数据目录。");
  const insideAny = (code: string, label: string, list: readonly string[]) => {
    for (const p of list) {
      if (!p || !m.isAbsolute(p)) continue;
      if (insideCanonical(t, canonicalPath(p, platform), platform)) {
        problem(code, `目标在${label} ${p} 里面。`);
        return;
      }
    }
  };
  insideAny("inside_project", "项目目录", input.projects);
  insideAny("inside_worktree", " worktree", input.worktrees);
  insideAny("inside_allowed_dir", "允许本地读取的目录（settings.info.allowedDirs）", input.allowedDirs);
  insideAny("inside_config_dir", " OpenDots 的配置目录", [input.configDir, m.dirname(input.masterKeyFile)]);
  // 反过来：项目目录、允许读的目录在现在的数据目录里面（审查 E2-PR-2）。搬家不改它们（contracts 的 ABS_PATH_KEEP，
  // 前提是它们不在数据目录里），搬完项目目录留在旧目录，它的工作区却换到了新目录，两边对不上
  const underCurrent = (code: string, label: string, list: readonly string[]) => {
    for (const p of list) {
      if (!p || !m.isAbsolute(p)) continue;
      const c = canonicalPath(p, platform);
      if (c === cur || insideCanonical(c, cur, platform)) {
        problem(code, `${label} ${p} 在现在的数据目录里面：搬家不改它，搬完它和新目录对不上。先把它挪到数据目录外面再搬。`);
        return;
      }
    }
  };
  underCurrent("project_in_data_dir", "项目目录", input.projects);
  underCurrent("allowed_dir_in_data_dir", "允许本地读取的目录（settings.info.allowedDirs）", input.allowedDirs);
  for (const e of input.denyRead) {
    if (!e.path || !m.isAbsolute(e.path)) continue;
    const c = canonicalPath(e.path, platform);
    if (e.kind === "dir" ? insideCanonical(t, c, platform) : t === c) {
      problem("inside_deny_read", `目标在拒绝读取的 ${e.path} ${e.kind === "dir" ? "里面" : ""}。`);
      break;
    }
  }

  // 网络文件系统、剩余空间：看目标（存在时）或者上级目录所在的盘
  let freeBytes: number | null = null;
  const probe = kind === "dir" ? target : parentKind === "dir" ? parent : null;
  if (probe && platform !== "win32") {
    try {
      const fs = statfs(probe);
      const net = platform === "linux" ? NETWORK_FS_TYPES.get(fs.type >>> 0) : undefined;
      if (net) problem("network_fs", `目标在网络文件系统（${net}）上。SQLite 的 WAL 在网络盘上不可靠，不能搬到这里。`);
      freeBytes = fs.bavail * fs.bsize;
    } catch (e) {
      warn("statfs_failed", `查不了目标所在的盘（${(e as Error).message}），剩余空间和是不是网络盘都没有检查。`);
    }
  } else if (probe) {
    try {
      const fs = statfs(probe);
      freeBytes = fs.bavail * fs.bsize;
    } catch {
      // Windows 上查不了就算了
    }
  }
  if (freeBytes !== null && freeBytes < requiredBytes) {
    const base = notCopied > 0 ? `数据目录 ${sizes.total} 字节，不算不复制的 npm 缓存 ${notCopied} 字节` : `数据目录 ${sizes.total} 字节`;
    problem("not_enough_space", `剩余空间不够：要 ${requiredBytes} 字节（${base}，× 1.1 + 512 MiB），只剩 ${freeBytes} 字节。`);
  }

  const sync = syncFolderOf(target, input.env, platform);
  if (sync) warn("sync_folder", `目标在同步目录（${sync}）里。同步软件会锁文件、改文件，SQLite 可能损坏。`);

  if (platform === "win32") {
    if (m.resolve(target).length + 1 + sizes.longestRelPath > 260) {
      warn("long_path", "搬过去以后最长的文件路径会超过 260 个字符，有的程序（包括没开长路径支持的 git）可能读写不了。");
    }
    const profile = input.env.USERPROFILE;
    if (!profile || !insideCanonical(t, canonicalPath(profile, platform), platform)) {
      warn("outside_profile", "目标不在你的用户目录（%USERPROFILE%）下：新目录继承上级目录的权限，本机其他用户可能读得到。OpenDots 不改权限。");
    }
  }
  if (input.source === "env") {
    warn("env_source", "现在的数据目录是用环境变量 OPENDOTS_DATA_DIR 指定的：搬完要把它改成新位置，否则下次启动会被拒绝。");
  }
  return done(freeBytes);
}
