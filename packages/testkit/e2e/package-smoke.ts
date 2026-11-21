// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 6 的包冒烟（m6-spec 11.2，G 块）：对打好的包跑，不对源码跑。
// - Linux：把 linux-x64 的 tar.gz 解到临时目录，用 testkit 的隔离环境（临时 HOME、TMPDIR，git 不读真的全局配置，
//   test-home.ts 的守卫）和假托盘起包里的 `node/bin/node app/server.mjs --control-stdio`，走第 11.2 节的第 1～9 步
//   （package-smoke/linux.ts）。第 7 步现在是第 14 节第 18 题的退路 (a)：只跑到"派 Agent"（--codex dispatch，默认）；
//   (b) 定下来以后在 package-smoke/fakes.ts 加 kind 为 full 的假 codex，用 --codex full 跑。
// - Windows：静态检查（目录、文件、build.json、许可证、产物扫描），由 scripts/package/check-windows.ts --strict 做，这里起它。
//   带 --installer 时另把安装程序在 wine 里装一次（scripts/package/windows/tests/smoke-wine.sh，装好以后它对装好的目录跑
//   check-windows.ts --installed --strict）。
//
// 用法（仓库根目录下的命令；不进 vitest 的默认集合，因为要先出包）：
//   pnpm smoke:package                    先出包（--all --offline --skip-install --no-inno），再冒烟
//   pnpm smoke:package --dirty            工作区有改动时：出 -dirty 的包
//   pnpm smoke:package --installer        发版前跑（慢，默认不开）：出包时也出安装程序（不带 --no-inno），把工具链的 wine 前缀
//                                         拷一份到临时目录（图形驱动设成 null，不要 X），出包的 ISCC 和 smoke-wine.sh 都用
//                                         这份副本，跑完删掉；smoke-wine.sh 的结果在 release/wine-installer-smoke/<时间>/
//   node packages/testkit/e2e/package-smoke.ts [--tarball <linux 的 tar.gz>] [--win <Windows 的 zip 或组装目录>]
//                                         对已有的包冒烟；不给时找 release/<版本>/（或 <版本>-dirty/）里的；
//                                         再带 --installer 时用 zip 旁边的 OpenDots-<版本>-setup-win-x64.exe
//   其他参数：--linux-only（不做 Windows 的检查；和 --build 一起时只出 Linux 的包）、--codex dispatch|full
//   出 Windows 的包（--build 不带 --linux-only）和 --installer 要 mono、wine 的环境文件：设 OPENDOTS_TOOLCHAIN_ENV
//   （没有默认位置；样例 scripts/package/windows/toolchain-env.example.sh）。只做 Windows 包的静态检查时可以不设，
//   check-windows.ts 退回 PATH 里的 monodis。
//
// 不调任何真模型、不联网（假模型、假网页、假代理都在 127.0.0.1，端口 0；出包用 --offline），不碰 7787，不碰 ~/.codex、~/.claude、
// ~/.config。只结束自己起的进程（wine 那边：smoke-wine.sh 只结束自己起的，最后对这份前缀副本 wineserver -k，这里再补一次）。
// 临时目录建在 isolateProcessHome 给的 TMPDIR 下，进程退出时删掉。
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { TOOLCHAIN_ENV_VAR, toolchainEnvFromEnv, toolchainEnvProblem, toolchainWinePrefix } from "../../../scripts/package/lib/exec.ts";
import { VERSION } from "../../server/src/version.ts";
import { isolateProcessHome } from "../src/test-home.ts";

const REPO = resolve(fileURLToPath(new URL("../../../", import.meta.url)));
const SMOKE_WINE = join(REPO, "scripts", "package", "windows", "tests", "smoke-wine.sh");

interface Args {
  build: boolean;
  dirty: boolean;
  linuxOnly: boolean;
  installer: boolean;
  tarball: string | null;
  win: string | null;
  codex: "dispatch" | "full";
}

class UsageError extends Error {}

function parseArgs(argv: string[]): Args {
  const a: Args = { build: false, dirty: false, linuxOnly: false, installer: false, tarball: null, win: null, codex: "dispatch" };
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
    else if (x === "--installer") a.installer = true;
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
  if (a.installer && a.linuxOnly) throw new UsageError("--installer 和 --linux-only 不能一起用");
  return a;
}

/**
 * 工具链环境文件（OPENDOTS_TOOLCHAIN_ENV，没有默认位置）里的 WINEPREFIX：build.ts 默认拿它跑 ISCC，Inno 7 装在它的 C:\Inno7。
 * 在子进程里 source，不改这个进程的环境。
 */
function sharedWinePrefix(): { envSh: string; prefix: string } {
  const envSh = toolchainEnvFromEnv();
  const problem = toolchainEnvProblem(envSh, "--installer（拷工具链的 wine 前缀）");
  if (problem !== null) throw new UsageError(problem);
  const prefix = toolchainWinePrefix(envSh as string, { PATH: "/usr/bin:/bin" });
  if (prefix === null) throw new UsageError(`从 ${envSh} 读不出 WINEPREFIX`);
  return { envSh: envSh as string, prefix };
}

