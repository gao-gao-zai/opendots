// SPDX-License-Identifier: MIT
// These are local filesystem tests only: no SDK, CLI, network, or model calls.
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, link, rename } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPosixSearchSnapshotForTests, posixSearchSnapshot, parseSearchMounts, verifiedSearchMount } from "../src/local-search-posix.ts";
import type { SearchSnapshotRequest } from "../src/local-search.ts";

const fixtures: string[] = [];

describe("Linux 挂载信息校验（仅字符串，不访问目标）", () => {
  it("接受明确本地卷，拒绝网络、FUSE 与可能隐藏远程底层的 overlay/aufs", () => {
    const line = (type: string) => `10 1 8:1 / / rw - ${type} /dev/sda1 rw,lowerdir=/remote/lower,upperdir=/local/upper`;
    expect(verifiedSearchMount(parseSearchMounts(line("ext4")), "/workspace").id).toBe(10);
    for (const type of ["nfs", "cifs", "fuse.sshfs", "overlay", "aufs"]) expect(() => verifiedSearchMount(parseSearchMounts(line(type)), "/workspace")).toThrow();
  });
  it("拒绝相同卷的 bind 别名和堆叠不明的挂载", () => {
    const root = "10 1 8:1 / / rw - ext4 /dev/sda1 rw";
    expect(() => verifiedSearchMount(parseSearchMounts(`${root}\n11 10 8:1 /secret /workspace rw - ext4 /dev/sda1 rw`), "/workspace")).toThrow();
    expect(() => verifiedSearchMount(parseSearchMounts(`${root}\n11 10 8:2 / /workspace rw - ext4 /dev/sdb1 rw\n12 10 8:3 / /workspace rw - ext4 /dev/sdc1 rw`), "/workspace")).toThrow();
  });
  it("保留 nsfs 特殊根记录并拒绝搜索该挂载，其他挂载仍可验证", () => {
    const root = "10 1 8:1 / / rw - ext4 /dev/sda1 rw";
    const namespace = "11 10 0:4 mnt:[1234] /run/snapd/ns/test.mnt rw - nsfs nsfs rw";
    const mounts = parseSearchMounts(`${root}\n${namespace}`);
    expect(verifiedSearchMount(mounts, "/workspace").id).toBe(10);
    expect(() => verifiedSearchMount(mounts, "/run/snapd/ns/test.mnt")).toThrow();
    expect(() => parseSearchMounts(`${root}\n${namespace.replace(" - nsfs ", " - ext4 ")}`)).toThrow();
    expect(() => parseSearchMounts(`${root}\n${namespace.replace("/run/snapd/ns/test.mnt", "mnt:[1234]")}`)).toThrow();
  });
});
async function fixture(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "opendots-search-posix-"));
  fixtures.push(root);
  return root;
}

function request(root: string, overrides: Partial<SearchSnapshotRequest> = {}): SearchSnapshotRequest {
  return { root, cwd: root, denyRead: [], contents: true, maxDepth: 32, maxEntries: 100, maxFileBytes: 1024, maxTotalBytes: 4096, ...overrides };
}

function escaped(file: string): string {
  return file.replaceAll("\\", "\\134").replaceAll(" ", "\\040").replaceAll("\t", "\\011").replaceAll("\n", "\\012");
}

