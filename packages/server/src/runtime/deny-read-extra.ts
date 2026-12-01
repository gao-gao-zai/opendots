// SPDX-License-Identifier: GPL-3.0-or-later
// 拒绝读取清单的两处补充（m7-spec 8.4），本机（runtime/env.ts）和服务器（remote/agent-env.ts）共用，纯函数，只用 path.posix：
//
// 1. 控制套接字：联网的沙箱放开了 AF_UNIX（断网的连 AF_UNIX 都建不了，EPERM），沙箱里的命令能经 systemd、D-Bus、Docker 这些
//    以沙箱外身份干活的服务的套接字，让它们在沙箱外跑命令（`systemd-run --pipe cat <拒绝读取的文件>`），拒绝读取整个失效。
//    把常见的控制套接字（和放套接字的目录）加进拒绝读取：拒绝的套接字换成权限 000 的空文件，connect 就连不上了。
//    只覆盖这里列的；抽象套接字（不在文件系统上，比如 X11 的 @/tmp/.X11-unix/X0）、别的服务自己放的套接字挡不住，是剩余风险。
// 2. 符号链接：bubblewrap 挂不上符号链接（"Can't mount tmpfs on /newroot/..."、"Can't create file at ..."），清单里有一条
//    是符号链接（或者路径上有符号链接，比如 /var/run -> /run）的，所有沙箱命令都起不来，沙箱探测也判成"没有沙箱"。
//    存在的条目换成真实路径（由文件系统所在的那一边解析：本机 realpathSync，服务器上助手的 fs.realpathBatch）；
//    不存在的（含悬空的符号链接）照旧，bubblewrap 对它们不挂东西。真实路径是 `/`、或者等于、包含要保护的目录（home、数据目录、
//    实例目录）的，拒绝了 Agent 就没法干活，这一条去掉并记警告。
import * as posix from "node:path/posix";

/** 固定位置的控制套接字（文件）。 */
export const CONTROL_SOCKET_FILES: readonly string[] = [
  // D-Bus 系统总线：systemd-run、busctl 经它让 PID 1 起服务
  "/run/dbus/system_bus_socket",
  "/var/run/dbus/system_bus_socket",
  // systemd 的私有套接字（root 的 systemd-run、systemctl 直接连它）
  "/run/systemd/private",
  // 容器引擎：能连上就能起特权容器
  "/run/docker.sock",
  "/var/run/docker.sock",
  "/run/containerd/containerd.sock",
  "/run/podman/podman.sock",
  "/var/run/podman/podman.sock",
  "/var/snap/lxd/common/lxd/unix.socket",
  "/var/lib/incus/unix.socket",
  // snapd：能装、能跑 snap
  "/run/snapd.socket",
  "/run/snapd-snap.socket",
];

/** 放控制套接字的目录（整个拒绝）。 */
export const CONTROL_SOCKET_DIRS: readonly string[] = [
  // libvirt（libvirt 组的成员能起虚拟机）
  "/run/libvirt",
  // X11 的文件套接字（能往你桌面上的终端打字）；抽象套接字那一份挡不住
  "/tmp/.X11-unix",
];

/**
 * 用户自己的运行目录（XDG_RUNTIME_DIR）：用户的 systemd、D-Bus 会话总线、rootless 的 podman、docker、gpg-agent、keyring 的 ssh 代理都在这里。
 * 沙箱里的命令本来就拿不到 XDG_RUNTIME_DIR（环境变量只继承 core 那几个），整个拒绝。root 能连别的用户的，整个 /run/user 拒绝。
 */
export function userRuntimeDenyDir(uid: number | null): string | null {
  if (uid === null || !Number.isSafeInteger(uid) || uid < 0) return null;
  return uid === 0 ? "/run/user" : `/run/user/${uid}`;
}

