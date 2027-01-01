// SPDX-License-Identifier: GPL-3.0-or-later
// Windows 包在 Linux 上的静态检查（m6-spec 11.2 最后一段；G 块）。Windows 的 node.exe 在这里跑不起来，只查静态的东西：
//   1 目录结构（2.1、2.2，加上独立配置技能）：顶层、app/、licenses/、source/ 正好是预期清单；压缩包版没有 unins000.*，安装版有
//     unins000.exe、unins000.dat；app/web/ 里没有 .vite/
//   2 node/：和钉住哈希的官方 node-v<版本>-win-x64.zip 逐个文件一样（2.1：原样放，不删里面的文件）
//   3 exe：PE 子系统（托盘 2、odjob 3）、CLR 头、引用表只有 .NET Framework 的程序集（monodis），托盘的版本是 <版本>+<commit>；
//     安装版另查 unins000.exe 是 GUI 子系统的 PE、unins000.dat 不是空的
//   4 build.json 的字段（channel zip 或 installer、platform win32、node 是钉住的版本）
//   5 app/：迁移文件和源码一字不差，claude-runner.LICENSE 是 packages/claude-runner/LICENSE；独立配置技能和生成清单的正文逐字节一致
//   6 许可证（9.1、9.3）：COPYING、claude-runner.LICENSE、THIRD_PARTY_NOTICES.txt（模块清单里每个包一节、node\LICENSE；
//     Inno 那一节压缩包版没有、安装版有，给了 --inno-license 时附的是它的原文）、SOURCE.txt、源码包
//   7 产物扫描（3.2 第 3 步，第 13 节第 3、6 条）：六个 .mjs 照 build.ts 的规则再扫一遍（lib/scan.ts），runner 只含自己的代码；
//     传到 SSH 服务器上的助手 remote-helper.mjs 照 build.ts 做来源审计（m7-spec 3.5、21 B1：只含允许的来源、只 import Node 内置模块）
//   8 给了 --linux-tarball、commit 一样时：app/ 下除 build.json 以外的、许可证、源码包和 Linux 包逐字节一样
//     （Linux 包跑过冒烟，一样就说明 Windows 包里的 .mjs 是被冒烟过的那一份）
//
// 用法：node scripts/package/check-windows.ts <OpenDots-<版本>-win-x64.zip | 组装好的目录> [选项]
//       node scripts/package/check-windows.ts --installed <装好的目录> [选项]
//   --installed <目录>      安装程序装好的目录（channel installer，2.1）；smoke-wine.sh 第一次安装以后调。装好的目录里
//                          安装程序和托盘之间的过渡文件（first-run.json、node\node.exe.old-*，见 lib/package-check.ts）不算多出来的
//   --linux-tarball <文件>   和 Linux 包对照（第 8 项）；不给就不对照（不算跳过）
//   --inno-license <文件>    安装版：Inno 的 license.txt，查声明里附的是不是它；不给就只查有没有 Inno 那一节（不算跳过）
//   --toolchain-env <文件>   跑 monodis 的环境文件，和 build.ts 一样（不给时用环境变量 OPENDOTS_TOOLCHAIN_ENV；没有默认位置，
//                          样例 scripts/package/windows/toolchain-env.example.sh）。给了而文件不在算用法不对；两个都没给时
//                          退回 PATH 里的 monodis，PATH 里也没有就跳过引用表那一项
//   --strict               有跳过的项（缺 monodis、缓存里没有官方 Node 包、压缩包旁边没有 SHA256SUMS.txt、和 Linux 包的 commit
//                          不一样）也算没通过。smoke:package 带它
// 解压到临时目录（os.tmpdir() 下，结束时删掉）。退出码：0 通过，1 有不合格（--strict 时也包括有跳过的），2 用法不对。
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { toolHostForeignFindings } from "../../packages/builtin-toolhost/scripts/build-lib.ts";
import { helperForeignFindings } from "../../packages/remote-helper/scripts/build-lib.ts";
import { VERSION } from "../../packages/server/src/version.ts";
import { configSkillFiles, loadSource, matches } from "../../packages/server/src/agent-guide/source.ts";
import { extractStripTop, listTree } from "./lib/archive.ts";
import { assemblyRefs } from "./lib/csharp.ts";
import { checkConfigSkillContents } from "./lib/config-skill.ts";
import { run, TOOLCHAIN_ENV_EXAMPLE, TOOLCHAIN_ENV_VAR, toolchainEnvFromEnv, toolchainEnvProblem } from "./lib/exec.ts";
import { bundledPackages, manifestFromMap, type BundleManifest, type SourceMapJson } from "./lib/manifest.ts";
import { digestFile, nodeArchiveName, nodeCachePath, NODE_ARCHIVE_KEY, parseNodePin } from "./lib/node-dist.ts";
import {
  checkBuildJson,
  checkNotices,
  checkSourceArchiveList,
  checkSourceInfo,
  checkTrayVersion,
  checkWinLayout,
  checkZipEntries,
  diffHashes,
  WINDOWS_ENTRY_NAMES,
  runnerForeignSources,
  sumFor,
  transientEntries,
  type WinChannel,
} from "./lib/package-check.ts";
import { checkAssemblyRefs, checkPe, parseMonodisAssemblyRefs, readPeInfo, SUBSYSTEM_CONSOLE, SUBSYSTEM_GUI, type AssemblyRef } from "./lib/pe.ts";
import { formatFindings, scanBundle, type Finding } from "./lib/scan.ts";
import { windowsMxcBrokerFindings } from "./lib/windows-mxc-broker-build.ts";
import { collectWindowsMxcSdk, verifyPackagedWindowsMxcSdk, WINDOWS_MXC_SDK_DIRECTORY } from "./lib/windows-mxc-sdk.ts";

