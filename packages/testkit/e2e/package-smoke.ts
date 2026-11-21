// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 6 的包冒烟（m6-spec 11.2，G 块）：对打好的包跑，不对源码跑。
// - Linux：把 linux-x64 的 tar.gz 解到临时目录，用 testkit 的隔离环境（临时 HOME、TMPDIR，git 不读真的全局配置，
//   test-home.ts 的守卫）和假托盘起包里的 `node/bin/node app/server.mjs --control-stdio`，走第 11.2 节的第 1～9 步
//   （package-smoke/linux.ts）。第 7 步现在是第 14 节第 18 题的退路 (a)：只跑到"派 Agent"（--codex dispatch，默认）；
//   (b) 定下来以后在 package-smoke/fakes.ts 加 kind 为 full 的假 codex，用 --codex full 跑。
// - Windows：只做静态检查（目录、文件、build.json、许可证、产物扫描），由 scripts/package/check-windows.ts 做，这里起它。
//
// 用法（仓库根目录下的命令；不进 vitest 的默认集合，因为要先出包）：
//   pnpm smoke:package                    先出包（--all --offline --skip-install --no-inno），再冒烟
//   pnpm smoke:package --dirty            工作区有改动时：出 -dirty 的包
//   node packages/testkit/e2e/package-smoke.ts [--tarball <linux 的 tar.gz>] [--win <Windows 的 zip 或组装目录>]
//                                         对已有的包冒烟；不给时找 release/<版本>/（或 <版本>-dirty/）里的
//   其他参数：--linux-only（不做 Windows 的静态检查；和 --build 一起时只出 Linux 的包）、--codex dispatch|full
//
// 不调任何真模型、不联网（假模型、假网页、假代理都在 127.0.0.1，端口 0；出包用 --offline），不碰 7787，不碰 ~/.codex、~/.claude、
// ~/.config。只结束自己起的进程。临时目录建在 isolateProcessHome 给的 TMPDIR 下，进程退出时删掉。
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { VERSION } from "../../server/src/version.ts";
import { isolateProcessHome } from "../src/test-home.ts";

const REPO = resolve(fileURLToPath(new URL("../../../", import.meta.url)));

interface Args {
  build: boolean;
  dirty: boolean;
  linuxOnly: boolean;
  tarball: string | null;
  win: string | null;
  codex: "dispatch" | "full";
}

class UsageError extends Error {}

function parseArgs(argv: string[]): Args {
  const a: Args = { build: false, dirty: false, linuxOnly: false, tarball: null, win: null, codex: "dispatch" };
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i]!;
    const value = () => {
      const v = argv[++i];
      if (v === undefined) throw new UsageError(`${x} 要一个值`);
      return v;
    };
    if (x === "--build") a.build = true;
    else if (x === "--dirty") a.dirty = true;
    else if (x === "--linux-only") a.linuxOnly = true;
    else if (x === "--tarball") a.tarball = resolve(value());
    else if (x === "--win") a.win = resolve(value());
    else if (x === "--codex") {
      const v = value();
      if (v !== "dispatch" && v !== "full") throw new UsageError("--codex 只能是 dispatch 或 full");
      a.codex = v;
    } else if (x === "--") continue;
    else throw new UsageError(`不认识的参数：${x}`);
  }
  if (a.build && (a.tarball || a.win)) throw new UsageError("--build 和 --tarball、--win 不能一起用");
  return a;
}

/** release/<版本>[-dirty]/ 里的产物。 */
function releaseFiles(label: string): { tarball: string; zip: string } {
  const dir = join(REPO, "release", label);
  return { tarball: join(dir, `opendots-${label}-linux-x64.tar.gz`), zip: join(dir, `OpenDots-${label}-win-x64.zip`) };
}

function newest(paths: string[]): string | null {
  const have = paths.filter((p) => existsSync(p));
  have.sort((x, y) => statSync(y).mtimeMs - statSync(x).mtimeMs);
  return have[0] ?? null;
}

