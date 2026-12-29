// SPDX-License-Identifier: GPL-3.0-or-later
// OpenDots 的打包构建（m6-spec 第 2、3、9 节；按 docs/spikes/m6-checks.md 的实测收窄）。
//
//   pnpm package --target linux-x64            （或 win-x64；--all 两个都出）
//   node scripts/package/build.ts --target win-x64 [选项]
//
// 选项：
//   --target <win-x64|linux-x64>  可以给多次；--all 等于两个都给
//   --dirty                工作区有未提交的改动也构建，产物名加 -dirty（源码包是 HEAD 的内容，和二进制不完全对应）
//   --offline              不联网：Node 只用 release/.cache/ 里的（缓存里没有就停），pnpm install 带 --offline
//   --skip-install         不跑 pnpm install --frozen-lockfile（已经装好时省时间）
//   --allow-incomplete     扫描有发现、缺许可证原文、缺托盘源码时也继续出包，产物名加 -incomplete，退出码 3。这样的包不能发布，
//                          只给开发时看组装结果用
//   --no-inno              不出安装程序
//   --tray-dir <目录>       托盘目录（默认 native/windows/tray，D 块写）：用它的 build.sh 编 OpenDots.exe；没有 build.sh 就跳过
//   --iss <文件>            Inno 脚本（默认 scripts/package/windows/opendots.iss，F 块写；没有就跳过安装程序）
//   --toolchain-env <文件>  mono、wine 的环境文件（不给时用环境变量 OPENDOTS_TOOLCHAIN_ENV；没有默认位置）。在 Linux 上出
//                          Windows 包必须给其中一个，不然一开始就停。照 scripts/package/windows/toolchain-env.example.sh 写，
//                          要装什么见 scripts/package/windows/README.md
//   --wineprefix <目录>     跑 ISCC 用的 wine 前缀（默认环境文件里的 WINEPREFIX，也可用 OPENDOTS_WINEPREFIX；Inno 7 要装在它的 C:\Inno7）
//   --inno-license <文件>   Inno 的 license.txt（默认 <wine 前缀>/drive_c/Inno7/license.txt，前缀照上一条；Windows 上要给）
//   --prebuilt-exe <目录>   不用 mcs、build.sh 编，直接取这个目录里的 odjob.exe、od-sandbox.exe、OpenDots.exe、OpenDots.ico
//                          （build-windows.ps1 用；PE 检查照做）
//   --iscc <ISCC.exe>      Windows 上直接跑的 ISCC（build-windows.ps1 用）
//
// 步骤（m6-spec v0.4 第 3.2 节的编号）：
//   1 检查（工作区、commit、pnpm install） 2 Node 下载校验 3 tsdown 打六个入口（含 SSH 服务器上的助手）+ 产物扫描 4 网页
//   5 两个 exe（Windows） 6 组装、许可证、对应源码 7 自检 8 出包（zip、tar.gz、Inno）、SHA256SUMS.txt
//
// 产物：release/<版本>/（OpenDots-<版本>-win-x64.zip、OpenDots-<版本>-setup-win-x64.exe、opendots-<版本>-linux-x64.tar.gz、
//       opendots-<版本>-source.tar.gz、SHA256SUMS.txt）。中间目录：release/.stage/。Node 缓存：release/.cache/。
//
// 构建机的前置条件：
//   - Node 24.15 以上、pnpm（package.json 的 packageManager）、git、unzip、zip、GNU tar、xz、gzip。
//   - Windows 包：mono 的 mcs、mono、monodis（apt 的 mono-devel），带 -sdk:4.8 要有 /usr/lib/mono/4.8-api；
//     托盘由 native/windows/tray/build.sh 编（经 --toolchain-env 的环境跑，和 mcs、monodis 一样）。
//     环境文件的写法见 scripts/package/windows/toolchain-env.example.sh。
//   - 安装程序：wine（64 位就行）加 Inno Setup 7.1.1，装在 wine 前缀的 C:\Inno7。装之前验 Inno 安装程序的签名：
//     node scripts/package/verify-issig.ts <def02.ispublickey> <innosetup-7.1.1-x64.exe> <innosetup-7.1.1-x64.exe.issig>
//     （公钥和 .issig 从 https://jrsoftware.org/isdl.php 取）。
//   - 在 Windows 上：用 scripts/package/build-windows.ps1（不要 mono、wine 和环境文件。两个 exe 都用 .NET Framework 自带的
//     csc.exe 编：托盘照 build.sh 的三步，odjob 的参数和服务在 Windows 上现编时一样（S/process/windows.ts 的 ODJOB_CSC_FLAGS）；
//     再带 --prebuilt-exe、--iscc、--inno-license 调本脚本）。
import { cp, mkdir, readdir, readFile, rm, stat, writeFile, chmod, copyFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildToolHost } from "../../packages/builtin-toolhost/scripts/build-lib.ts";
import { bundleHelper, helperForeignFindings } from "../../packages/remote-helper/scripts/build-lib.ts";
import { ODJOB_SOURCE } from "../../packages/server/src/process/odjob-source.ts";
import { ODSANDBOX_SOURCE, ODSANDBOX_VERSION } from "../../packages/server/src/builtin/windows-native-source.ts";
import { VERSION } from "../../packages/server/src/version.ts";
import { configSkillDir, configSkillFiles, loadSource, matches } from "../../packages/server/src/agent-guide/source.ts";
import { extractStripTop, makeTarGz, makeZip } from "./lib/archive.ts";
import { checkedSourceArchive } from "./lib/source-archive.ts";
import { assemblyRefs, buildTrayWithScript, compileCs, trayCommit, writeOdjobSource, writeWindowsSandboxSource } from "./lib/csharp.ts";
import { requireToolchainEnv, run, toolchainEnvFromEnv, toolchainEnvProblem } from "./lib/exec.ts";
import { innoSetupPlan, runIsccNative, runIsccWine, writeInstallManifest } from "./lib/inno.ts";
import { linuxLauncher } from "./lib/launcher.ts";
import { collectPackageLicenses, renderNotices, renderSourceInfo, resolveWebLicenses, type PackageLicense, type WebNotice } from "./lib/licenses.ts";
import { bundledPackages, readManifest, type BundleManifest, type BundledPackage } from "./lib/manifest.ts";
import { digestFile, ensureNodeArchive, nodeArchiveName, NODE_ARCHIVE_KEY, parseNodePin, type FetchLike, type NodePin, type Target } from "./lib/node-dist.ts";
import { checkAssemblyRefs, checkPe, readPeInfo, SUBSYSTEM_CONSOLE, SUBSYSTEM_GUI } from "./lib/pe.ts";
import { formatFindings, scanBundle, type Finding } from "./lib/scan.ts";
import { bundledNode, checkServerVersion, checkWindowsSandboxVersion, isNativeTarget } from "./lib/self-check.ts";
import { buildWeb } from "./lib/web.ts";
import { buildWindowsMxcBroker } from "./lib/windows-mxc-broker-build.ts";
import { collectWindowsMxcSdk, stageWindowsMxcSdk, verifyPackagedWindowsMxcSdk, WINDOWS_MXC_REQUIRED_FILES, WINDOWS_MXC_SDK_DIRECTORY } from "./lib/windows-mxc-sdk.ts";