const REPO = resolve(fileURLToPath(new URL("../../", import.meta.url)));
const REPO_SLASH = REPO.replaceAll("\\", "/");
const PKG_DIR = join(REPO, "scripts", "package");
/** build.ts 打包时 .map 在 release/.stage/bundle/，sources 是相对那里写的（../../../packages/…），包里的 .map 原样拷过去，要按那里解。 */
const MAP_BASE = join(REPO, "release", ".stage", "bundle");

class UsageError extends Error {}

let failed = 0;
const skipped: string[] = [];
function report(what: string, problems: readonly string[]): void {
  if (problems.length === 0) {
    console.log(`    ok  ${what}`);
    return;
  }
  failed++;
  console.log(`    不对 ${what}`);
  for (const p of problems) console.log(`         - ${p}`);
}
/** 该查、没查成的（缺工具、缺缓存……）：--strict 时算没通过。 */
function skip(what: string, why: string): void {
  skipped.push(what);
  console.log(`    跳过 ${what}：${why}`);
}
/** 没要求查的（可选的对照没给参数）：不算跳过。 */
function notAsked(what: string, why: string): void {
  console.log(`    没要求 ${what}：${why}`);
}
const section = (s: string): void => console.log(`\n  -- ${s}`);

async function sha256(file: string): Promise<string> {
  return createHash("sha256").update(await readFile(file)).digest("hex");
}

/** dir 下（或 dir 下的 sub 里）每个文件的哈希，键是相对 dir 的路径。 */
async function hashTree(dir: string, sub: readonly string[] = [""]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const s of sub) {
    const base = s === "" ? dir : join(dir, s);
    if (!existsSync(base)) continue;
    if (statSync(base).isFile()) {
      out.set(s, await sha256(base));
      continue;
    }
    for (const rel of await listTree(base)) {
      if (rel.endsWith("/")) continue;
      out.set(s === "" ? rel : `${s}/${rel}`, await sha256(join(base, rel)));
    }
  }
  return out;
}