async function main(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  if (process.platform !== "linux") throw new UsageError("包冒烟只在 Linux 上跑（Windows 包在 Linux 上只做静态检查）");
  const t0 = Date.now();
  isolateProcessHome();

  let tarball = args.tarball;
  let win = args.win;
  if (args.build) {
    console.log("== 出包");
    const b0 = Date.now();
    const buildArgs = [join(REPO, "scripts", "package", "build.ts"), ...(args.linuxOnly ? ["--target", "linux-x64"] : ["--all"]), "--offline", "--skip-install", "--no-inno", ...(args.dirty ? ["--dirty"] : [])];
    console.log(`$ node ${buildArgs.join(" ")}`);
    const r = spawnSync(process.execPath, buildArgs, { cwd: REPO, stdio: "inherit" });
    if (r.status !== 0) {
      console.error(`出包失败（退出码 ${r.status}）`);
      return 1;
    }
    console.log(`出包用了 ${((Date.now() - b0) / 1000).toFixed(1)} 秒`);
    const f = releaseFiles(args.dirty ? `${VERSION}-dirty` : VERSION);
    const dirtyRelease = releaseFiles(`${VERSION}-dirty`);
    // --dirty 而工作区其实是干净的时，产物名不带 -dirty
    tarball = existsSync(f.tarball) ? f.tarball : newest([releaseFiles(VERSION).tarball, dirtyRelease.tarball]);
    win = args.linuxOnly ? null : existsSync(f.zip) ? f.zip : newest([releaseFiles(VERSION).zip, dirtyRelease.zip]);
  } else if (!tarball) {
    tarball = newest([releaseFiles(VERSION).tarball, releaseFiles(`${VERSION}-dirty`).tarball]);
    if (!args.linuxOnly && !win) win = newest([releaseFiles(VERSION).zip, releaseFiles(`${VERSION}-dirty`).zip]);
  }
  if (!tarball || !existsSync(tarball)) throw new UsageError(`找不到 Linux 的包（release/${VERSION}/opendots-${VERSION}-linux-x64.tar.gz）：先出包，或者用 --build、--tarball`);

  let winOk: boolean | null = null;
  if (!args.linuxOnly) {
    if (!win || !existsSync(win)) throw new UsageError(`找不到 Windows 的压缩包（release/${VERSION}/OpenDots-${VERSION}-win-x64.zip）：用 --win 指定，或者带 --linux-only`);
    console.log(`\n== Windows 包的静态检查：${win}`);
    const r = spawnSync(process.execPath, [join(REPO, "scripts", "package", "check-windows.ts"), win, "--linux-tarball", tarball], { cwd: REPO, stdio: "inherit" });
    winOk = r.status === 0;
    if (!winOk) console.error(`Windows 包的静态检查没通过（退出码 ${r.status}）`);
  }

  console.log(`\n== Linux 包的冒烟：${tarball}`);
  const work = realpathSync(mkdtempSync(join(tmpdir(), "od-package-smoke-")));
  const { runLinuxSmoke, SmokeError } = await import("./package-smoke/linux.ts");
  let linuxOk = false;
  try {
    await runLinuxSmoke({ repo: REPO, tarball, version: VERSION, work, codex: args.codex });
    linuxOk = true;
  } catch (e) {
    console.error(`\nLinux 包的冒烟没通过：${e instanceof SmokeError ? e.message : (e as Error).stack}`);
  }
  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  const ok = linuxOk && winOk !== false;
  console.log(`\n包冒烟${ok ? "通过" : "没通过"}：Linux ${linuxOk ? "通过" : "没通过"}，Windows 静态检查 ${winOk === null ? "没做（--linux-only）" : winOk ? "通过" : "没通过"}；一共 ${secs} 秒`);
  return ok ? 0 : 1;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (e) {
  if (e instanceof UsageError) {
    console.error(e.message);
    process.exitCode = 2;
  } else {
    console.error(e);
    process.exitCode = 1;
  }
}