/** 候选里是目录的（整个拒绝）：CONTROL_SOCKET_DIRS、用户的运行目录、`/tmp/ssh-*`。别的是套接字文件。 */
export function isControlSocketDir(p: string, uid: number | null): boolean {
  return CONTROL_SOCKET_DIRS.includes(p) || p === userRuntimeDenyDir(uid) || /^\/tmp\/ssh-[^/]+$/.test(p);
}

/** 列出来的一项（本机的 Dirent、服务器 fs.list 的一项都换成这个）。socket：是套接字（服务器的 fs.list 报 "other"）。 */
export interface ListedEntry {
  name: string;
  dir: boolean;
  socket: boolean;
}

/**
 * 控制套接字的候选（m7-spec 8.4）：固定的几个、用户的运行目录，加现列出来的：
 * - `/run/systemd/io.systemd.*` 的 varlink 套接字（sysext 之类能改系统；整个 /run/systemd 不能拒，/etc/resolv.conf 链到它下面）；
 * - `/tmp/ssh-*` 目录（ssh-agent 的套接字，连上能用你的 SSH 密钥）。
 * 列不出来的传 null。路径都是绝对的 posix 路径；存不存在由调用方核对（不存在的不加，清单短一点）。
 */
export function controlSocketCandidates(uid: number | null, listed: { runSystemd: readonly ListedEntry[] | null; tmp: readonly ListedEntry[] | null }): string[] {
  const user = userRuntimeDenyDir(uid);
  return [
    ...CONTROL_SOCKET_FILES,
    ...CONTROL_SOCKET_DIRS,
    ...(user ? [user] : []),
    ...(listed.runSystemd ?? []).filter((e) => e.socket && e.name.startsWith("io.systemd.")).map((e) => posix.join("/run/systemd", e.name)).sort(),
    ...(listed.tmp ?? []).filter((e) => e.dir && e.name.startsWith("ssh-")).map((e) => posix.join("/tmp", e.name)).sort(),
  ];
}

/** a 是 b 本身或者 b 的上级目录（posix）。 */
export function coversPosix(a: string, b: string): boolean {
  const rel = posix.relative(posix.normalize(a), posix.normalize(b));
  return rel === "" || (rel !== ".." && !rel.startsWith("../") && !posix.isAbsolute(rel));
}

export interface ResolveDenyReadInput {
  /** 拒绝读取清单（posix 绝对路径），顺序照旧。 */
  paths: readonly string[];
  /** 和 paths 一一对应的真实路径；不存在、解析不了为 null。 */
  real: readonly (string | null)[];
  /** 只在存在时才加的（控制套接字的候选）：解析不了就去掉。 */
  optional?: ReadonlySet<string>;
  /** 解析后的真实路径不许等于、包含的目录（home、数据目录、实例目录）。`/` 总是不许。 */
  protect: readonly string[];
}

export interface ResolveDenyReadResult {
  paths: string[];
  /** 解析后盖住了要保护的目录、去掉的条目（调用方记警告）。 */
  skipped: { path: string; real: string }[];
}

/** 把清单里的符号链接换成真实路径（见文件开头第 2 条），去重，保留原来的顺序。 */
export function resolveDenyRead(i: ResolveDenyReadInput): ResolveDenyReadResult {
  if (i.real.length !== i.paths.length) throw new Error(`真实路径的条数不对：要 ${i.paths.length} 条，给了 ${i.real.length} 条`);
  const out: string[] = [];
  const skipped: { path: string; real: string }[] = [];
  const seen = new Set<string>();
  i.paths.forEach((p, n) => {
    const real = i.real[n] ?? null;
    let use = p;
    if (real === null) {
      if (i.optional?.has(p)) return;
    } else if (real !== p || i.optional?.has(p)) {
      // 换了位置的（符号链接）和新加的控制套接字才核对；清单里原来就有、没换位置的照旧（和改之前一样）
      if (real === "/" || i.protect.some((d) => coversPosix(real, d))) {
        skipped.push({ path: p, real });
        return;
      }
      use = real;
    }
    if (seen.has(use)) return;
    seen.add(use);
    out.push(use);
  });
  return { paths: out, skipped };
}