const REPO = resolve(fileURLToPath(new URL("../../", import.meta.url)));
const REPO_SLASH = REPO.replaceAll("\\", "/");
const RELEASE = join(REPO, "release");
const STAGE = join(RELEASE, ".stage");
const CACHE = join(RELEASE, ".cache");
const PKG_DIR = join(REPO, "scripts", "package");

/** tsdown.config.ts 打的四个入口（名字和它一致）。 */
const SERVICE_ENTRIES = ["server", "info-worker", "claude-runner", "opendots-mcp"] as const;
/**
 * 传到 SSH 服务器上的助手（m7-spec 3.5、21 B1）：照 packages/remote-helper/tsdown.config.ts 单独打（node22 目标，开发版也是这份配置），
 * 打进同一个 bundle 目录。它是 JS、在 Linux 服务器上跑，Windows 包里也带。名字和 S/runtime/layout.ts 的 PACKAGED_FILES.remoteHelper 一致。
 */
const HELPER_ENTRY = "remote-helper";
/** app/ 里的六个 .mjs（各带 .map）。 */
const ENTRIES = [...SERVICE_ENTRIES, HELPER_ENTRY, "builtin-toolhost"] as const;

interface Options {
  targets: Target[];
  dirty: boolean;
  offline: boolean;
  skipInstall: boolean;
  allowIncomplete: boolean;
  noInno: boolean;
  /** --toolchain-env 或 OPENDOTS_TOOLCHAIN_ENV；都没给为 null（用到时 requireToolchainEnv 报错）。 */
  toolchainEnv: string | null;
  winePrefix: string | undefined;
  innoLicense: string | undefined;
  prebuiltExe: string | undefined;
  iscc: string | undefined;
  iss: string;
  trayDir: string;
}

function parseArgs(argv: string[]): Options {
  const o: Options = {
    targets: [],
    dirty: false,
    offline: false,
    skipInstall: false,
    allowIncomplete: false,
    noInno: false,
    toolchainEnv: toolchainEnvFromEnv(),
    winePrefix: undefined,
    innoLicense: undefined,
    prebuiltExe: undefined,
    iscc: undefined,
    iss: join(PKG_DIR, "windows", "opendots.iss"),
    trayDir: join(REPO, "native", "windows", "tray"),
  };
  const value = (i: number, flag: string): string => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) throw new UsageError(`${flag} 后面要跟一个值`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    switch (a) {
      case "--target": {
        const t = value(i++, a);
        if (!(t in NODE_ARCHIVE_KEY)) throw new UsageError(`不认识的目标：${t}（win-x64 或 linux-x64）`);
        if (!o.targets.includes(t as Target)) o.targets.push(t as Target);
        break;
      }
      case "--all":
        for (const t of Object.keys(NODE_ARCHIVE_KEY) as Target[]) if (!o.targets.includes(t)) o.targets.push(t);
        break;
      case "--dirty":
        o.dirty = true;
        break;
      case "--offline":
        o.offline = true;
        break;
      case "--skip-install":
        o.skipInstall = true;
        break;
      case "--allow-incomplete":
        o.allowIncomplete = true;
        break;
      case "--no-inno":
        o.noInno = true;
        break;
      case "--toolchain-env":
        o.toolchainEnv = resolve(value(i++, a));
        break;
      case "--wineprefix":
        o.winePrefix = resolve(value(i++, a));
        break;
      case "--inno-license":
        o.innoLicense = resolve(value(i++, a));
        break;
      case "--prebuilt-exe":
        o.prebuiltExe = resolve(value(i++, a));
        break;
      case "--tray-dir":
        o.trayDir = resolve(value(i++, a));
        break;
      case "--iss":
        o.iss = resolve(value(i++, a));
        break;
      case "--iscc":
        o.iscc = resolve(value(i++, a));
        break;
      default:
        throw new UsageError(`不认识的参数：${a}`);
    }
  }
  if (o.targets.length === 0) throw new UsageError("要给 --target win-x64、--target linux-x64 或 --all");
  return o;
}

