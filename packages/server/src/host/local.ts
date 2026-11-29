// SPDX-License-Identifier: GPL-3.0-or-later
// 本机的 Host（m7-spec 3.3）：包现有的 node:fs 和本机的 path，行为和改之前一样。
import { cp, lstat, mkdir, open, readdir, readFile, realpath, rename, rm, stat, unlink } from "node:fs/promises";
import type { Dirent, Stats } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { defaultExec, type Exec } from "../git/exec.ts";
import type { Host, HostDirent, HostFs, HostStat } from "./api.ts";

function typeOf(s: Stats | Dirent): HostStat["type"] {
  if (s.isFile()) return "file";
  if (s.isDirectory()) return "dir";
  if (s.isSymbolicLink()) return "symlink";
  return "other";
}

export function hostStatOf(st: Stats): HostStat {
  return { type: typeOf(st), size: st.size, dev: st.dev, ino: st.ino, mtimeMs: st.mtimeMs, nlink: st.nlink };
}

/** 本机的文件操作（node:fs）。 */
export const nodeHostFs: HostFs = {
  realpath: (p) => realpath(p),
  statBatch: (paths, opts = {}) =>
    Promise.all(paths.map((p) => (opts.follow ? stat(p) : lstat(p)).then(hostStatOf, () => null))),
  list: async (dir) => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [] as Dirent[]);
    return entries.map((e): HostDirent => ({ name: e.name, type: typeOf(e) }));
  },
  // 本机照旧用默认权限（和改之前一样）；服务器上助手建的是 0700。
  mkdirp: async (dir) => {
    await mkdir(dir, { recursive: true });
  },
  removeManaged: (p) => rm(p, { recursive: true, force: true }),
  writeManaged: async (p, data) => {
    const tmp = `${p}.${randomBytes(4).toString("hex")}.tmp`;
    const fh = await open(tmp, "wx", 0o600);
    try {
      await fh.writeFile(data);
    } finally {
      await fh.close();
    }
    await rename(tmp, p);
  },
  readSmallFile: async (p, maxBytes) => {
    const st = await stat(p).catch(() => null);
    if (!st?.isFile() || st.size > maxBytes) return null;
    return readFile(p, "utf8").catch(() => null);
  },
  unlink: (p) =>
    unlink(p).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "ENOENT") throw e;
    }),
  copy: (src, dst) => cp(src, dst, { recursive: true, force: true, errorOnExist: false, verbatimSymlinks: true }),
};

export interface LocalHostOptions {
  /** 平台的 git 怎么跑（app 里是平台容器里的 runPlatform）。默认直接 child_process（测试用）。 */
  exec?: Exec;
  /** 平台自己的环境。 */
  env: Readonly<Record<string, string | undefined>>;
  tmpDir: string;
  worktreesDir: string;
  emptyHooksDir: string;
}

/** 本机的 Host：本机的平台、本机的 path。 */
export function createLocalHost(o: LocalHostOptions): Host {
  return {
    kind: "local",
    machineId: null,
    platform: process.platform,
    pathApi: path,
    exec: o.exec ?? defaultExec,
    fs: nodeHostFs,
    env: o.env,
    dirs: { tmp: o.tmpDir, worktrees: o.worktreesDir, emptyHooks: o.emptyHooksDir, neutralCwd: () => process.cwd() },
    worktree: null,
  };
}