afterEach(async () => {
  await Promise.all(fixtures.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe.skipIf(process.platform !== "linux")("Linux controlled recursive search snapshot", () => {
  it("recurses through ordinary local files and returns absolute paths and strict UTF-8", async () => {
    const root = await fixture();
    await mkdir(path.join(root, "src", "nested"), { recursive: true });
    await writeFile(path.join(root, "README.md"), "hello\n你好\n");
    await writeFile(path.join(root, "src", "nested", "main.ts"), "export const ok = true;\n");
    await writeFile(path.join(root, "binary.dat"), Buffer.from([0, 97]));
    await writeFile(path.join(root, "invalid.dat"), Buffer.from([0xc0, 0xaf]));
    const result = await posixSearchSnapshot(request(root));
    expect(result.entries).toEqual(expect.arrayContaining([
      { path: path.join(root, "README.md"), directory: false, text: "hello\n你好\n" },
      { path: path.join(root, "src"), directory: true },
      { path: path.join(root, "src", "nested"), directory: true },
      { path: path.join(root, "src", "nested", "main.ts"), directory: false, text: "export const ok = true;\n" },
    ]));
    expect(result.entries.every((entry) => path.isAbsolute(entry.path))).toBe(true);
    expect(result.entries.some((entry) => entry.path.endsWith(".dat"))).toBe(false);
    expect(result.skipped).toBe(2);
    expect(result.truncated).toBe(false);
  });

  it("supports a single file root and name-only snapshots", async () => {
    const root = await fixture();
    const file = path.join(root, "file.txt");
    await writeFile(file, "text");
    expect((await posixSearchSnapshot(request(file, { cwd: root }))).entries).toEqual([{ path: file, directory: false, text: "text" }]);
    expect((await posixSearchSnapshot(request(root, { contents: false }))).entries).toEqual([{ path: file, directory: false }]);
  });

  it("does not open denied search subtrees, and applies an aliased deny entry to its target", async () => {
    const root = await fixture();
    const secret = path.join(root, "secret");
    await mkdir(secret);
    await writeFile(path.join(secret, "key"), "never expose");
    await writeFile(path.join(root, "public.txt"), "public");
    const alias = path.join(root, "denied-alias");
    await symlink(secret, alias);
    const opened: string[] = [];
    const reader = createPosixSearchSnapshotForTests({ beforeOpen: async (file, purpose) => { if (purpose === "search") opened.push(file); } });
    const result = await reader(request(root, { denyRead: [secret, alias] }));
    expect(result.entries).toEqual([{ path: path.join(root, "public.txt"), directory: false, text: "public" }]);
    expect(opened.some((file) => file === secret || file.startsWith(secret + "/"))).toBe(false);
    const aliased = await posixSearchSnapshot(request(root, { denyRead: [alias] }));
    expect(aliased.entries).toEqual(result.entries);
  });

  it("honors private tmp/state exceptions to a denied parent while retaining explicit internal denials", async () => {
    const root = await fixture();
    for (const own of ["tmp", "state"]) {
      const directory = path.join(root, own);
      await mkdir(directory);
      await writeFile(path.join(directory, "visible.txt"), own);
      await writeFile(path.join(directory, "secret.txt"), "hidden");
      const result = await posixSearchSnapshot(request(directory, {
        cwd: root,
        [own === "tmp" ? "tmpDir" : "stateDir"]: directory,
        denyRead: [root, path.join(directory, "secret.txt")],
      }));
      expect(result.entries).toEqual([{ path: path.join(directory, "visible.txt"), directory: false, text: own }]);
    }
  });

  it("skips file/directory symlinks, dangling links, and hardlinks without following their targets", async () => {
    const root = await fixture();
    const outside = await fixture();
    await writeFile(path.join(outside, "remote-looking-secret"), "outside");
    await writeFile(path.join(root, "hard-source"), "hardlink");
    await link(path.join(root, "hard-source"), path.join(root, "hard-alias"));
    await symlink(outside, path.join(root, "linked-directory"));
    await symlink(path.join(outside, "remote-looking-secret"), path.join(root, "linked-file"));
    await symlink("/missing/nowhere", path.join(root, "dangling"));
    const result = await posixSearchSnapshot(request(root));
    expect(result.entries).toEqual([]);
    expect(result.skipped).toBe(5);
    expect((await posixSearchSnapshot(request(path.join(root, "linked-directory"), { cwd: root }))).entries).toEqual([]);
    await expect(posixSearchSnapshot(request(path.join(root, "linked-directory", "remote-looking-secret"), { cwd: root }))).rejects.toThrow();
  });

  it("enforces depth, entry, per-file and total-byte limits", async () => {
    const root = await fixture();
    await mkdir(path.join(root, "nested"));
    await writeFile(path.join(root, "nested", "deep.txt"), "deep");
    await writeFile(path.join(root, "a.txt"), "1234");
    await writeFile(path.join(root, "b.txt"), "5678");
    const shallow = await posixSearchSnapshot(request(root, { maxDepth: 1 }));
    expect(shallow.entries.some((entry) => entry.path.endsWith("deep.txt"))).toBe(false);
    expect(shallow.truncated).toBe(true);
    const one = await posixSearchSnapshot(request(root, { maxEntries: 1 }));
    expect(one.entries.length).toBeLessThanOrEqual(1);
    expect(one.truncated).toBe(true);
    const zero = await posixSearchSnapshot(request(root, { maxEntries: 0 }));
    expect(zero.entries).toEqual([]);
    expect(zero.truncated).toBe(true);
    const smallFile = await posixSearchSnapshot(request(root, { maxFileBytes: 3 }));
    expect(smallFile.entries.filter((entry) => !entry.directory)).toEqual([]);
    expect(smallFile.truncated).toBe(true);
    const smallTotal = await posixSearchSnapshot(request(root, { maxTotalBytes: 4 }));
    expect(smallTotal.entries.reduce((sum, entry) => sum + Buffer.byteLength(entry.text ?? ""), 0)).toBeLessThanOrEqual(4);
    expect(smallTotal.truncated).toBe(true);
  });

  it.each(["nfs", "cifs", "fuse.sshfs", "unknown-fs"])("rejects %s from mountinfo before opening any requested target", async (type) => {
    const root = await fixture();
    const table = (await readFile("/proc/self/mountinfo", "utf8")).replace(/ - \S+ /g, ` - ${type} `);
    const beforeOpen = vi.fn(async () => {});
    const reader = createPosixSearchSnapshotForTests({ readMountInfo: async () => table, beforeOpen });
    await expect(reader(request(root))).rejects.toThrow("无法安全读取");
    expect(beforeOpen).not.toHaveBeenCalled();
  });

  it("rejects malformed mount metadata and bind-root aliases before opening targets", async () => {
    const root = await fixture();
    for (const table of ["garbage", `1 0 0:1 / / rw - overlay overlay rw\n2 1 0:1 /secret ${escaped(root)} rw - overlay overlay rw\n`]) {
      const beforeOpen = vi.fn(async () => {});
      const reader = createPosixSearchSnapshotForTests({ readMountInfo: async () => table, beforeOpen });
      await expect(reader(request(root))).rejects.toThrow();
      expect(beforeOpen).not.toHaveBeenCalled();
    }
  });

  it("skips every nested mount including a local bind mount before opening that name", async () => {
    const root = await fixture();
    const nested = path.join(root, "nested mount");
    await mkdir(nested);
    await writeFile(path.join(nested, "secret"), "hidden");
    await writeFile(path.join(root, "public.txt"), "public");
    const actual = await readFile("/proc/self/mountinfo", "utf8");
    const table = `${actual.trim()}\n2147483000 1 999:321 / ${escaped(nested)} rw - ext4 /dev/test rw\n`;
    const opened: string[] = [];
    const reader = createPosixSearchSnapshotForTests({ readMountInfo: async () => table, beforeOpen: async (file) => { opened.push(file); } });
    const result = await reader(request(root));
    expect(result.entries).toEqual([{ path: path.join(root, "public.txt"), directory: false, text: "public" }]);
    expect(opened.some((file) => file === nested || file.startsWith(nested + "/"))).toBe(false);
    expect(result.skipped).toBe(1);
  });

  it("does not follow a directory replaced by a symlink between enumeration and open", async () => {
    const root = await fixture();
    const outside = await fixture();
    const victim = path.join(root, "victim");
    await mkdir(victim);
    await writeFile(path.join(outside, "secret"), "outside");
    let replaced = false;
    const reader = createPosixSearchSnapshotForTests({ beforeOpen: async (file, purpose) => {
      if (purpose !== "search" || file !== victim || replaced) return;
      replaced = true;
      await rename(victim, path.join(root, "old-victim"));
      await symlink(outside, victim);
    } });
    const result = await reader(request(root));
    expect(replaced).toBe(true);
    expect(result.entries.some((entry) => entry.path.includes("secret") || entry.text === "outside")).toBe(false);
  });

  it("checks a changed mount id after the pin and never accepts forged locality metadata", async () => {
    const root = await fixture();
    const actual = await readFile("/proc/self/mountinfo", "utf8");
    const reader = createPosixSearchSnapshotForTests({ readMountInfo: async () => actual.replace(/^(\d+) /gm, (_, id: string) => `${Number(id) + 1_000_000} `) });
    await expect(reader(request(root))).rejects.toThrow("无法安全读取");
  });

  it("rechecks mount metadata after pinning when a remote mount appears during open", async () => {
    const root = await fixture();
    const victim = path.join(root, "victim.txt");
    await writeFile(victim, "must not read");
    const actual = await readFile("/proc/self/mountinfo", "utf8");
    let appeared = false;
    const reader = createPosixSearchSnapshotForTests({
      readMountInfo: async () => appeared ? `${actual.trim()}\n2147483000 1 999:321 / ${escaped(victim)} rw - nfs server:/share rw\n` : actual,
      beforeOpen: async (file) => { if (file === victim) appeared = true; },
    });
    const result = await reader(request(root));
    expect(appeared).toBe(true);
    expect(result.entries).toEqual([]);
    expect(result.skipped).toBe(1);
  });

  it("rejects raw parent traversal and cancellation without opening search paths", async () => {
    const root = await fixture();
    const beforeOpen = vi.fn(async () => {});
    const reader = createPosixSearchSnapshotForTests({ beforeOpen });
    await expect(reader(request(root, { root: `${root}/link/../secret` }))).rejects.toThrow();
    const controller = new AbortController();
    controller.abort(new Error("cancelled test"));
    await expect(reader(request(root), controller.signal)).rejects.toThrow("cancelled test");
    expect(beforeOpen).not.toHaveBeenCalled();
  });
});

it.skipIf(process.platform === "linux")("fails clearly on platforms without the Linux descriptor backend", async () => {
  await expect(posixSearchSnapshot(request("/unused"))).rejects.toThrow("需要 Linux");
});