class UsageError extends Error {}

/** tsdown 的命令行入口（node_modules/tsdown/package.json 的 bin）。 */
function tsdownBin(): string {
  const dir = join(REPO, "node_modules", "tsdown");
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { bin: string | Record<string, string> };
  const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin.tsdown;
  if (bin === undefined) throw new Error("node_modules/tsdown/package.json 里没有 bin");
  return join(dir, bin);
}

const log = (s: string): void => console.log(s);
const step = (s: string): void => console.log(`\n== ${s}`);

/** 不能发布的原因（--allow-incomplete 时收集，产物名加 -incomplete）。 */
const incomplete: string[] = [];
function problem(opts: Options, what: string): void {
  if (!opts.allowIncomplete) throw new Error(what);
  incomplete.push(what);
  console.warn(`！！${what}（--allow-incomplete：继续，这份包不能发布）`);
}

/** 只删 release/.stage/ 下面的目录（防止路径算错删到别处）。 */
async function cleanStage(dir: string): Promise<void> {
  const rel = relative(STAGE, dir);
  if (rel === "" || rel.startsWith("..") || resolve(dir) === resolve(STAGE)) throw new Error(`拒绝删 release/.stage/ 以外的目录：${dir}`);
  await rm(dir, { recursive: true, force: true });
}

async function git(args: string[]): Promise<string> {
  return (await run("git", ["-C", REPO, ...args])).stdout.trim();
}

interface BuildContext {
  opts: Options;
  version: string;
  commit: string;
  commitTime: number;
  builtAt: string;
  pin: NodePin;
  bundleDir: string;
  manifests: BundleManifest[];
  packages: BundledPackage[];
  findings: Finding[];
  webDir: string;
  webLicenses: WebNotice[];
  licenses: PackageLicense[];
  windowsSdkLicenses: PackageLicense[];
  sourceArchive: string;
}