interface Args {
  input: string;
  installed: boolean;
  linuxTarball: string | null;
  innoLicense: string | null;
  /** --toolchain-env 或 OPENDOTS_TOOLCHAIN_ENV；都没给为 null（退回 PATH 里的 monodis）。 */
  toolchainEnv: string | null;
  strict: boolean;
}

function parseArgs(argv: string[]): Args {
  let input: string | null = null;
  let installed = false;
  let linuxTarball: string | null = null;
  let innoLicense: string | null = null;
  let toolchainEnv = toolchainEnvFromEnv();
  let strict = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    const value = (): string => {
      const v = argv[++i];
      if (v === undefined) throw new UsageError(`${a} 要一个值`);
      return resolve(v);
    };
    if (a === "--linux-tarball") linuxTarball = value();
    else if (a === "--inno-license") innoLicense = value();
    else if (a === "--toolchain-env") toolchainEnv = value();
    else if (a === "--strict") strict = true;
    else if (a === "--installed") {
      if (input !== null) throw new UsageError("--installed 和压缩包、组装目录只能给一个");
      installed = true;
      input = value();
    } else if (a.startsWith("--")) throw new UsageError(`不认识的参数：${a}`);
    else if (input === null) input = resolve(a);
    else throw new UsageError(`多了一个参数：${a}`);
  }
  if (input === null) throw new UsageError("用法：node scripts/package/check-windows.ts <OpenDots-<版本>-win-x64.zip | 组装好的目录 | --installed 装好的目录> [--linux-tarball <tar.gz>] [--inno-license <license.txt>] [--toolchain-env <env.sh>] [--strict]");
  if (!existsSync(input)) throw new UsageError(`没有 ${input}`);
  if (installed && !statSync(input).isDirectory()) throw new UsageError(`--installed 要一个目录：${input}`);
  for (const f of [linuxTarball, innoLicense]) if (f !== null && !existsSync(f)) throw new UsageError(`没有 ${f}`);
  if (innoLicense !== null && !installed) throw new UsageError("--inno-license 只对 --installed 有用（压缩包版没有 Inno 的东西）");
  // 给了环境文件而它不在：说明配错了，不悄悄退回 PATH 里的 monodis
  if (toolchainEnv !== null) {
    const problem = toolchainEnvProblem(toolchainEnv, "查 exe 的引用表（monodis）");
    if (problem !== null) throw new UsageError(problem);
  }
  return { input, installed, linuxTarball, innoLicense, toolchainEnv, strict };
}

/**
 * monodis --assemblyref：给了环境文件时和 build.ts 一样走工具链的环境（lib/csharp.ts）；没给时退回 PATH 里的 monodis
 * （HOME 换成临时目录）。都没有时为 null。
 */
async function monodisRefs(args: Args, scratch: string): Promise<{ how: string; refs: (exe: string) => Promise<AssemblyRef[]> } | null> {
  const envSh = args.toolchainEnv;
  if (envSh !== null) return { how: `工具链环境 ${envSh}`, refs: (exe) => assemblyRefs(envSh, exe) };
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(scratch, "mono-home"), XDG_CONFIG_HOME: join(scratch, "mono-home", ".config") };
  const found = (await run("sh", ["-c", "command -v monodis"], { allowFail: true, env })).stdout.trim();
  if (found === "") return null;
  return { how: `PATH 里的 ${found}（没给 --toolchain-env、${TOOLCHAIN_ENV_VAR}）`, refs: async (exe) => parseMonodisAssemblyRefs((await run("monodis", ["--assemblyref", exe], { env })).stdout) };
}

