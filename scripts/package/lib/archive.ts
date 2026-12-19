// SPDX-License-Identifier: GPL-3.0-or-later
// 解压和打包（m6-spec 2.2、2.3、3.2 第 8 步）。Linux 上调系统的 unzip、zip、tar；Windows 上（build-windows.ps1 的退路）
// 调系统自带的 tar.exe（bsdtar，Windows 10 1803 起自带，能读写 zip）。
// 文件时间统一成 commit 时间、顺序按名字排，同一个 commit 打两次得到一样的包，便于比对。
import { lstat, lutimes, mkdir, readdir, rename, rm, rmdir, utimes } from "node:fs/promises";
import { join } from "node:path";
import { run } from "./exec.ts";

/**
 * Windows 自带的 bsdtar：写全路径，免得 PATH 里先找到 Git for Windows 带的 GNU tar（它不认 zip，也不认 C: 路径）。
 */
function windowsTar(): string {
  return join(process.env.SystemRoot ?? process.env.SYSTEMROOT ?? "C:\\Windows", "System32", "tar.exe");
}

/**
 * 解开官方 Node 包或本次 Git 导出的源码包并去掉顶层目录（m6-checks F5）：解到 <dest>.x/，要求里面只有一个叫 expectedTop 的目录，把它改名成 dest。
 * dest 必须还不存在。
 */
export async function extractStripTop(archive: string, dest: string, expectedTop: string): Promise<void> {
  const tmp = `${dest}.x`;
  await rm(tmp, { recursive: true, force: true });
  await mkdir(tmp, { recursive: true });
  if (archive.endsWith(".zip")) {
    if (process.platform === "win32") await run(windowsTar(), ["-xf", archive, "-C", tmp]);
    else await run("unzip", ["-q", archive, "-d", tmp]);
  } else if (archive.endsWith(".tar.xz")) {
    await run("tar", ["-xJf", archive, "-C", tmp]);
  } else if (archive.endsWith(".tar.gz")) {
    await run(process.platform === "win32" ? windowsTar() : "tar", ["-xzf", archive, "-C", tmp]);
  } else {
    throw new Error(`不认识的压缩包：${archive}`);
  }
  const top = await readdir(tmp);
  if (top.length !== 1 || top[0] !== expectedTop) throw new Error(`${archive} 的顶层不是只有 ${expectedTop}/：${top.join(", ")}`);
  await rename(join(tmp, expectedTop), dest);
  await rmdir(tmp);
}

/** 目录下所有条目（相对 root，正斜杠，目录结尾带 /），按名字排序。 */
export async function listTree(root: string, prefix = ""): Promise<string[]> {
  const out: string[] = [];
  const names = (await readdir(join(root, prefix))).sort();
  for (const name of names) {
    const rel = prefix === "" ? name : `${prefix}/${name}`;
    const st = await lstat(join(root, rel));
    if (st.isDirectory()) {
      out.push(`${rel}/`);
      out.push(...(await listTree(root, rel)));
    } else {
      out.push(rel);
    }
  }
  return out;
}

/** 把整个目录（含它自己）的修改时间设成 epochSeconds。符号链接改链接本身。 */
export async function setTreeMtime(dir: string, epochSeconds: number): Promise<void> {
  for (const rel of await listTree(dir)) {
    const p = join(dir, rel);
    const st = await lstat(p);
    if (st.isSymbolicLink()) await lutimes(p, epochSeconds, epochSeconds);
    else await utimes(p, epochSeconds, epochSeconds);
  }
  await utimes(dir, epochSeconds, epochSeconds);
}

/** 把 <parent>/<top>/ 打成 zip，zip 里的顶层目录是 top/。 */
export async function makeZip(parent: string, top: string, out: string, epochSeconds: number): Promise<void> {
  await rm(out, { force: true });
  await setTreeMtime(join(parent, top), epochSeconds);
  if (process.platform === "win32") {
    await run(windowsTar(), ["-a", "-c", "-f", out, "-C", parent, top]);
    return;
  }
  // -X：不存 uid/gid 和 Unix 时间的扩展字段；TZ=UTC：DOS 时间按 UTC 写，和构建机的时区无关；-@：按给定的顺序（已排序）。
  const list = [`${top}/`, ...(await listTree(join(parent, top))).map((r) => `${top}/${r}`)].join("\n");
  await run("zip", ["-X", "-q", "-9", "-@", out], { cwd: parent, input: `${list}\n`, env: { ...process.env, TZ: "UTC" } });
}

/** 把 <parent>/<top>/ 打成 tar.gz（GNU tar：按名字排序、时间统一、属主 0、gzip 不写文件名和时间）。 */
export async function makeTarGz(parent: string, top: string, out: string, epochSeconds: number): Promise<void> {
  if (process.platform === "win32") throw new Error("Linux 的 tar.gz 只在 Linux 上出");
  await rm(out, { force: true });
  await run("tar", [
    "--sort=name",
    `--mtime=@${epochSeconds}`,
    "--owner=0",
    "--group=0",
    "--numeric-owner",
    "--format=gnu",
    "-I",
    "gzip -n -9",
    "-cf",
    out,
    "-C",
    parent,
    top,
  ]);
}