async function main(argv: string[]): Promise<number> {
  const opts = parseArgs(argv);
  for (const t of opts.targets) {
    if (t === "linux-x64" && process.platform === "win32") throw new UsageError("linux-x64 的包只在 Linux 上出");
  }
  // 在 Linux 上出 Windows 包要 mono（编 exe、查引用表）和 wine（安装程序）：没给环境文件就现在停，不等打完服务、网页再报
  if (opts.targets.includes("win-x64") && process.platform !== "win32") {
    const problem = toolchainEnvProblem(opts.toolchainEnv, "在 Linux 上出 Windows 包（--target win-x64）");
    if (problem !== null) throw new UsageError(problem);
  }

  // ---- 1 检查 ----
  step("1 检查");
  const status = await git(["status", "--porcelain"]);
  const dirty = status !== "";
  if (dirty && !opts.dirty) {
    console.error(`工作区有未提交的改动，拒绝构建（要构建就带 --dirty，产物名加 -dirty）：\n${status}`);
    return 1;
  }
  const commit = await git(["rev-parse", "HEAD"]);
  const commitTime = Number(await git(["log", "-1", "--format=%ct", "HEAD"]));
  log(`版本 ${VERSION}，commit ${commit}${dirty ? "（工作区有改动）" : ""}`);
  const sourceArchive = `opendots-${VERSION}-source.tar.gz`;
  const sourceDir = join(STAGE, "source");
  await cleanStage(sourceDir);
  await mkdir(sourceDir, { recursive: true });
  const entries = await checkedSourceArchive(REPO, commit, VERSION, sourceDir);
  log(`  源码包 ${sourceArchive} 检查通过，${entries} 个条目`);
  if (!opts.skipInstall) {
    // Windows 上 pnpm 是 .cmd，node 不让不带 shell 起：build-windows.ps1 自己先装好，再带 --skip-install 调这里
    if (process.platform === "win32") throw new UsageError("Windows 上先跑 pnpm install --frozen-lockfile，再带 --skip-install");
    await run("pnpm", ["install", "--frozen-lockfile", ...(opts.offline ? ["--offline"] : [])], { cwd: REPO, inherit: true });
  }
  const pin = parseNodePin(JSON.parse(readFileSync(join(PKG_DIR, "node.json"), "utf8")));
  await mkdir(STAGE, { recursive: true });

  // ---- 3 打服务 + 扫描 ----
  step("3 tsdown 打六个入口");
  const bundleDir = join(STAGE, "bundle");
  await cleanStage(bundleDir);
  // 用 node 直接跑 tsdown 的 bin（Windows 上 node 不让不带 shell 起 .cmd）
  await run(process.execPath, [tsdownBin(), "-c", join(PKG_DIR, "tsdown.config.ts")], {
    cwd: REPO,
    env: { ...process.env, OPENDOTS_PACKAGE_OUT: bundleDir, OPENDOTS_BUILD_COMMIT: commit },
    inherit: true,
  });
  // 助手：packages/remote-helper 自己的 tsdown 配置（和 pnpm -F @opendots/remote-helper build 打的是同一份），扫描在下面和四个入口一起做
  await bundleHelper(bundleDir);
  // 独立构建强制来源/外部依赖审计，禁止平台凭据及供应商代码进入工具宿主。
  await buildToolHost(bundleDir);
  const haveWindows = opts.targets.includes("win-x64");
  if (haveWindows) await buildWindowsMxcBroker(bundleDir, { sdkManifest: false });
  const builtEntries = [...ENTRIES, ...(haveWindows ? ["windows-mxc-broker"] : [])];
  const produced = (await readdir(bundleDir)).sort();
  const expected = builtEntries.flatMap((e) => [`${e}.mjs`, `${e}.mjs.map`]).sort();
  if (produced.join(",") !== expected.join(",")) throw new Error(`tsdown 的产物不是预期的 ${expected.length} 个文件（是不是切出了共享块？）：${produced.join(", ")}`);
  const manifests = builtEntries.map((e) => readManifest(join(bundleDir, `${e}.mjs.map`), `${e}.mjs`));
  const packages = bundledPackages(manifests);
  for (const e of builtEntries) {
    const sz = (await stat(join(bundleDir, `${e}.mjs`))).size;
    const m = manifests.find((x) => x.artifact === `${e}.mjs`) as BundleManifest;
    log(`  ${e}.mjs ${sz} 字节，${m.sources.length} 个源文件，${packages.filter((p) => p.artifacts.includes(`${e}.mjs`)).length} 个 npm 包`);
  }
  log(`  一共 ${packages.length} 个 npm 包（名字@版本）`);

  step("3 产物扫描");
  const findings: Finding[] = [];
  for (const m of manifests) {
    findings.push(...scanBundle({ manifest: m, code: await readFile(join(bundleDir, m.artifact), "utf8"), repoRoot: REPO_SLASH }));
  }
  // runner 只能含 MIT 的 runner 自己的代码（9.1）：来源全在 packages/claude-runner/ 下。
  const runner = manifests.find((m) => m.artifact === "claude-runner.mjs") as BundleManifest;
  for (const s of runner.sources) {
    if (s !== null && !s.startsWith(`${REPO_SLASH}/packages/claude-runner/src/`)) {
      findings.push({ rule: "sdk-module", artifact: runner.artifact, line: null, text: `claude-runner.mjs 里有 runner 以外的模块：${s}`, sources: [s] });
    }
  }
  // 助手的来源审计（m7-spec 3.5）：只许助手自己的代码、zod 和 server 包里复用的那几个文件；只 import Node 内置模块
  const helper = manifests.find((m) => m.artifact === `${HELPER_ENTRY}.mjs`) as BundleManifest;
  findings.push(...helperForeignFindings(helper, await readFile(join(bundleDir, helper.artifact), "utf8")));
  if (findings.length > 0) {
    console.error(`产物扫描有 ${findings.length} 处发现：`);
    for (const l of formatFindings(findings)) console.error(l);
    problem(opts, `产物扫描有 ${findings.length} 处发现（${[...new Set(findings.map((f) => f.rule))].join("、")}）`);
  } else {
    log("  没有发现");
  }

  // ---- 4 网页 ----
  step("4 网页");
  const webDir = join(STAGE, "web");
  await cleanStage(webDir);
  const webFromVite = await buildWeb(REPO, webDir);
  log(`  网页依赖 ${webFromVite.length} 个：${webFromVite.map((w) => `${w.name}@${w.version}`).join("、")}`);

  // ---- 6 许可证原文（先查，缺了早停） ----
  step("6 许可证");
  const licenses = collectPackageLicenses(packages, join(PKG_DIR, "licenses"));
  const windowsSdkLicenses = haveWindows ? collectPackageLicenses((await collectWindowsMxcSdk(REPO)).packages, join(PKG_DIR, "licenses")) : [];
  const missing = [...licenses, ...windowsSdkLicenses].filter((l) => l.from === "missing");
  log(`  包自带 ${licenses.filter((l) => l.from === "package").length} 个，scripts/package/licenses/ 补的 ${licenses.filter((l) => l.from === "override").length} 个，缺 ${missing.length} 个`);
  if (missing.length > 0) {
    problem(opts, `缺许可证原文的包：${missing.map((l) => `${l.pkg.name}@${l.pkg.version}`).join("、")}（放进 scripts/package/licenses/<包名>@<版本>.txt）`);
  }
  // 网页依赖：vite 只认 license、licence、copying 开头的文件，它没给出原文的同样从 scripts/package/licenses/ 取
  const webLicenses = resolveWebLicenses(webFromVite, join(PKG_DIR, "licenses"));
  const webMissing = webLicenses.filter((w) => w.from === "missing");
  log(`  网页依赖 vite 给了原文的 ${webLicenses.filter((w) => w.from === "vite").length} 个，scripts/package/licenses/ 补的 ${webLicenses.filter((w) => w.from === "override").length} 个，缺 ${webMissing.length} 个`);
  if (webMissing.length > 0) {
    problem(opts, `缺许可证原文的网页依赖：${webMissing.map((w) => `${w.name}@${w.version}`).join("、")}（vite 没给出原文；放进 scripts/package/licenses/<包名>@<版本>.txt）`);
  }


  const ctx: BuildContext = {
    opts,
    version: VERSION,
    commit,
    commitTime,
    builtAt: new Date().toISOString(),
    pin,
    bundleDir,
    manifests,
    packages,
    findings,
    webDir,
    webLicenses,
    licenses,
    windowsSdkLicenses,
    sourceArchive,
  };

  const results: { target: Target; files: string[] }[] = [];
  const stagedTargets: { target: Target; top: string; parent: string; icon: string | null }[] = [];
  for (const target of opts.targets) {
    stagedTargets.push(await stageTarget(ctx, target));
  }

  // ---- 8 出包 ----
  step("8 出包");
  const label = `${VERSION}${dirty ? "-dirty" : ""}${incomplete.length > 0 ? "-incomplete" : ""}`;
  const outDir = join(RELEASE, label);
  await mkdir(outDir, { recursive: true });
  for (const s of stagedTargets) results.push({ target: s.target, files: await packTarget(ctx, s, outDir, label) });
  const srcOut = join(outDir, sourceArchive);
  await copyFile(join(sourceDir, sourceArchive), srcOut);
  const all = [...results.flatMap((r) => r.files), srcOut];
  const sums: string[] = [];
  for (const f of all) sums.push(`${(await digestFile(f)).sha256}  ${relative(outDir, f)}`);
  await writeFile(join(outDir, "SHA256SUMS.txt"), `${sums.join("\n")}\n`);
  log(`\n产物在 ${outDir}：`);
  for (const f of all) log(`  ${relative(outDir, f)}  ${(await stat(f)).size} 字节`);
  log("  SHA256SUMS.txt");
  if (incomplete.length > 0) {
    console.warn(`\n！！这份包不能发布（-incomplete），原因：\n${incomplete.map((r) => `  - ${r}`).join("\n")}`);
    return 3;
  }
  return 0;
}

