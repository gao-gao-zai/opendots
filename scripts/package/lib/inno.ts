// SPDX-License-Identifier: GPL-3.0-or-later
// 编安装程序（m6-spec 3.2 第 8 步、3.3；m6-checks F8）：Inno Setup 7.1.1 的 ISCC。
// Linux 上在 wine 里跑（本机只有 64 位的 wine 9.0，7.1.1 能编；6.7.4 的编译器是 32 位的，不用）。
// wine 一律先 source --toolchain-env（或 OPENDOTS_TOOLCHAIN_ENV）给的环境文件（样例 scripts/package/windows/toolchain-env.example.sh，
// HOME、XDG_*、WINEPREFIX 都指到工具目录）；编之前在这个前缀里设 ShowDotFiles=Y
// （WINE_SHOW_DOTFILES，不然 . 开头的文件打不进去），跑完对这个 WINEPREFIX 跑 wineserver -k。
// 注意：64 位的安装程序（SetupArchitecture=x64）启动时要 WOW64，看 SysWOW64\kernel32.dll 在不在；只有 64 位的 wine 前缀里没有它，
// 装好的安装程序在那里跑不起来（"does not support the version of Windows"），编是能编的。scripts/package/windows/tests/smoke-wine.sh 的说明。
// Windows 上（build-windows.ps1 的退路）直接跑本机装的 ISCC.exe。
//
// 传给 .iss（F 块写 scripts/package/windows/opendots.iss）的预处理变量：
//   OdVersion  版本号（S/version.ts 的 VERSION），给 AppVersion
//   OdCommit   与托盘一致的 12 位短 SHA，完整提交号保留在 app/build.json
//   OdStage    组装好的目录（Windows 路径），[Files] 的 Source 从这里取
//   OdArch     x64
//   OdIcon     托盘的图标 OpenDots.ico（Windows 路径，给 SetupIconFile）：D 块的 build.sh 用 tools/ResGen.cs 画的，和 exe 里嵌的是同一份。
//              它不在 OdStage 里（2.1 的目录里没有它）；编不出托盘时不传，.iss 里用 #ifdef OdIcon。
//   OdManifest OdStage 的文件清单（writeInstallManifest 写的，不在 OdStage 里）。安装程序带上它（dontcopy），升级装完以后
//              照它删掉 app\、licenses\、source\、node\node_modules\ 里上一版留下、这一版没有的文件（不在拷文件之前整目录删）。
// 输出目录和文件名由 /O、/F 给：<输出目录>\OpenDots-<版本>-setup-win-x64.exe（3.2 第 8 步），.iss 里的 OutputDir、OutputBaseFilename 会被覆盖。
import { readdir, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { trayCommit } from "./csharp.ts";
import { requireToolchainEnv, runInToolchain, run, toolchainWinePrefix, type RunResult } from "./exec.ts";

export interface IsccOptions {
  iss: string;
  outDir: string;
  baseName: string;
  stage: string;
  version: string;
  commit: string;
  /** 托盘的 OpenDots.ico；没有时不传 OdIcon。 */
  icon?: string | null;
  /** writeInstallManifest 写的文件清单。 */
  manifest: string;
}

/**
 * 安装版的文件清单（OdManifest）：stage 下每个文件、每个目录相对 stage 的路径，分隔符是 \，目录以 \ 结尾，
 * 一行一个，排好序，UTF-8 不带 BOM。opendots.iss 不分大小写比。
 */
export function installManifestText(paths: { rel: string; dir: boolean }[]): string {
  const lines = paths.map((p) => p.rel.replaceAll("/", "\\") + (p.dir ? "\\" : ""));
  lines.sort();
  return lines.map((l) => `${l}\n`).join("");
}

/** 写 stage 的文件清单到 out（out 不能在 stage 里，不然它自己也被装进去），返回行数。 */
export async function writeInstallManifest(stage: string, out: string): Promise<number> {
  const rel = relative(stage, out);
  if (!rel.startsWith("..")) throw new Error(`文件清单不能写在 stage 里：${out}`);
  const entries = await readdir(stage, { recursive: true, withFileTypes: true });
  const paths = entries.map((e) => ({ rel: relative(stage, join(e.parentPath, e.name)), dir: e.isDirectory() }));
  await writeFile(out, installManifestText(paths), "utf8");
  return paths.length;
}

/** wine 里看本机路径：Z: 盘就是 /。 */
export function wineWinPath(unixPath: string): string {
  if (!unixPath.startsWith("/")) throw new Error(`要绝对路径：${unixPath}`);
  return `Z:${unixPath.replaceAll("/", "\\")}`;
}

/** ISCC 的参数（路径已经是 Windows 形式）。 */
export function isccArgs(o: IsccOptions, toWin: (p: string) => string): string[] {
  const shortCommit = trayCommit(o.commit);
  // opendots.iss 拼接这两段。超过 50 个字符时 ISCC 会截断产品版本。
  if (`${o.version}+${shortCommit}`.length > 50) {
    throw new Error("Inno Setup 的 VersionInfoProductTextVersion 超过 50 个字符，请缩短版本号");
  }
  return [
    `/DOdVersion=${o.version}`,
    `/DOdCommit=${shortCommit}`,
    `/DOdStage=${toWin(o.stage)}`,
    "/DOdArch=x64",
    ...(o.icon ? [`/DOdIcon=${toWin(o.icon)}`] : []),
    `/DOdManifest=${toWin(o.manifest)}`,
    `/O${toWin(o.outDir)}`,
    `/F${o.baseName}`,
    toWin(o.iss),
  ];
}

/** 装了 Inno 7 的 wine 前缀里 Inno 的 license.txt（C:\Inno7\license.txt）：build.ts 的 --inno-license 不给时用。 */
export function innoLicenseInPrefix(winePrefix: string): string {
  return join(winePrefix, "drive_c", "Inno7", "license.txt");
}

/**
 * --inno-license 不给时 Inno 的 license.txt 在哪：ISCC 用的那个 wine 前缀里的 C:\Inno7\license.txt。前缀是 winePrefix
 * （--wineprefix 或 OPENDOTS_WINEPREFIX），没给时是环境文件里的 WINEPREFIX（baseEnv 是 source 之前的环境）；
 * envSh 为 null（Windows 上，build-windows.ps1）不推，要给 --inno-license。
 */
export function innoLicenseDefault(winePrefix: string | undefined, envSh: string | null, baseEnv: NodeJS.ProcessEnv = process.env): string {
  if (winePrefix) return innoLicenseInPrefix(winePrefix);
  if (envSh === null) throw new Error("要 Inno 的 license.txt：用 --inno-license <文件> 给出（build-windows.ps1 给的是 ISCC.exe 旁边的 license.txt）");
  const fromEnv = toolchainWinePrefix(envSh, baseEnv);
  if (fromEnv === null) throw new Error(`不知道 Inno 的 license.txt 在哪：环境文件 ${envSh} 里没有设 WINEPREFIX。用 --wineprefix <目录>（或 OPENDOTS_WINEPREFIX）指出装了 Inno 7 的 wine 前缀，或者用 --inno-license <文件>`);
  return innoLicenseInPrefix(fromEnv);
}

export interface InnoSetupPlan {
  /** 在 wine 里跑 ISCC 用的环境文件；Windows 上直接跑本机的 ISCC.exe，为 null。 */
  envSh: string | null;
  /** Inno 的 license.txt：--inno-license，不给时照 innoLicenseDefault 推。 */
  license: string;
}

/**
 * 出安装程序之前定下怎么跑 ISCC、license.txt 在哪（build.ts 的 packTarget 用）。Windows 上直接跑本机的 ISCC.exe；
 * 别处在 wine 里跑，要环境文件（没给、文件不在就抛错）。winePrefix 是 --wineprefix 或 OPENDOTS_WINEPREFIX。
 */
export function innoSetupPlan(o: {
  platform: NodeJS.Platform;
  toolchainEnv: string | null;
  winePrefix: string | undefined;
  innoLicense: string | undefined;
  baseEnv?: NodeJS.ProcessEnv;
}): InnoSetupPlan {
  const envSh = o.platform === "win32" ? null : requireToolchainEnv(o.toolchainEnv, "在 wine 里跑 ISCC 出安装程序");
  return { envSh, license: o.innoLicense ?? innoLicenseDefault(o.winePrefix, envSh, o.baseEnv) };
}

export interface WineIsccEnv {
  /** --toolchain-env 给的环境文件。 */
  envSh: string;
  /** 用哪个 wine 前缀（Inno 7 装在它的 C:\Inno7）。默认环境文件里的 WINEPREFIX。 */
  winePrefix?: string;
  /** wine 里 ISCC.exe 的路径，默认 C:\Inno7\ISCC.exe。 */
  isccExe?: string;
}

/**
 * 本机的 wine 9.0（Ubuntu 的包）只要环境里有 TMPDIR（什么值都一样，空的也是）就一启动 free(): invalid pointer、SIGABRT。
 * 调 build.ts 的人常设 TMPDIR（testkit 的 isolateProcessHome、CI），所以跑 wine 前去掉。
 */
export const WINE_UNSET_ENV = ["TMPDIR"] as const;

/**
 * wine 默认把 . 开头的文件报成隐藏文件，ISCC 的通配符跳过隐藏文件：不设这个，安装程序里的 node\ 少了官方压缩包里的
 * node_modules\npm\.npmrc 等 4 个文件（2.1：node\ 原样放）。每个 wine 进程启动时读 HKCU\Software\Wine 的 ShowDotFiles，
 * 所以编之前在这个前缀里设好（写进前缀，重复设没有影响）。
 */
export const WINE_SHOW_DOTFILES = ["reg", "add", "HKCU\\Software\\Wine", "/v", "ShowDotFiles", "/d", "Y", "/f"] as const;

export async function runIsccWine(o: IsccOptions, env: WineIsccEnv): Promise<RunResult> {
  const extraEnv: Record<string, string> = { WINEDEBUG: "-all" };
  if (env.winePrefix !== undefined) extraEnv.WINEPREFIX = env.winePrefix;
  try {
    const dot = await runInToolchain(env.envSh, "wine", WINE_SHOW_DOTFILES, { extraEnv, unset: WINE_UNSET_ENV, allowFail: true });
    if (dot.code !== 0) throw new Error(`wine 前缀里设 ShowDotFiles=Y 失败（退出码 ${dot.code ?? dot.signal}）：${dot.stderr.trim().split("\n").slice(-3).join(" / ")}`);
    return await runInToolchain(env.envSh, "wine", [env.isccExe ?? "C:\\Inno7\\ISCC.exe", ...isccArgs(o, wineWinPath)], { extraEnv, unset: WINE_UNSET_ENV });
  } finally {
    // 只结束这个前缀的 wineserver（和它下面的 wine 进程）。
    await runInToolchain(env.envSh, "wineserver", ["-k"], { extraEnv, unset: WINE_UNSET_ENV, allowFail: true });
  }
}

/** Windows 上直接跑 ISCC.exe。 */
export function runIsccNative(o: IsccOptions, isccExe: string): Promise<RunResult> {
  return run(isccExe, isccArgs(o, (p) => p));
}