interface WinePrefixCopy {
  dir: string;
  /** smoke-wine.sh 的环境：从空的开始拼，不继承 DISPLAY（wine 不开窗口）、HOME（换成临时目录）、TMPDIR（见 lib/inno.ts 的 WINE_UNSET_ENV）。 */
  env: NodeJS.ProcessEnv;
  /** 出包时加在 build.ts 环境上的（ISCC 经 env.sh 跑，WINEPREFIX 用 --wineprefix 给；TMPDIR 由 runIsccWine 去掉）。 */
  buildEnv: Record<string, string>;
}

/**
 * 把工具链的 wine 前缀拷一份到 work 下（smoke-wine.sh 会往前缀里装 OpenDots、写 HKCU，不能拿共用的跑；
 * 出包的 ISCC 也用这份，免得 build.ts 最后的 wineserver -k 碰到别人在共用前缀里的 wine 进程）。
 */
function copyWinePrefix(work: string): WinePrefixCopy {
  const { envSh, prefix: base } = sharedWinePrefix();
  if (!existsSync(join(base, "drive_c", "Inno7", "ISCC.exe"))) throw new UsageError(`${base} 里没有 C:\\Inno7\\ISCC.exe（Inno Setup 7）`);
  const dir = join(work, "wine-prefix");
  const c0 = Date.now();
  console.log(`== 拷一份 wine 前缀：${base} → ${dir}`);
  const r = spawnSync("cp", ["-a", base, dir], { stdio: "inherit" });
  if (r.status !== 0) throw new Error(`拷 wine 前缀失败（退出码 ${r.status}）`);
  // Inno 7 的 64 位安装程序看 C:\windows\syswow64\kernel32.dll 判断系统支持 WOW64，只有 64 位的前缀里没有（smoke-wine.sh 开头的说明）
  const k32 = join(dir, "drive_c", "windows", "syswow64", "kernel32.dll");
  if (!existsSync(k32)) {
    mkdirSync(dirname(k32), { recursive: true });
    writeFileSync(k32, "");
  }
  console.log(`拷前缀用了 ${((Date.now() - c0) / 1000).toFixed(1)} 秒`);
  const home = join(work, "wine-home");
  mkdirSync(home, { recursive: true });
  const shared = {
    WINEDLLOVERRIDES: "winemenubuilder.exe=d;winebrowser.exe=d",
    // 指到不存在的 socket：wine 连不上会话总线，不去碰桌面
    DBUS_SESSION_BUS_ADDRESS: `unix:path=${join(work, "no-such-dbus-socket")}`,
  };
  const env: NodeJS.ProcessEnv = {
    PATH: `${dirname(process.execPath)}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_CACHE_HOME: join(home, ".cache"),
    XDG_STATE_HOME: join(home, ".local", "state"),
    // 不给 TMPDIR：本机的 wine 9.0 环境里有 TMPDIR 就一启动 free(): invalid pointer（lib/inno.ts 的 WINE_UNSET_ENV）
    LANG: "C.UTF-8",
    WINEPREFIX: dir,
    WINEARCH: "win64",
    WINEDEBUG: "-all",
    // smoke-wine.sh 里的 check-windows.ts 拿它跑 monodis，和出包时一样
    [TOOLCHAIN_ENV_VAR]: envSh,
    ...shared,
  };
  return { dir, env, buildEnv: shared };
}

/**
 * 前缀副本的图形驱动设成 null（smoke-wine.sh 开头的说明）：不给 DISPLAY 时 Inno 建不了它那个隐藏的窗口，
 * 一启动就 "Error reading FComponentsList.Offset … Code: 1400. Invalid window handle." 退出码 1。等 wineserver 退了（注册表写回去）再往下。
 */
function setNullGraphics(p: WinePrefixCopy): void {
  const r = spawnSync("wine", ["reg", "add", "HKCU\\Software\\Wine\\Drivers", "/v", "Graphics", "/d", "null", "/f"], { env: p.env, encoding: "utf8", timeout: 120_000 });
  spawnSync("wineserver", ["-w"], { env: p.env, stdio: "ignore", timeout: 60_000 });
  if (r.status !== 0) throw new Error(`前缀副本里设 Graphics=null 失败（退出码 ${r.status ?? r.signal}）：${(r.stderr ?? "").trim().split("\n").slice(-3).join(" / ")}`);
}

/** 结束这份前缀的 wineserver（和它下面的 wine 进程，都是这里起的），等它退了再删前缀。 */
function dropWinePrefix(p: WinePrefixCopy): void {
  spawnSync("wineserver", ["-k"], { env: p.env, stdio: "ignore", timeout: 60_000 });
  spawnSync("wineserver", ["-w"], { env: p.env, stdio: "ignore", timeout: 60_000 });
  rmSync(p.dir, { recursive: true, force: true });
}

/** 在前缀副本里跑 smoke-wine.sh（装一次、升级、卸载……，装好以后 check-windows.ts --installed --strict）。 */
function runInstallerSmoke(p: WinePrefixCopy, setup: string, tarball: string): { ok: boolean; out: string } {
  const out = join(REPO, "release", "wine-installer-smoke", new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z"));
  const args = [SMOKE_WINE, "--setup", setup, "--out", out, "--linux-tarball", tarball];
  console.log(`$ bash ${args.join(" ")}`);
  const r = spawnSync("bash", args, { cwd: REPO, env: p.env, stdio: "inherit" });
  if (r.status !== 0) console.error(`smoke-wine.sh 没通过（退出码 ${r.status ?? r.signal}），结果在 ${out}/report.txt`);
  return { ok: r.status === 0, out };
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
  const work = realpathSync(mkdtempSync(join(tmpdir(), "od-package-smoke-")));
  let prefix: WinePrefixCopy | null = null;
  try {
    if (args.installer) {
      prefix = copyWinePrefix(work);
      setNullGraphics(prefix);
    }
    return await smoke(args, work, prefix, t0);
  } finally {
    if (prefix !== null) dropWinePrefix(prefix);
  }
}

async function smoke(args: Args, work: string, prefix: WinePrefixCopy | null, t0: number): Promise<number> {
  let tarball = args.tarball;
  let win = args.win;
  if (args.build) {
    console.log("== 出包");
    const b0 = Date.now();
    const inno = prefix !== null ? ["--wineprefix", prefix.dir] : ["--no-inno"];
    const buildArgs = [join(REPO, "scripts", "package", "build.ts"), ...(args.linuxOnly ? ["--target", "linux-x64"] : ["--all"]), "--offline", "--skip-install", ...inno, ...(args.dirty ? ["--dirty"] : [])];
    console.log(`$ node ${buildArgs.join(" ")}`);
    const r = spawnSync(process.execPath, buildArgs, { cwd: REPO, stdio: "inherit", env: { ...process.env, ...prefix?.buildEnv } });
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
  let setup: string | null = null;
  if (!args.linuxOnly) {
    if (!win || !existsSync(win)) throw new UsageError(`找不到 Windows 的压缩包（release/${VERSION}/OpenDots-${VERSION}-win-x64.zip）：用 --win 指定，或者带 --linux-only`);
    if (prefix !== null) {
      // 安装程序和压缩包是同一次出包出来的，在同一个目录
      if (!win.endsWith("-win-x64.zip")) throw new UsageError(`--installer 要压缩包（安装程序在它旁边）：${win}`);
      setup = join(dirname(win), basename(win).replace(/-win-x64\.zip$/, "-setup-win-x64.exe"));
      if (!existsSync(setup)) throw new UsageError(`找不到安装程序 ${setup}（出包时带了 --no-inno？用 --build --installer 重出）`);
    }
    console.log(`\n== Windows 包的静态检查：${win}`);
    const r = spawnSync(process.execPath, [join(REPO, "scripts", "package", "check-windows.ts"), win, "--linux-tarball", tarball, "--strict"], { cwd: REPO, stdio: "inherit" });
    winOk = r.status === 0;
    if (!winOk) console.error(`Windows 包的静态检查没通过（退出码 ${r.status}）`);
  }

  console.log(`\n== Linux 包的冒烟：${tarball}`);
  const { runLinuxSmoke, SmokeError } = await import("./package-smoke/linux.ts");
  let linuxOk = false;
  try {
    await runLinuxSmoke({ repo: REPO, tarball, version: VERSION, work, codex: args.codex });
    linuxOk = true;
  } catch (e) {
    console.error(`\nLinux 包的冒烟没通过：${e instanceof SmokeError ? e.message : (e as Error).stack}`);
  }

  let installer: { ok: boolean; out: string } | null = null;
  if (prefix !== null && setup !== null) {
    console.log(`\n== 安装程序在 wine 里装一次：${setup}`);
    const w0 = Date.now();
    installer = runInstallerSmoke(prefix, setup, tarball);
    console.log(`安装程序的冒烟用了 ${((Date.now() - w0) / 1000).toFixed(1)} 秒，结果在 ${installer.out}/report.txt`);
  }
  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  const ok = linuxOk && winOk !== false && installer?.ok !== false;
  const installerNote = installer === null ? "没做（不带 --installer）" : installer.ok ? "通过" : "没通过";
  console.log(`\n包冒烟${ok ? "通过" : "没通过"}：Linux ${linuxOk ? "通过" : "没通过"}，Windows 静态检查 ${winOk === null ? "没做（--linux-only）" : winOk ? "通过" : "没通过"}，安装程序 ${installerNote}；一共 ${secs} 秒`);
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