/** 组装一个目标（第 2、5、6、7 步）。返回组装好的目录（parent/top）。 */
async function stageTarget(ctx: BuildContext, target: Target): Promise<{ target: Target; top: string; parent: string; icon: string | null }> {
  const { opts, version } = ctx;
  const win = target === "win-x64";
  step(`2 Node（${target}）`);
  const fetch: FetchLike | null = opts.offline ? null : (globalThis.fetch as unknown as FetchLike);
  const archive = await ensureNodeArchive({ pin: ctx.pin, target, cacheDir: CACHE, fetch, log: (l) => log(`  ${l}`) });

  step(`6 组装（${target}）`);
  const top = win ? `OpenDots-${version}-win-x64` : `opendots-${version}-linux-x64`;
  const parent = join(STAGE, target);
  await cleanStage(parent);
  const root = join(parent, top);
  await mkdir(root, { recursive: true });

  // node/：官方包去掉顶层目录，原样放，不删里面的文件（2.1）
  const nodeTop = nodeArchiveName(ctx.pin.version, target).replace(/\.(zip|tar\.xz)$/, "");
  await extractStripTop(archive, join(root, "node"), nodeTop);

  // app/
  const app = join(root, "app");
  await mkdir(app, { recursive: true });
  for (const e of ENTRIES) {
    await copyFile(join(ctx.bundleDir, `${e}.mjs`), join(app, `${e}.mjs`));
    await copyFile(join(ctx.bundleDir, `${e}.mjs.map`), join(app, `${e}.mjs.map`));
  }
  if (win) {
    for (const extension of ["mjs", "mjs.map"]) await copyFile(join(ctx.bundleDir, `windows-mxc-broker.${extension}`), join(app, `windows-mxc-broker.${extension}`));
    await stageWindowsMxcSdk(REPO, join(app, WINDOWS_MXC_SDK_DIRECTORY));
  }
  await copyFile(join(REPO, "packages", "claude-runner", "LICENSE"), join(app, "claude-runner.LICENSE"));
  // Include a standalone skill with the same reviewed chapters as the embedded guide.
  const guide = loadSource(REPO, ctx.commit);
  if (!matches(guide, ctx.commit)) throw new Error("配置技能或手册与本次构建不匹配");
  const skill = join(app, configSkillDir);
  await mkdir(join(skill, "references"), { recursive: true });
  for (const [file, content] of configSkillFiles(guide)) await writeFile(join(skill, file), content);
  // migrations/：S/db/migrate.ts 按目录读；拷完逐个核对和源码一字不差（m6-checks F2 第 2 条）
  const migSrc = join(REPO, "packages", "server", "src", "db", "migrations");
  const migs = (await readdir(migSrc)).filter((f) => f.endsWith(".sql")).sort();
  if (migs.length === 0) throw new Error(`${migSrc} 里没有 .sql`);
  await mkdir(join(app, "migrations"));
  for (const f of migs) {
    await copyFile(join(migSrc, f), join(app, "migrations", f));
    if (!(await readFile(join(migSrc, f))).equals(await readFile(join(app, "migrations", f)))) throw new Error(`迁移文件拷过去不一样：${f}`);
  }
  await cp(ctx.webDir, join(app, "web"), { recursive: true });
  if (existsSync(join(app, "web", ".vite"))) throw new Error("app/web/ 里有 .vite/");
  await writeBuildJson(ctx, root, target, win ? "zip" : "tar");

  // licenses/、source/
  const lic = join(root, "licenses");
  await mkdir(lic);
  await copyFile(join(REPO, "LICENSE"), join(lic, "COPYING"));
  await copyFile(join(REPO, "packages", "claude-runner", "LICENSE"), join(lic, "claude-runner.LICENSE"));
  await writeNotices(ctx, root, target, null);
  const nodeSha = ctx.pin.files[NODE_ARCHIVE_KEY[target]] as string;
  await writeFile(
    join(lic, "SOURCE.txt"),
    renderSourceInfo({
      version,
      commit: ctx.commit,
      dirty: ctx.opts.dirty && (await git(["status", "--porcelain"])) !== "",
      sourceArchive: ctx.sourceArchive,
      nodeVersion: ctx.pin.version,
      nodeFile: nodeArchiveName(ctx.pin.version, target),
      nodeSha256: nodeSha,
      target,
    }),
  );
  await mkdir(join(root, "source"));
  await copyFile(join(STAGE, "source", ctx.sourceArchive), join(root, "source", ctx.sourceArchive));

  let icon: string | null = null;
  if (win) {
    step("5 三个 exe");
    icon = await buildExes(ctx, root, parent);
  } else {
    // 启动脚本（2.3）
    const launcher = join(root, "opendots");
    await writeFile(launcher, linuxLauncher(version));
    await chmod(launcher, 0o755);
  }

  step(`7 自检（${target}）`);
  await selfCheck(ctx, root, target);
  return { target, top, parent, icon };
}

