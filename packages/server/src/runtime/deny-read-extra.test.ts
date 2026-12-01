// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolvePaths } from "./basics.ts";
import { CONTROL_SOCKET_FILES, controlSocketCandidates, coversPosix, isControlSocketDir, resolveDenyRead, userRuntimeDenyDir } from "./deny-read-extra.ts";
import { denyReadEntries, denyReadFilesToCreate, denyReadPaths } from "./env.ts";

describe("控制套接字的候选（m7-spec 8.4：联网的沙箱放开了 AF_UNIX）", () => {
  it("固定的几个、用户的运行目录、现列出来的 io.systemd.* 套接字和 /tmp/ssh-* 目录", () => {
    const c = controlSocketCandidates(1000, {
      runSystemd: [
        { name: "private", dir: false, socket: true },
        { name: "io.systemd.sysext", dir: false, socket: true },
        { name: "io.systemd.notasocket", dir: false, socket: false },
        { name: "resolve", dir: true, socket: false },
      ],
      tmp: [
        { name: "ssh-AbC", dir: true, socket: false },
        { name: "ssh-file", dir: false, socket: false },
        { name: ".X11-unix", dir: true, socket: false },
      ],
    });
    for (const p of ["/run/dbus/system_bus_socket", "/run/systemd/private", "/run/docker.sock", "/var/run/docker.sock", "/run/containerd/containerd.sock", "/run/user/1000", "/tmp/.X11-unix"]) expect(c).toContain(p);
    expect(c).toContain("/run/systemd/io.systemd.sysext");
    expect(c).not.toContain("/run/systemd/io.systemd.notasocket");
    expect(c).toContain("/tmp/ssh-AbC");
    expect(c).not.toContain("/tmp/ssh-file");
    // 整个 /run/systemd 不拒绝：/etc/resolv.conf 链到 /run/systemd/resolve 下面
    expect(c).not.toContain("/run/systemd");
    expect(c).not.toContain("/run/systemd/resolve");
    expect(controlSocketCandidates(null, { runSystemd: null, tmp: null })).toEqual([...CONTROL_SOCKET_FILES, "/run/libvirt", "/tmp/.X11-unix"]);
  });

  it("root 连得上别的用户的运行目录：整个 /run/user；uid 不对不加", () => {
    expect(userRuntimeDenyDir(0)).toBe("/run/user");
    expect(userRuntimeDenyDir(1001)).toBe("/run/user/1001");
    expect(userRuntimeDenyDir(null)).toBeNull();
    expect(userRuntimeDenyDir(-1)).toBeNull();
    expect(isControlSocketDir("/run/user/5", 5)).toBe(true);
    expect(isControlSocketDir("/tmp/ssh-x", 5)).toBe(true);
    expect(isControlSocketDir("/run/docker.sock", 5)).toBe(false);
  });
});

describe("拒绝读取里的符号链接换成真实路径（bubblewrap 挂不上符号链接）", () => {
  it("存在的换成真实路径，悬空的、不存在的照旧，去重，顺序不变", () => {
    const r = resolveDenyRead({
      paths: ["/h/.ssh", "/h/.aws", "/h/.gnupg", "/var/run/docker.sock", "/run/docker.sock", "/h/.npmrc"],
      real: ["/h/dotfiles/ssh", null, "/h/.gnupg", "/run/docker.sock", "/run/docker.sock", "/h/dotfiles/npmrc"],
      protect: ["/h", "/data"],
    });
    expect(r).toEqual({ paths: ["/h/dotfiles/ssh", "/h/.aws", "/h/.gnupg", "/run/docker.sock", "/h/dotfiles/npmrc"], skipped: [] });
  });

  it("可选的（控制套接字）不存在就去掉；真实路径是 / 或者盖住 home、数据目录的去掉并报出来", () => {
    const r = resolveDenyRead({
      paths: ["/run/podman/podman.sock", "/h/.config/gh", "/h/.aws", "/h/.azure", "/run/user/1000", "/h/.kube/config"],
      real: [null, "/", "/h", "/opt", "/data/x", "/data/y"],
      optional: new Set(["/run/podman/podman.sock", "/run/user/1000"]),
      protect: ["/h", "/data/x"],
    });
    expect(r.paths).toEqual(["/opt", "/data/y"]);
    expect(r.skipped).toEqual([
      { path: "/h/.config/gh", real: "/" },
      { path: "/h/.aws", real: "/h" },
      { path: "/run/user/1000", real: "/data/x" },
    ]);
  });

  it("没换位置的原有条目不核对（和改之前一样）；条数对不上抛错", () => {
    expect(resolveDenyRead({ paths: ["/data"], real: ["/data"], protect: ["/data"] }).paths).toEqual(["/data"]);
    expect(() => resolveDenyRead({ paths: ["/a"], real: [], protect: [] })).toThrow();
    expect(coversPosix("/a", "/a/..b")).toBe(true);
    expect(coversPosix("/a/b", "/a")).toBe(false);
    expect(coversPosix("/", "/x")).toBe(true);
  });
});