async function main(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  const { input, linuxTarball } = args;
  const channel: WinChannel = args.installed ? "installer" : "zip";
  const t0 = Date.now();
  const pin = parseNodePin(JSON.parse(readFileSync(join(PKG_DIR, "node.json"), "utf8")));
  const top = `OpenDots-${VERSION}-win-x64`;
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "od-check-win-")));
  try {
    // ---- 0 压缩包、目录 ----
    let root: string;
    if (args.installed) {
      root = input;
      section(`装好的目录 ${root}（安装版，channel installer）`);
    } else if (statSync(input).isDirectory()) {
      root = input;
      section(`组装好的目录 ${root}`);
      report(`顶层目录名是 ${top}`, basename(root) === top ? [] : [`是 ${basename(root)}`]);
    } else {
      section(`压缩包 ${input}`);
      const names = (await run("unzip", ["-Z1", input])).stdout.split("\n").filter((l) => l !== "");
      report(`${names.length} 个条目都在 ${top}/ 下，没有绝对路径、..、反斜杠`, checkZipEntries(names, top));
      const sumsFile = join(dirname(input), "SHA256SUMS.txt");
      if (existsSync(sumsFile)) {
        const want = sumFor(readFileSync(sumsFile, "utf8"), basename(input));
        const got = await sha256(input);
        report(`和同目录 SHA256SUMS.txt 里记的哈希一样（${got.slice(0, 16)}…）`, want === got ? [] : [`SHA256SUMS.txt 里是 ${want ?? "没有这一行"}`]);
      } else skip("SHA256SUMS.txt 的哈希", "同目录没有 SHA256SUMS.txt");
      await run("unzip", ["-q", input, "-d", join(scratch, "zip")]);
      root = join(scratch, "zip", top);
    }
    const all = await listTree(root);
    // 装好的目录：安装程序和托盘之间的过渡文件不算（lib/package-check.ts 的 INSTALLED_TRANSIENT）
    const transient = args.installed ? transientEntries(all) : [];
    if (transient.length > 0) console.log(`    注意 不算进去的过渡文件（6.4 的 first-run.json、7.2 改名让路的 node.exe）：${transient.join("、")}`);
    const entries = all.filter((e) => !transient.includes(e));

    // ---- 1 目录 ----
    section("1 目录结构（2.1、2.2）");
    const migSrc = join(REPO, "packages", "server", "src", "db", "migrations");
    const migrations = (await listTree(migSrc)).filter((f) => f.endsWith(".sql"));
    const guide = loadSource(REPO, "source");
    if (!matches(guide)) throw new Error("配置技能或手册与本次核验源码的审阅指纹不匹配");
    const skillFiles = configSkillFiles(guide);
    report(
      `顶层 OpenDots.exe、odjob.exe、od-sandbox.exe、node\\、app\\、licenses\\、source\\，${args.installed ? "安装版有 unins000.exe、unins000.dat" : "没有 unins000.*"}；app\\ 六个 .mjs 和 .map（含 SSH 服务器上的助手 remote-helper.mjs）、${migrations.length} 个迁移、web\\（没有 .vite\\）、独立配置技能的精确清单`,
      checkWinLayout(entries, { version: VERSION, channel, migrations, configSkillFiles: [...skillFiles.keys()] }),
    );

    // ---- 2 node ----
    section(`2 node\\（官方 ${nodeArchiveName(pin.version, "win-x64")} 原样放）`);
    const official = nodeCachePath(join(REPO, "release", ".cache"), pin.version, nodeArchiveName(pin.version, "win-x64"));
    if (!existsSync(official)) skip("和官方包逐个文件对照", `release/.cache/ 里没有 ${basename(official)}`);
    else {
      const d = await digestFile(official);
      const pinned = pin.files[NODE_ARCHIVE_KEY["win-x64"]];
      report(`缓存里的官方包的哈希是 node.json 钉住的（${d.sha256.slice(0, 16)}…）`, d.sha256 === pinned ? [] : [`是 ${d.sha256}，钉住的是 ${pinned}`]);
      const offDir = join(scratch, "node-official");
      await extractStripTop(official, offDir, nodeArchiveName(pin.version, "win-x64").replace(/\.zip$/, ""));
      const a = await hashTree(offDir);
      const b = await hashTree(join(root, "node"));
      for (const t of transient) if (t.startsWith("node/")) b.delete(t.slice("node/".length));
      report(`node\\ 的 ${b.size} 个文件和官方包逐字节一样，一个不少、一个不多`, diffHashes(a, b, ["官方包", "node\\ "]));
    }

    // ---- 3 exe ----
    section("3 exe（3.2 第 5 步、9.1）");
    const buildJson = JSON.parse(readFileSync(join(root, "app", "build.json"), "utf8")) as { commit?: unknown };
    const commit = typeof buildJson.commit === "string" ? buildJson.commit : "";
    const monodis = await monodisRefs(args, scratch);
    for (const [exe, want, label] of [
      ["OpenDots.exe", SUBSYSTEM_GUI, "托盘，GUI"],
      ["odjob.exe", SUBSYSTEM_CONSOLE, "Job 小程序，控制台"],
      ["od-sandbox.exe", SUBSYSTEM_CONSOLE, "内置 Agent 沙箱启动器，控制台"],
    ] as const) {
      const buf = await readFile(join(root, exe));
      const info = readPeInfo(buf);
      report(`${exe}：子系统 ${info.subsystem}（${label}），${info.clr ? "有" : "没有"} CLR 头，${buf.length} 字节`, checkPe(info, want));
      if (monodis !== null) {
        const refs = await monodis.refs(join(root, exe));
        report(`${exe} 的引用表只有 .NET Framework 4.x 的程序集：${refs.map((r) => r.name).join("、")}（monodis：${monodis.how}）`, checkAssemblyRefs(refs));
      } else skip(`${exe} 的引用表`, `没给 mono 的环境文件，PATH 里也没有 monodis：用 --toolchain-env <文件> 或环境变量 ${TOOLCHAIN_ENV_VAR} 指定（照 ${TOOLCHAIN_ENV_EXAMPLE} 写），或者把 mono-devel 的 monodis 放进 PATH`);
    }
    report(`OpenDots.exe 的版本是 ${VERSION}+${commit.slice(0, 12)}（和 build.json 的 commit 对得上）`, checkTrayVersion(await readFile(join(root, "OpenDots.exe")), VERSION, commit));
    if (args.installed) {
      const un = join(root, "unins000.exe");
      const dat = join(root, "unins000.dat");
      const problems: string[] = [];
      let sub = "?";
      try {
        const info = readPeInfo(await readFile(un));
        sub = String(info.subsystem);
        if (info.subsystem !== SUBSYSTEM_GUI) problems.push(`unins000.exe 的子系统是 ${info.subsystem}，应该是 2（GUI）`);
      } catch (e) {
        problems.push(`unins000.exe：${(e as Error).message}`);
      }
      const datSize = existsSync(dat) ? statSync(dat).size : 0;
      if (datSize === 0) problems.push("unins000.dat 不在或是空的");
      report(`Inno 的卸载程序：unins000.exe 是 PE（子系统 ${sub}，GUI），unins000.dat ${datSize} 字节`, problems);
    }

    // ---- 4 build.json ----
    section("4 app\\build.json");
    report(`字段齐、version ${VERSION}、node ${pin.version}、platform win32、arch x64、channel ${channel}、commit ${commit.slice(0, 12)}…`, checkBuildJson(buildJson, { version: VERSION, node: pin.version, platform: "win32", channel }));

    // ---- 5 app ----
    section("5 app\\");
    report(`独立配置技能的 ${skillFiles.size} 个文件是 configSkillFiles 生成的正文，目录及文件均不使用链接`, await checkConfigSkillContents(root, skillFiles));
    const migDiff = diffHashes(await hashTree(migSrc), await hashTree(join(root, "app", "migrations")), ["源码", "包"]);
    report(`${migrations.length} 个迁移文件和 packages/server/src/db/migrations/ 一字不差`, migDiff);
    const runnerLicense = await sha256(join(REPO, "packages", "claude-runner", "LICENSE"));
    report("app\\claude-runner.LICENSE 是 packages/claude-runner/LICENSE", (await sha256(join(root, "app", "claude-runner.LICENSE"))) === runnerLicense ? [] : ["内容不同"]);

    // ---- 6 许可证 ----
    section("6 许可证（9.1、9.3）");
    report("licenses\\COPYING 是仓库的 LICENSE（GPL-3.0 全文）", (await sha256(join(root, "licenses", "COPYING"))) === (await sha256(join(REPO, "LICENSE"))) ? [] : ["内容不同"]);
    report("licenses\\claude-runner.LICENSE 是 packages/claude-runner/LICENSE", (await sha256(join(root, "licenses", "claude-runner.LICENSE"))) === runnerLicense ? [] : ["内容不同"]);
    const manifests: BundleManifest[] = WINDOWS_ENTRY_NAMES.map((e) => manifestFromMap(JSON.parse(readFileSync(join(root, "app", `${e}.mjs.map`), "utf8")) as SourceMapJson, MAP_BASE, `${e}.mjs`));
    let packages: { name: string; version: string }[] | null = null;
    try {
      const sdkRoot = join(root, "app", WINDOWS_MXC_SDK_DIRECTORY);
      report("Windows MXC SDK 全部 JS、DLL 与原生 addon 的清单及哈希", await verifyPackagedWindowsMxcSdk(sdkRoot));
      packages = [...new Map([...bundledPackages(manifests), ...(await collectWindowsMxcSdk(sdkRoot)).packages].map(pkg => [`${pkg.name}@${pkg.version}`, pkg])).values()];
    } catch (e) {
      report("按模块清单找打进去的包", [`${(e as Error).message}（不是在这个仓库、这份依赖上出的包？）`]);
    }
    if (packages !== null) {
      const innoText = args.innoLicense !== null ? readFileSync(args.innoLicense, "utf8") : undefined;
      report(
        `THIRD_PARTY_NOTICES.txt：版本和 commit、node\\LICENSE 的位置和全文、模块清单里 ${packages.length} 个包每个一节且不缺原文、${args.installed ? `有 Inno 那一节${innoText !== undefined ? `（附的是 ${args.innoLicense} 的原文）` : ""}（安装版）` : "没有 Inno（压缩包版）"}`,
        checkNotices(readFileSync(join(root, "licenses", "THIRD_PARTY_NOTICES.txt"), "utf8"), {
          version: VERSION,
          commit,
          nodeVersion: pin.version,
          packages,
          nodeLicense: readFileSync(join(root, "node", "LICENSE"), "utf8"),
          nodeLicensePath: "node\\LICENSE",
          channel,
          ...(innoText !== undefined ? { innoLicense: innoText } : {}),
        }),
      );
      if (args.installed && innoText === undefined) notAsked("Inno 那一节附的是不是 Inno 的 license.txt 原文", "没给 --inno-license");
    }
    const sourceArchive = `opendots-${VERSION}-source.tar.gz`;
    report(
      "SOURCE.txt：版本、commit、源码包、官方 Node 的文件名和钉住的哈希",
      checkSourceInfo(readFileSync(join(root, "licenses", "SOURCE.txt"), "utf8"), {
        version: VERSION,
        commit,
        sourceArchive,
        nodeFile: nodeArchiveName(pin.version, "win-x64"),
        nodeSha256: pin.files[NODE_ARCHIVE_KEY["win-x64"]] as string,
      }),
    );
    const srcList = (await run("tar", ["-tzf", join(root, "source", sourceArchive)])).stdout.split("\n").filter((l) => l !== "");
    report(`source\\${sourceArchive}：${srcList.length} 个条目，带源码、锁文件、构建脚本、托盘源码`, checkSourceArchiveList(srcList, VERSION));

    // ---- 7 扫描 ----
    section("7 产物扫描（3.2 第 3 步，第 13 节第 3、6 条）");
    const findings: Finding[] = [];
    for (const m of manifests) findings.push(...scanBundle({ manifest: m, code: readFileSync(join(root, "app", m.artifact), "utf8"), repoRoot: REPO_SLASH }));
    report(`六个 .mjs 没有 SDK 的模块和特征串、import.meta.main、主模块判断、指向 .ts 的路径、按产物位置拼的 new URL`, formatFindings(findings).map((l) => l.trim()));
    const runner = manifests.find((m) => m.artifact === "claude-runner.mjs") as BundleManifest;
    const foreign = runnerForeignSources(runner, REPO_SLASH);
    report(`claude-runner.mjs 的 ${runner.sources.filter((s) => s !== null).length} 个来源都在 packages/claude-runner/src/ 下（只含 MIT 的 runner 代码）`, foreign.map((s) => `runner 以外的模块：${s}`));
    const helper = manifests.find((m) => m.artifact === "remote-helper.mjs") as BundleManifest;
    report(
      `remote-helper.mjs 的 ${helper.sources.filter((s) => s !== null).length} 个来源都是允许的（助手自己的代码、zod、server 包里复用的那几个文件），只 import Node 内置模块`,
      formatFindings(helperForeignFindings(helper, readFileSync(join(root, "app", helper.artifact), "utf8"))).map((l) => l.trim()),
    );

    const toolHost = manifests.find((m) => m.artifact === "builtin-toolhost.mjs") as BundleManifest;
    report("builtin-toolhost.mjs 仅含工具宿主及允许的进程模块，只 import Node 内置模块", formatFindings(toolHostForeignFindings(toolHost, readFileSync(join(root, "app", toolHost.artifact), "utf8"), REPO_SLASH)).map((l) => l.trim()));
    const broker = manifests.find(m => m.artifact === "windows-mxc-broker.mjs")!;
    report("Windows MXC broker 不捆 SDK 或其他平台模块", windowsMxcBrokerFindings(broker, readFileSync(join(root, "app", broker.artifact), "utf8")));

    // ---- 8 和 Linux 包对照 ----
    section("8 和 Linux 包对照");
    if (linuxTarball === null) notAsked("和 Linux 包对照", "没给 --linux-tarball");
    else {
      const lx = join(scratch, "linux");
      mkdirSync(lx, { recursive: true });
      await run("tar", ["-xzf", linuxTarball, "-C", lx]);
      const lroot = join(lx, `opendots-${VERSION}-linux-x64`);
      const lcommit = (JSON.parse(readFileSync(join(lroot, "app", "build.json"), "utf8")) as { commit?: unknown }).commit;
      if (lcommit !== commit) skip("和 Linux 包逐字节对照", `两个包的 commit 不一样（Windows ${commit.slice(0, 12)}，Linux ${String(lcommit).slice(0, 12)}）`);
      else {
        const appParts = (await listTree(join(root, "app"))).filter((r) => !r.includes("/") || r.endsWith("/")).map((r) => r.replace(/\/$/, "")).filter((r) => r !== "build.json" && !r.startsWith("windows-mxc-"));
        const sub = [...appParts.map((r) => `app/${r}`), "licenses/COPYING", "licenses/claude-runner.LICENSE", `source/${sourceArchive}`];
        const [w, l] = await Promise.all([hashTree(root, sub), hashTree(lroot, sub)]);
        report(`commit 一样（${commit.slice(0, 12)}），app\\ 下除 build.json 以外的 ${w.size} 个文件、许可证、源码包和跑过冒烟的 Linux 包逐字节一样`, diffHashes(w, l, ["Windows 包", "Linux 包"]));
      }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  const strictFail = args.strict && skipped.length > 0;
  const verdict = failed === 0 && !strictFail ? "通过" : failed > 0 ? `有 ${failed} 项不对` : "没通过";
  const skipNote = skipped.length > 0 ? `（跳过 ${skipped.length} 项：${skipped.join("、")}${strictFail ? "；--strict：有跳过的就不算通过" : ""}）` : "";
  console.log(`\n  Windows 包（${args.installed ? "装好的安装版" : "压缩包版"}）的静态检查${verdict}${skipNote}，用了 ${((Date.now() - t0) / 1000).toFixed(1)} 秒`);
  return failed === 0 && !strictFail ? 0 : 1;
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