async function writeBuildJson(ctx: BuildContext, root: string, target: Target, channel: "installer" | "zip" | "tar"): Promise<void> {
  // 字段照 S/runtime/layout.ts 的 BuildInfo
  const info = {
    version: ctx.version,
    commit: ctx.commit,
    builtAt: ctx.builtAt,
    node: ctx.pin.version,
    platform: target === "win-x64" ? "win32" : "linux",
    arch: "x64",
    channel,
  };
  await writeFile(join(root, "app", "build.json"), `${JSON.stringify(info, null, 2)}\n`);
}

async function writeNotices(ctx: BuildContext, root: string, target: Target, innoLicense: string | null): Promise<void> {
  const nodeLicense = await readFile(join(root, "node", "LICENSE"), "utf8");
  const packages = new Map<string, PackageLicense>();
  for (const license of [...ctx.licenses, ...(target === "win-x64" ? ctx.windowsSdkLicenses : [])]) {
    const key = `${license.pkg.name}@${license.pkg.version}`, seen = packages.get(key);
    if (seen) seen.pkg.artifacts = [...new Set([...seen.pkg.artifacts, ...license.pkg.artifacts])];
    else packages.set(key, { ...license, pkg: { ...license.pkg, artifacts: [...license.pkg.artifacts] } });
  }
  const text = renderNotices({
    version: ctx.version,
    commit: ctx.commit,
    nodeVersion: ctx.pin.version,
    packages: [...packages.values()],
    web: ctx.webLicenses,
    adaptedNotices: await readFile(join(REPO, "THIRD_PARTY_NOTICES.md"), "utf8"),
    nodeLicense,
    innoLicense,
    nodeLicensePath: target === "win-x64" ? "node\\LICENSE" : "node/LICENSE",
  });
  await writeFile(join(root, "licenses", "THIRD_PARTY_NOTICES.txt"), text);
}

/**
 * 第 5 步：odjob.exe、od-sandbox.exe、OpenDots.exe，编完查 PE 子系统和引用表。返回托盘图标 OpenDots.ico 的位置（放在组装目录旁边，不进 zip，
 * 给 ISCC 的 OdIcon）；没有托盘时为 null。
 *   - odjob.exe：这里用 mcs 编 ODJOB_SOURCE。
 *   - od-sandbox.exe：用 mcs 编内置 Windows 沙箱的 ODSANDBOX_SOURCE。
 *   - OpenDots.exe：调 D 块的 <tray-dir>/build.sh（它生成 BuildInfo.cs，用 tools/ResGen.cs 写出图标、版本信息、清单的 .res
 *     再 -win32res 嵌进去，自己查 PE 子系统和引用表），拿回 OpenDots.exe 和 OpenDots.ico；build.sh 失败时整个构建失败。
 *     这里不再拼托盘的源文件和 mcs 参数，也不生成程序集特性（会和 BuildInfo.cs 重复）。
 *   - --prebuilt-exe（build-windows.ps1）：直接取目录里的 odjob.exe、od-sandbox.exe、OpenDots.exe、OpenDots.ico。
 * 下面的 PE 头、引用表检查对两条路都做（build.sh 自己也查，两道都留着）。
 */