describe("本机 Linux 的拒绝读取清单（runtime/env.ts）", () => {
  let dir: string;
  beforeEach(() => (dir = mkdtempSync(join(tmpdir(), "od-deny-extra-"))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("真文件系统：~/.ssh 是指到 dotfiles 的符号链接时拒绝真实位置；悬空的照旧；指到 home 的去掉并记警告", () => {
    const home = join(dir, "home");
    mkdirSync(join(home, "dotfiles", "ssh"), { recursive: true });
    mkdirSync(join(home, ".config"), { recursive: true });
    symlinkSync(join(home, "dotfiles", "ssh"), join(home, ".ssh"));
    symlinkSync(join(home, "dotfiles", "nowhere"), join(home, ".aws"));
    symlinkSync(home, join(home, ".config", "gh"));
    const warns: unknown[] = [];
    const input = { paths: resolvePaths(join(dir, "data"), join(dir, "keys", "master.key")), home, codexHome: null, platform: "linux" as const, uid: 4242, warn: (_m: string, meta?: unknown) => void warns.push(meta) };
    const list = denyReadPaths(input);
    expect(list).toContain(join(home, "dotfiles", "ssh"));
    expect(list).not.toContain(join(home, ".ssh"));
    expect(list).toContain(join(home, ".aws"));
    expect(list).not.toContain(join(home, ".config", "gh"));
    expect(list).not.toContain(home);
    expect(warns).toEqual([{ path: join(home, ".config", "gh"), real: home }]);
    expect(denyReadEntries(input)).toContainEqual({ path: join(home, "dotfiles", "ssh"), kind: "dir" });
  });

  it("控制套接字只加存在的，换成真实路径；套接字不进要先建的文件；别的系统上不加", () => {
    const paths = resolvePaths("/data", "/keys/master.key");
    const exists = new Map<string, string>([
      ["/run/dbus/system_bus_socket", "/run/dbus/system_bus_socket"],
      ["/var/run/dbus/system_bus_socket", "/run/dbus/system_bus_socket"],
      ["/run/systemd/private", "/run/systemd/private"],
      ["/run/user/1000", "/run/user/1000"],
      ["/run/systemd/io.systemd.sysext", "/run/systemd/io.systemd.sysext"],
    ]);
    const input = {
      paths,
      home: "/home/me",
      codexHome: null,
      platform: "linux" as const,
      uid: 1000,
      realpath: (p: string) => exists.get(p) ?? null,
      listDir: (d: string) => (d === "/run/systemd" ? [{ name: "io.systemd.sysext", dir: false, socket: true }] : null),
    };
    const entries = denyReadEntries(input);
    const sockets = entries.filter((e) => e.path.startsWith("/run/"));
    expect(sockets).toEqual([
      { path: "/run/dbus/system_bus_socket", kind: "file" },
      { path: "/run/systemd/private", kind: "file" },
      { path: "/run/user/1000", kind: "dir" },
      { path: "/run/systemd/io.systemd.sysext", kind: "file" },
    ]);
    expect(entries.map((e) => e.path)).not.toContain("/run/docker.sock");
    // 原有的凭据条目不存在也照旧列着
    expect(entries.map((e) => e.path)).toContain("/home/me/.ssh");
    expect(denyReadFilesToCreate(input).map((f) => f.path).filter((p) => p.startsWith("/run/"))).toEqual([]);
    expect(denyReadPaths({ ...input, platform: "darwin" })).not.toContain("/run/dbus/system_bus_socket");
  });
});
