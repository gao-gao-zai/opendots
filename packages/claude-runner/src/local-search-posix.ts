// SPDX-License-Identifier: MIT
import { constants, type Stats } from "node:fs";
import { open, opendir, readFile, readlink, type FileHandle } from "node:fs/promises";
import path from "node:path";
import type { SearchSnapshot, SearchSnapshotRequest } from "./local-search.ts";

// Linux O_PATH pins a name without opening a device, FIFO, or file for I/O. Node
// does not expose this Linux flag in fs.constants. It is deliberately never used
// on other operating systems.
const O_PATH = 0x200000;
const LOCAL_FILESYSTEMS = new Set([
  "ext2", "ext3", "ext4", "xfs", "btrfs", "f2fs", "jfs", "reiserfs", "nilfs2", "bcachefs",
  // Layered filesystems can hide remote lower layers; their locality is not established here.
  "tmpfs", "ramfs", "zfs", "ufs", "vfat", "msdos", "exfat", "ntfs3",
  "iso9660", "udf", "squashfs", "erofs", "cramfs", "romfs",
]);
const UNSUPPORTED = "当前平台不支持安全的离线递归搜索：需要 Linux /proc、O_PATH 和 O_NOFOLLOW；不会回退到原生 CLI";
const UNSAFE = "无法安全读取本地搜索路径（链接、挂载、禁读路径或路径已发生变化）";

interface Mount {
  id: number;
  device: string;
  root: string;
  point: string;
  type: string;
}

/** Test seam for deterministic mount/rename races; production uses kernel metadata. */
export interface PosixSearchTestHooks {
  readMountInfo?: () => Promise<string>;
  beforeOpen?: (absolutePath: string, purpose: "search" | "policy") => Promise<void>;
}

function within(file: string, directory: string): boolean {
  return file === directory || file.startsWith(directory === "/" ? "/" : `${directory}/`);
}

function absolute(file: string, cwd: string): string {
  if (!file || file.includes("\0") || file.length > 4096 || file.startsWith("//") || file.startsWith("\\\\") || file.split("/").includes("..")) throw new Error(UNSAFE);
  return path.posix.resolve(cwd, file);
}

function mountPath(raw: string): string {
  if (/\\(?![0-7]{3})/.test(raw)) throw new Error(UNSAFE);
  const decoded = raw.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(Number.parseInt(octal, 8)));
  if (!decoded.startsWith("/") || decoded.includes("\0") || path.posix.normalize(decoded) !== decoded) throw new Error(UNSAFE);
  return decoded;
}

export function parseSearchMounts(text: string): Mount[] {
  const result: Mount[] = [];
  for (const line of text.trim().split("\n")) {
    const separator = line.indexOf(" - ");
    if (separator < 0) throw new Error(UNSAFE);
    const left = line.slice(0, separator).split(" ");
    const right = line.slice(separator + 3).split(" ");
    const id = Number(left[0]);
    if (left.length < 6 || right.length < 3 || !Number.isSafeInteger(id) || id < 1 || !/^\d+:\d+$/.test(left[2]!)) throw new Error(UNSAFE);
    const type = right[0]!;
    const rawRoot = left[3]!;
    // nsfs reports namespace roots such as mnt:[1234]. Keep these mounts in the
    // table for boundary checks; verifiedSearchMount still refuses the filesystem.
    const root = type === "nsfs" && /^[a-z_]+:\[\d+\]$/.test(rawRoot) ? rawRoot : mountPath(rawRoot);
    result.push({ id, device: left[2]!, root, point: mountPath(left[4]!), type });
  }
  if (!result.some((entry) => entry.point === "/")) throw new Error(UNSAFE);
  return result;
}