async function buildExes(ctx: BuildContext, root: string, parent: string): Promise<string | null> {
  const { opts } = ctx;
  const odjob = join(root, "odjob.exe");
  const sandbox = join(root, "od-sandbox.exe");
  const tray = join(root, "OpenDots.exe");
  const icon = join(parent, "OpenDots.ico");
  let haveTray = false;

  if (opts.prebuiltExe !== undefined) {
    const pre = (f: string): string => join(opts.prebuiltExe as string, f);
    await copyFile(pre("odjob.exe"), odjob);
    await copyFile(pre("od-sandbox.exe"), sandbox);
    if (existsSync(pre("OpenDots.exe"))) {
      if (!existsSync(pre("OpenDots.ico"))) throw new Error(`${opts.prebuiltExe} 里有 OpenDots.exe，没有 OpenDots.ico（build-windows.ps1 的 ResGen 那一步写它）`);
      await copyFile(pre("OpenDots.exe"), tray);
      await copyFile(pre("OpenDots.ico"), icon);
      haveTray = true;
    }
    log(`  用 ${opts.prebuiltExe} 里预先编好的 exe`);
  } else {
    const envSh = requireToolchainEnv(opts.toolchainEnv, "编 odjob.exe、od-sandbox.exe、OpenDots.exe（mcs）");
    const csDir = join(STAGE, "csharp");
    await cleanStage(csDir);
    await mkdir(csDir, { recursive: true });
    const out1 = await compileCs(envSh, { out: odjob, sources: [writeOdjobSource(csDir, ODJOB_SOURCE)], target: "exe" });
    log(`  odjob.exe 编好${out1 ? `：${out1}` : ""}`);
    const outSandbox = await compileCs(envSh, { out: sandbox, sources: [writeWindowsSandboxSource(csDir, ODSANDBOX_SOURCE)], target: "exe", refs: ["System.dll", "System.Core.dll", "System.Web.Extensions.dll"] });
    log(`  od-sandbox.exe 编好${outSandbox ? `：${outSandbox}` : ""}`);

    const script = join(opts.trayDir, "build.sh");
    if (!existsSync(script)) {
      log(`  跳过 OpenDots.exe：没有 ${relative(REPO, script)}（D 块的托盘）`);
    } else {
      const trayOut = join(STAGE, "tray-build");
      await cleanStage(trayOut);
      // commit 照 build.sh 的默认值取前 12 位：OpenDots.exe 的 InformationalVersion、ProductVersion 是 <版本>+<12 位>
      const commit = trayCommit(ctx.commit);
      log(`  OpenDots.exe：bash ${relative(REPO, script)} --out ${relative(REPO, trayOut)} --version ${ctx.version} --commit ${commit}`);
      const t = await buildTrayWithScript({ envSh, trayDir: opts.trayDir, outDir: trayOut, version: ctx.version, commit });
      for (const l of t.output.split("\n")) log(`    | ${l}`);
      for (const f of [t.exe, t.ico]) if (!existsSync(f)) throw new Error(`${script} 退出码 0，但没有写出 ${f}`);
      await copyFile(t.exe, tray);
      await copyFile(t.ico, icon);
      haveTray = true;
    }
  }

  const checks: [string, number][] = [[odjob, SUBSYSTEM_CONSOLE], [sandbox, SUBSYSTEM_CONSOLE]];
  if (haveTray) checks.push([tray, SUBSYSTEM_GUI]);
  const problems: string[] = [];
  for (const [exe, want] of checks) {
    const info = readPeInfo(await readFile(exe));
    const name = relative(root, exe);
    log(`  ${name}：machine 0x${info.machine.toString(16)}，${info.pe32plus ? "PE32+" : "PE32"}，子系统 ${info.subsystem}，CLR ${info.clr ? "有" : "没有"}，${(await stat(exe)).size} 字节`);
    problems.push(...checkPe(info, want).map((p) => `${name}：${p}`));
    if (process.platform !== "win32" || opts.toolchainEnv !== null) {
      const refs = await assemblyRefs(requireToolchainEnv(opts.toolchainEnv, "查 exe 的引用表（monodis）"), exe);
      log(`    引用：${refs.map((r) => `${r.name} ${r.version} ${r.publicKey}`).join("；")}`);
      problems.push(...checkAssemblyRefs(refs).map((p) => `${name}：${p}`));
    } else {
      log("    （Windows 上没有 monodis，这里不查引用表；build-windows.ps1 编完已经用反射查过三个 exe 的引用表）");
    }
  }
  if (problems.length > 0) throw new Error(`exe 检查不过：\n${problems.map((p) => `  ${p}`).join("\n")}`);
  if (!haveTray) problem(opts, `没有 OpenDots.exe（没有 ${relative(REPO, join(opts.trayDir, "build.sh"))}）`);
  return haveTray ? icon : null;
}

/** 第 7 步：组装好的目录里每个 layout 路径都在（m6-spec 4.1）；本机平台的包再跑一下附带的 node 和 app/server.mjs --version。 */
async function selfCheck(ctx: BuildContext, root: string, target: Target): Promise<void> {
  const win = target === "win-x64";
  const need = [
    "app/server.mjs",
    "app/info-worker.mjs",
    "app/claude-runner.mjs",
    "app/opendots-mcp.mjs",
    "app/remote-helper.mjs",
    "app/builtin-toolhost.mjs",
    ...(win ? ["app/windows-mxc-broker.mjs", "app/windows-mxc-sdk/manifest.json", ...WINDOWS_MXC_REQUIRED_FILES.map(file => `app/windows-mxc-sdk/${file}`)] : []),
    "app/claude-runner.LICENSE",
    "app/build.json",
    "app/" + configSkillDir + "/SKILL.md",
    "app/web/index.html",
    "app/migrations",
    "licenses/COPYING",
    "licenses/THIRD_PARTY_NOTICES.txt",
    "licenses/claude-runner.LICENSE",
    "licenses/SOURCE.txt",
    `source/${ctx.sourceArchive}`,
    "node/LICENSE",
    ...(win ? ["node/node.exe", "node/node_modules/npm/bin/npm-cli.js", "odjob.exe", "od-sandbox.exe"] : ["node/bin/node", "node/lib/node_modules/npm/bin/npm-cli.js", "opendots"]),
  ];
  const lacking = need.filter((p) => !existsSync(join(root, ...p.split("/"))));
  if (lacking.length > 0) throw new Error(`组装好的目录缺：${lacking.join("、")}`);
  if (win) {
    const problems = await verifyPackagedWindowsMxcSdk(join(root, "app", WINDOWS_MXC_SDK_DIRECTORY));
    if (problems.length) throw new Error(problems.join("\n"));
  }
  if (existsSync(join(root, "app", "web", ".vite"))) throw new Error("app/web/ 里有 .vite/");
  const migCount = (await readdir(join(root, "app", "migrations"))).filter((f) => f.endsWith(".sql")).length;
  log(`  layout 路径都在（迁移 ${migCount} 个）`);
  // 只在构建机自己的平台上跑（别的平台的 node 跑不起来）
  if (isNativeTarget(target)) {
    const node = bundledNode(root, target);
    const v = (await run(node, ["--version"])).stdout.trim();
    if (v !== `v${ctx.pin.version}`) throw new Error(`附带的 node --version 是 ${v}，应该是 v${ctx.pin.version}`);
    log(`  附带的 node --version：${v}`);
    // 3.2 第 7 步：stdout 恰好是 `<版本号>\n`、退出码 0，否则构建失败（临时主目录、数据目录、端口 0，见 lib/self-check.ts）
    await checkServerVersion({ node, serverMjs: join(root, "app", "server.mjs"), expected: VERSION });
    log(`  node app/server.mjs --version：${VERSION}`);
    if (win) {
      await checkWindowsSandboxVersion({ executable: join(root, "od-sandbox.exe"), expected: ODSANDBOX_VERSION });
      log(`  od-sandbox.exe --version：ODSANDBOX ${ODSANDBOX_VERSION}（版本检查，不代替系统隔离探测）`);
    }
  } else {
    log(`  不是这台机器的平台（${process.platform}-${process.arch}），不跑附带的 node 和 app/server.mjs --version`);
  }
}