export function verifiedSearchMount(table: Mount[], file: string): Mount {
  const containing = table.filter((entry) => within(file, entry.point)).sort((a, b) => b.point.length - a.point.length);
  const mount = containing[0];
  // Unknown/FUSE/network filesystems and sub-tree mounts are refused before any
  // target metadata lookup. Duplicate filesystem roots also cover whole-root
  // bind aliases; ambiguous stacked mounts fail closed.
  if (!mount || !LOCAL_FILESYSTEMS.has(mount.type) || mount.root !== "/"
    || containing.some((entry) => entry.id !== mount.id && entry.point === mount.point)
    || (mount.point !== "/" && table.some((entry) => entry.id !== mount.id && entry.device === mount.device && entry.root === mount.root))) throw new Error(UNSAFE);
  return mount;
}

function limit(value: number, maximum: number): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("本地搜索上限必须是非负安全整数");
  return Math.min(value, maximum);
}

function fdPath(handle: FileHandle): string {
  return `/proc/self/fd/${handle.fd}`;
}

function unchanged(before: Stats, after: Stats): boolean {
  return before.dev === after.dev && before.ino === after.ino && before.size === after.size
    && before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs && after.nlink === 1 && after.isFile();
}

async function snapshot(request: SearchSnapshotRequest, signal: AbortSignal | undefined, hooks: PosixSearchTestHooks): Promise<SearchSnapshot> {
  if (process.platform !== "linux" || !constants.O_NOFOLLOW || !constants.O_DIRECTORY) throw new Error(UNSUPPORTED);
  signal?.throwIfAborted();
  if (!path.posix.isAbsolute(request.cwd)) throw new Error(UNSAFE);
  const cwd = absolute(request.cwd, "/");
  const root = absolute(request.root, cwd);
  const denied = request.denyRead.filter(Boolean).map((file) => absolute(file, cwd));
  const own = [request.tmpDir, request.stateDir].filter((file): file is string => !!file).map((file) => absolute(file, cwd));
  if (![cwd, ...own].some((directory) => within(root, directory))) throw new Error("离线搜索只允许工作目录、私有临时目录或当前智能体状态目录");
  const isDenied = (file: string): boolean => within(file, "/proc") || denied.some((directory) => within(file, directory)
    && !own.some((allowed) => directory !== allowed && within(allowed, directory) && within(file, allowed)));
  if (isDenied(root)) throw new Error(UNSAFE);
  const maxEntries = limit(request.maxEntries, 100_000);
  const maxFileBytes = limit(request.maxFileBytes, 8 * 1024 * 1024);
  const maxTotalBytes = limit(request.maxTotalBytes, 64 * 1024 * 1024);
  const maxDepth = limit(request.maxDepth ?? 32, 64);
  const result: SearchSnapshot = { entries: [], truncated: false, skipped: 0 };
  let inspected = 0;
  let bytesRead = 0;
  const readMountInfo = hooks.readMountInfo ?? (() => readFile("/proc/self/mountinfo", "utf8"));
  const readMounts = async (): Promise<Mount[]> => {
    signal?.throwIfAborted();
    const table = parseSearchMounts(await readMountInfo());
    signal?.throwIfAborted();
    return table;
  };
  // No statfs/realpath/lstat of the requested path precedes this locality test.
  const initialMount = verifiedSearchMount(await readMounts(), root);

  const verify = async (handle: FileHandle, expected: string, nested: boolean, ancestry = false): Promise<void> => {
    signal?.throwIfAborted();
    if (!ancestry && isDenied(expected)) throw new Error(UNSAFE);
    const table = await readMounts();
    const mount = verifiedSearchMount(table, expected);
    if (nested && mount.id !== initialMount.id) throw new Error(UNSAFE);
    const info = await readFile(`/proc/self/fdinfo/${handle.fd}`, "utf8");
    const id = /^mnt_id:\s*(\d+)\s*$/m.exec(info)?.[1];
    if (Number(id) !== mount.id) throw new Error(UNSAFE);
    // readlink reads proc metadata, never follows the target. Requiring the exact
    // name rejects renamed/deleted ancestors and aliasing before data is read.
    const canonical = await readlink(fdPath(handle));
    if (canonical !== expected || (!ancestry && isDenied(canonical))) throw new Error(UNSAFE);
    signal?.throwIfAborted();
  };

  const pin = async (expected: string, parent: FileHandle | undefined, name: string, nested: boolean, ancestry = false, policy = false): Promise<FileHandle> => {
    signal?.throwIfAborted();
    if ((!ancestry && isDenied(expected)) || (parent && (!name || name === "." || name === ".." || name.includes("/") || name.includes("\0")))) throw new Error(UNSAFE);
    const mount = verifiedSearchMount(await readMounts(), expected);
    if (nested && mount.id !== initialMount.id) throw new Error(UNSAFE);
    await hooks.beforeOpen?.(expected, policy ? "policy" : "search");
    signal?.throwIfAborted();
    const handle = await open(parent ? `${fdPath(parent)}/${name}` : "/", O_PATH | constants.O_NOFOLLOW | (!parent ? constants.O_DIRECTORY : 0));
    try {
      await verify(handle, expected, nested, ancestry);
      return handle;
    } catch (error) {
      await handle.close();
      throw error;
    }
  };

  // A deny entry may itself be an alias. Resolve policy names using metadata
  // pins and readlink only; never use realpath, enumerate a denied directory,
  // open its file contents, or follow an unchecked mount. Missing suffixes keep
  // their lexical denial. Unsafe policy aliases conservatively stop the search.
  const resolvePolicy = async (file: string): Promise<string> => {
    let candidate = file;
    for (let links = 0; links <= 32; links++) {
      if (within(candidate, "/proc")) return candidate;
      const handles: FileHandle[] = [];
      try {
        let parent = await pin("/", undefined, "", false, true, true);
        handles.push(parent);
        let expected = "/";
        const parts = candidate.split("/").filter(Boolean);
        let restart = false;
        for (let index = 0; index < parts.length; index++) {
          const name = parts[index]!;
          expected = path.posix.join(expected, name);
          let handle: FileHandle;
          try { handle = await pin(expected, parent, name, false, true, true); } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return candidate;
            throw error;
          }
          handles.push(handle);
          const metadata = await handle.stat();
          if (metadata.isSymbolicLink()) {
            const target = await readlink(`${fdPath(parent)}/${name}`);
            await verify(handle, expected, false, true);
            await verify(parent, path.posix.dirname(expected), false, true);
            if (!target || target.includes("\0") || target.startsWith("//") || target.startsWith("\\\\")) throw new Error(UNSAFE);
            candidate = path.posix.resolve(path.posix.dirname(expected), target, ...parts.slice(index + 1));
            restart = true;
            break;
          }
          if (index < parts.length - 1 && !metadata.isDirectory()) throw new Error(UNSAFE);
          parent = handle;
        }
        if (!restart) return candidate;
      } finally {
        for (const handle of handles.reverse()) await handle.close();
      }
    }
    throw new Error(UNSAFE);
  };

  for (const directory of denied.slice()) {
    const canonical = await resolvePolicy(directory);
    if (canonical !== directory) denied.push(canonical);
  }
  if (isDenied(root)) throw new Error(UNSAFE);

  const readText = async (pinned: FileHandle, expected: string): Promise<string | undefined> => {
    await verify(pinned, expected, true);
    const before = await pinned.stat();
    if (!before.isFile() || before.nlink !== 1) throw new Error(UNSAFE);
    if (before.size > maxFileBytes || before.size > maxTotalBytes - bytesRead) {
      result.truncated = true;
      return undefined;
    }
    // This intentional proc magic-link follows an already verified O_PATH fd,
    // not a pathname from the tree. O_NONBLOCK is additional defense against a
    // special inode; O_PATH/fstat above means such an inode is never reopened.
    const handle = await open(fdPath(pinned), constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const opened = await handle.stat();
      if (!unchanged(before, opened)) throw new Error(UNSAFE);
      const chunks: Buffer[] = [];
      let position = 0;
      while (position < before.size) {
        await verify(pinned, expected, true);
        const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, before.size - position));
        const read = await handle.read(buffer, 0, buffer.length, position);
        bytesRead += read.bytesRead;
        signal?.throwIfAborted();
        if (!read.bytesRead) throw new Error(UNSAFE);
        chunks.push(buffer.subarray(0, read.bytesRead));
        position += read.bytesRead;
      }
      await verify(pinned, expected, true);
      if (!unchanged(before, await handle.stat())) throw new Error(UNSAFE);
      const contents = Buffer.concat(chunks, position);
      if (contents.includes(0)) return undefined;
      try { return new TextDecoder("utf-8", { fatal: true }).decode(contents); } catch { return undefined; }
    } finally {
      await handle.close();
    }
  };

  const record = async (handle: FileHandle, expected: string, depth: number): Promise<void> => {
    await verify(handle, expected, true);
    const metadata = await handle.stat();
    if (metadata.isDirectory()) {
      if (depth > 0) result.entries.push({ path: expected, directory: true });
      if (depth >= maxDepth) { result.truncated = true; return; }
      // Keep both the metadata pin and an O_DIRECTORY|O_NOFOLLOW fd alive while
      // traversing. The final '.' makes NOFOLLOW compatible with trusted proc fd.
      const directoryHandle = await open(`${fdPath(handle)}/.`, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try {
        await verify(directoryHandle, expected, true);
        const directory = await opendir(`${fdPath(directoryHandle)}/.`, { encoding: "utf8", bufferSize: 32 });
        try {
          for await (const entry of directory) {
            signal?.throwIfAborted();
            await verify(directoryHandle, expected, true);
            if (inspected >= maxEntries) { result.truncated = true; break; }
            inspected++;
            const child = path.posix.join(expected, entry.name);
            if (isDenied(child)) { result.skipped++; continue; }
            let pinned: FileHandle | undefined;
            const previousEntries = result.entries.length;
            try {
              pinned = await pin(child, directoryHandle, entry.name, true);
              await record(pinned, child, depth + 1);
            } catch {
              signal?.throwIfAborted();
              // A later rename/check failure invalidates any partial subtree.
              result.entries.length = previousEntries;
              result.skipped++;
            } finally {
              await pinned?.close();
            }
          }
        } finally {
          await directory.close().catch((error: NodeJS.ErrnoException) => { if (error.code !== "ERR_DIR_CLOSED") throw error; });
        }
      } finally {
        await directoryHandle.close();
      }
    } else if (metadata.isFile() && metadata.nlink === 1) {
      if (depth === 0) {
        if (inspected >= maxEntries) { result.truncated = true; return; }
        inspected++;
      }
      const text = request.contents ? await readText(handle, expected) : undefined;
      if (request.contents && text === undefined) { result.skipped++; return; }
      await verify(handle, expected, true);
      result.entries.push({ path: expected, directory: false, ...(text === undefined ? {} : { text }) });
    } else {
      result.skipped++;
    }
  };

  const ancestry: FileHandle[] = [];
  try {
    let handle = await pin("/", undefined, "", false, true);
    ancestry.push(handle);
    let expected = "/";
    const parts = root.split("/").filter(Boolean);
    for (let index = 0; index < parts.length; index++) {
      expected = path.posix.join(expected, parts[index]!);
      handle = await pin(expected, handle, parts[index]!, false, true);
      ancestry.push(handle);
      const metadata = await handle.stat();
      if (index < parts.length - 1 && !metadata.isDirectory()) throw new Error(UNSAFE);
    }
    await record(handle, root, 0);
    signal?.throwIfAborted();
    return result;
  } finally {
    for (const handle of ancestry.reverse()) await handle.close();
  }
}

/** Controlled Linux I/O only; no CLI, model, network helper, or unsafe fallback. */
export async function posixSearchSnapshot(request: SearchSnapshotRequest, signal?: AbortSignal): Promise<SearchSnapshot> {
  return snapshot(request, signal, {});
}

export function createPosixSearchSnapshotForTests(hooks: PosixSearchTestHooks): (request: SearchSnapshotRequest, signal?: AbortSignal) => Promise<SearchSnapshot> {
  return (request, signal) => snapshot(request, signal, hooks);
}