/** 第 8 步：出一个目标的包。 */
async function packTarget(ctx: BuildContext, s: { target: Target; top: string; parent: string; icon: string | null }, outDir: string, label: string): Promise<string[]> {
  const root = join(s.parent, s.top);
  const files: string[] = [];
  if (s.target === "linux-x64") {
    const out = join(outDir, `opendots-${label}-linux-x64.tar.gz`);
    await makeTarGz(s.parent, s.top, out, ctx.commitTime);
    files.push(out);
    return files;
  }
  // 压缩包版：channel=zip，许可证不含 Inno
  await writeBuildJson(ctx, root, s.target, "zip");
  await writeNotices(ctx, root, s.target, null);
  const zip = join(outDir, `OpenDots-${label}-win-x64.zip`);
  await makeZip(s.parent, s.top, zip, ctx.commitTime);
  files.push(zip);

  // 安装版：channel=installer，许可证加 Inno
  const iss = ctx.opts.iss;
  if (ctx.opts.noInno) {
    log("  跳过安装程序：--no-inno");
    return files;
  }
  if (!existsSync(iss)) {
    log(`  跳过安装程序：没有 ${relative(REPO, iss)}（F 块写）`);
    return files;
  }
  // opendots.iss 没有托盘编不了（#error）；--allow-incomplete 时只出压缩包
  if (!existsSync(join(root, "OpenDots.exe"))) {
    log("  跳过安装程序：没有 OpenDots.exe（托盘没编出来）");
    return files;
  }
  const winePrefix = ctx.opts.winePrefix ?? process.env.OPENDOTS_WINEPREFIX;
  // Windows 上直接跑本机的 ISCC.exe；别处在 wine 里跑，要环境文件
  const { envSh, license: innoLicensePath } = innoSetupPlan({ platform: process.platform, toolchainEnv: ctx.opts.toolchainEnv, winePrefix, innoLicense: ctx.opts.innoLicense });
  if (!existsSync(innoLicensePath)) throw new Error(`找不到 Inno 的 license.txt：${innoLicensePath}（--inno-license）`);
  await writeBuildJson(ctx, root, s.target, "installer");
  await writeNotices(ctx, root, s.target, await readFile(innoLicensePath, "utf8"));
  // 升级装完以后照这份清单删上一版留下的旧文件（opendots.iss 的 PruneOldFiles）；写在 stage 外面，免得它自己也被装进去
  const manifest = join(s.parent, "install-manifest.txt");
  log(`  文件清单 ${relative(REPO, manifest)}：${await writeInstallManifest(root, manifest)} 行`);
  // 3.2 第 8 步：OpenDots-<版本>-setup-win-x64.exe
  const baseName = `OpenDots-${label}-setup-win-x64`;
  const isccOpts = { iss, outDir, baseName, stage: root, version: ctx.version, commit: ctx.commit, icon: s.icon, manifest };
  const r =
    envSh === null
      ? await runIsccNative(isccOpts, ctx.opts.iscc ?? join(process.env["ProgramFiles"] ?? "C:\\Program Files", "Inno Setup 7", "ISCC.exe"))
      : await runIsccWine(isccOpts, { envSh, ...(winePrefix ? { winePrefix } : {}) });
  const tail = r.stdout.trim().split("\n").slice(-3).join(" / ");
  log(`  ISCC：${tail}`);
  const setup = join(outDir, `${baseName}.exe`);
  if (!existsSync(setup)) throw new Error(`ISCC 没有写出 ${setup}`);
  const info = readPeInfo(await readFile(setup));
  log(`  ${baseName}.exe：${info.pe32plus ? "PE32+" : "PE32"}，machine 0x${info.machine.toString(16)}，子系统 ${info.subsystem}`);
  files.push(setup);
  // 留在 stage 里的是压缩包版的样子，免得以后误拿
  await writeBuildJson(ctx, root, s.target, "zip");
  await writeNotices(ctx, root, s.target, null);
  return files;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (err) {
  if (err instanceof UsageError) {
    console.error(err.message);
    process.exitCode = 2;
  } else {
    console.error(`\n构建失败：${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}
