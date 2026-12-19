// SPDX-License-Identifier: GPL-3.0-or-later
// 许可证文件（m6-spec 9.1、9.3）：THIRD_PARTY_NOTICES.txt 和 SOURCE.txt。
//
// THIRD_PARTY_NOTICES.txt 是第三方许可证的唯一来源：rolldown 会去掉依赖文件头的普通版权注释（m6-checks F3），
// 所以每个包的许可证原文都从包目录里取（LICENSE、LICENCE、COPYING、NOTICE、THIRD_PARTY_NOTICES，含目录），
// npm 包里没带的，从 scripts/package/licenses/<包名>@<版本>.txt 取（人从源码仓库取原文提交进来）。只有 NOTICE、THIRD_PARTY_NOTICES
// 这种附带文件、没有 LICENSE/LICENCE/COPYING 的，不算自带了许可证，同样从 override 取（附带文件照样收）。
// 网页依赖的原文是 vite build.license 给的；vite 只认 license、licence、copying 开头的文件，它没给出原文的也从 override 取。
// 两处都没有就算缺：构建失败（不变量 7），除非带 --allow-incomplete（产物名加 -incomplete，不能发布）。
// 缺原文的在 THIRD_PARTY_NOTICES.txt 里一律标 MISSING_LICENSE，package-check.ts 的 checkNotices 按它查。
//
// 内容：打进 server.mjs、info-worker.mjs、claude-runner.mjs、opendots-mcp.mjs、remote-helper.mjs 的 npm 包（按模块清单），网页依赖
// （vite build.license 的 JSON），仓库里 THIRD_PARTY_NOTICES.md 记的第三方代码（改编进源码的、只随源码包分发的生成代码），
// Inno Setup（只在安装版里），Node.js 的 LICENSE。
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { BundledPackage } from "./manifest.ts";

/** 包目录顶层里算许可证的文件名（不区分大小写）。.js、.ts、.json 这种代码文件不算。 */
const LICENSE_NAME = /^(licen[cs]e|copying|notice|third[-_]party[-_]notices)([-_.][^/]*)?$/i;
const CODE_EXT = /\.(js|cjs|mjs|ts|cts|mts|json|map|d\.ts)$/i;
/** 算包"自带了许可证"的文件（相对包目录的路径开头）。NOTICE、THIRD_PARTY_NOTICES 只是附带文件，单有它们不算。 */
const OWN_LICENSE = /^(licen[cs]e|copying)/i;

/** THIRD_PARTY_NOTICES.txt 里缺原文的标记（npm 包、网页依赖都用这一种；package-check.ts 的 checkNotices 按它查）。 */
export const MISSING_LICENSE = "！！缺许可证原文";

export interface LicenseFile {
  /** 相对包目录的路径。 */
  name: string;
  text: string;
}

export interface PackageLicense {
  pkg: BundledPackage;
  /** "package"：包自带；"override"：scripts/package/licenses/ 里的；"missing"：都没有。 */
  from: "package" | "override" | "missing";
  files: LicenseFile[];
}

/** 文件系统的读法（单测注入）。 */
export interface LicenseFs {
  readdir(dir: string): string[];
  isDir(path: string): boolean;
  readFile(path: string): string;
  exists(path: string): boolean;
}

export const nodeFs: LicenseFs = {
  readdir: (d) => readdirSync(d).sort(),
  isDir: (p) => statSync(p).isDirectory(),
  readFile: (p) => readFileSync(p, "utf8"),
  exists: (p) => {
    try {
      statSync(p);
      return true;
    } catch {
      return false;
    }
  },
};

/** 包目录顶层的许可证文件；THIRD_PARTY_NOTICES 这种目录里的文件也收（pi-schema 抄的 TypeBox 许可证就在那里）。 */
export function findLicenseFiles(dir: string, fs: LicenseFs): LicenseFile[] {
  const out: LicenseFile[] = [];
  for (const name of fs.readdir(dir)) {
    if (!LICENSE_NAME.test(name) || CODE_EXT.test(name)) continue;
    const p = join(dir, name);
    if (fs.isDir(p)) {
      for (const inner of fs.readdir(p)) {
        const ip = join(p, inner);
        if (!fs.isDir(ip)) out.push({ name: `${name}/${inner}`, text: fs.readFile(ip) });
      }
    } else {
      out.push({ name, text: fs.readFile(p) });
    }
  }
  return out;
}

/** scripts/package/licenses/ 里这个包的文件名：<包名>@<版本>.txt（带 @ 的包名就是子目录）。 */
export function overrideLicensePath(overrideDir: string, name: string, version: string): string {
  return join(overrideDir, `${name}@${version}.txt`);
}

/** 声明里写的 override 文件名（相对仓库根目录）。 */
function overrideLabel(name: string, version: string): string {
  return `scripts/package/licenses/${name}@${version}.txt`;
}

/** 给每个包找许可证原文。 */
export function collectPackageLicenses(pkgs: readonly BundledPackage[], overrideDir: string, fs: LicenseFs = nodeFs): PackageLicense[] {
  return pkgs.map((pkg) => {
    const own = findLicenseFiles(pkg.dir, fs);
    // 只有 NOTICE、THIRD_PARTY_NOTICES（抄来的别人的代码）、没有自己的 LICENSE/LICENCE/COPYING 时，自己的要从 override 取；
    // 附带文件在哪种情况下都留着。
    const hasOwn = own.some((f) => OWN_LICENSE.test(f.name));
    const ov = overrideLicensePath(overrideDir, pkg.name, pkg.version);
    if (hasOwn) return { pkg, from: "package", files: own };
    if (fs.exists(ov)) return { pkg, from: "override", files: [{ name: overrideLabel(pkg.name, pkg.version), text: fs.readFile(ov) }, ...own] };
    return { pkg, from: "missing", files: own };
  });
}

/** vite build.license 的 JSON 一项（m6-checks F4）。 */
export interface WebLicense {
  name: string;
  version: string;
  identifier?: string;
  text?: string;
}

export function parseWebLicenses(json: unknown): WebLicense[] {
  if (!Array.isArray(json)) throw new Error("网页的 license.json 不是数组");
  return json.map((e: unknown, i) => {
    const o = e as Record<string, unknown>;
    if (typeof o?.name !== "string" || typeof o.version !== "string") throw new Error(`网页的 license.json 第 ${i + 1} 项没有 name 或 version`);
    const w: WebLicense = { name: o.name, version: o.version };
    if (typeof o.identifier === "string") w.identifier = o.identifier;
    if (typeof o.text === "string") w.text = o.text;
    return w;
  });
}

/** 网页依赖一项的许可证原文。 */
export interface WebNotice {
  name: string;
  version: string;
  identifier?: string;
  /** "vite"：vite build.license 给的；"override"：scripts/package/licenses/ 里的；"missing"：都没有。 */
  from: "vite" | "override" | "missing";
  /** from 为 "override" 时是那个文件（相对仓库根目录），其余为 null。 */
  file: string | null;
  /** 原文；缺的为 null。 */
  text: string | null;
}

/** 网页依赖：vite 没给出原文（或给的是空的）就取 scripts/package/licenses/<包名>@<版本>.txt，再没有算缺。 */
export function resolveWebLicenses(web: readonly WebLicense[], overrideDir: string, fs: LicenseFs = nodeFs): WebNotice[] {
  return web.map((w) => {
    const base: Pick<WebNotice, "name" | "version" | "identifier"> = { name: w.name, version: w.version };
    if (w.identifier !== undefined) base.identifier = w.identifier;
    if (w.text !== undefined && w.text.trim() !== "") return { ...base, from: "vite", file: null, text: w.text };
    const ov = overrideLicensePath(overrideDir, w.name, w.version);
    if (fs.exists(ov)) return { ...base, from: "override", file: overrideLabel(w.name, w.version), text: fs.readFile(ov) };
    return { ...base, from: "missing", file: null, text: null };
  });
}

export interface NoticesInput {
  version: string;
  commit: string;
  nodeVersion: string;
  packages: readonly PackageLicense[];
  web: readonly WebNotice[];
  /** 仓库根目录 THIRD_PARTY_NOTICES.md 的全文（OpenDots 的版权行，改编进源码、收进源码包的第三方代码）。 */
  adaptedNotices: string;
  /** Node 的 LICENSE 全文（附带的官方包里的）。 */
  nodeLicense: string;
  /** Inno Setup 的 license.txt；只给安装版，压缩包版为 null。 */
  innoLicense: string | null;
  /** Node 的 LICENSE 在安装目录里的位置（node\LICENSE 或 node/LICENSE）。 */
  nodeLicensePath: string;
}

const RULE = "=".repeat(78);
const SUB = "-".repeat(78);

/** 拼 THIRD_PARTY_NOTICES.txt。缺许可证的包也列出来，标 MISSING_LICENSE（只在 --allow-incomplete 时会走到）。 */
export function renderNotices(input: NoticesInput): string {
  const out: string[] = [];
  const npm = input.packages;
  out.push(
    `OpenDots ${input.version}（commit ${input.commit}）第三方声明 / Third-party notices`,
    RULE,
    "",
    "OpenDots Copyright (C) 2026 gao-gao-zai",
    "",
    "OpenDots 整体按 GPL-3.0-or-later 发布，全文见同目录的 COPYING。",
    "OpenDots.exe、odjob.exe、od-sandbox.exe 和 app/ 下的 server.mjs、info-worker.mjs、opendots-mcp.mjs、remote-helper.mjs（传到 SSH 服务器上的助手）、builtin-toolhost.mjs（轻量助手工具宿主）、Windows 专用 windows-mxc-broker.mjs 里我们自己的代码是 GPL-3.0-or-later；",
    "app/claude-runner.mjs 只含 claude-runner 自己的代码（MIT，见同目录的 claude-runner.LICENSE）。",
    `附带的 Node.js ${input.nodeVersion} 是官方原版，它的许可证（含 OpenSSL、ICU、V8、npm 等）在安装目录的 ${input.nodeLicensePath}，全文也附在本文件最后一节。`,
    "Claude Agent SDK 不在包里：第一次启用 Claude 时由附带的 npm 装到数据目录，按它自己的条款使用。",
    "Windows 内置 Agent 的 Microsoft MXC SDK 及原生依赖单独放在 app/windows-mxc-sdk/，其许可证同样列在下面；没有捆入服务或工具宿主。",
    "",
    "本文件由构建脚本按打包器的模块清单生成；各包的许可证原文取自包目录（网页依赖的经 vite 取），",
    "包里没带的取自源码仓库，见 scripts/package/licenses/。",
    "",
    "目录：",
    `  1. 打进 app/*.mjs 的 npm 包（${npm.length} 个）`,
    `  2. 网页依赖（app/web，${input.web.length} 个）`,
    "  3. OpenDots 源码里的第三方代码",
    ...(input.innoLicense !== null ? ["  4. Inno Setup（安装程序和卸载程序 unins000.exe）", "  5. Node.js"] : ["  4. Node.js"]),
    "",
  );

  out.push(RULE, `1. 打进 app/*.mjs 的 npm 包（${npm.length} 个）`, RULE, "");
  for (const p of npm) {
    out.push(SUB, `${p.pkg.name}@${p.pkg.version}${p.pkg.license ? `（${p.pkg.license}）` : ""}`, `用在：${p.pkg.artifacts.join("、")}`);
    if (p.from === "missing") out.push(`${MISSING_LICENSE}（这份包不能发布）`);
    for (const f of p.files) out.push("", `[${f.name}]`, "", f.text.trimEnd());
    out.push("");
  }

  const s2 = `2. 网页依赖（app/web，${input.web.length} 个）`;
  out.push(RULE, s2, RULE, "");
  for (const w of input.web) {
    out.push(SUB, `${w.name}@${w.version}${w.identifier ? `（${w.identifier}）` : ""}`);
    if (w.text === null) out.push(`${MISSING_LICENSE}（这份包不能发布）`);
    else out.push(...(w.file !== null ? ["", `[${w.file}]`] : []), "", w.text.trimEnd());
    out.push("");
  }

  out.push(RULE, "3. OpenDots 源码里的第三方代码（仓库根目录 THIRD_PARTY_NOTICES.md 原文）", RULE, "", input.adaptedNotices.trimEnd(), "");

  let n = 4;
  if (input.innoLicense !== null) {
    out.push(RULE, `${n}. Inno Setup（安装程序和卸载程序 unins000.exe）`, RULE, "", "https://jrsoftware.org/isinfo.php（下面是 Inno Setup 安装目录里 license.txt 的原文）", "", input.innoLicense.trimEnd(), "");
    n++;
  }
  out.push(RULE, `${n}. Node.js ${input.nodeVersion}（${input.nodeLicensePath} 原文）`, RULE, "", input.nodeLicense.trimEnd(), "");
  return `${out.join("\n")}\n`;
}

export interface SourceInfoInput {
  version: string;
  commit: string;
  dirty: boolean;
  sourceArchive: string;
  nodeVersion: string;
  nodeFile: string;
  nodeSha256: string;
  target: string;
}

/** licenses/SOURCE.txt（m6-spec 9.3）：对应源码在哪、怎么构建、附带的 Node 是哪个官方包。 */
export function renderSourceInfo(i: SourceInfoInput): string {
  return [
    `OpenDots ${i.version} 的对应源码 / Corresponding source`,
    RULE,
    "",
    `版本：${i.version}`,
    `commit：${i.commit}${i.dirty ? "（构建时工作区有未提交的改动，源码包是这个 commit 的内容，和二进制不完全对应；这份包不能发布）" : ""}`,
    `源码包：安装目录的 source/${i.sourceArchive}（由 git archive 从上述提交导出，包含源码、pnpm-lock.yaml、`,
    "        构建脚本 scripts/package/、托盘源码 native/windows/tray/ 和文档）。不含私有交接文档与原始探针日志。",
    "        发布目录中另附同一份源码包。",
    "",
    "怎么构建（选项和构建机的前置条件详见 scripts/package/build.ts 文件开头的说明）：",
    "  1. 装 Node 24.15 以上、pnpm（版本见 package.json 的 packageManager）、git。",
    "     Windows 包另要 mono 的 mcs、monodis 和 wine：写一个 sh 文件把它们放进 PATH，用 --toolchain-env <文件> 交给构建脚本",
    "     （也可以设环境变量 OPENDOTS_TOOLCHAIN_ENV；没有默认位置，两个都没给时构建脚本报错）。样例和要装什么见",
    "     scripts/package/windows/toolchain-env.example.sh、scripts/package/windows/README.md。托盘由 native/windows/tray/build.sh 在这个环境里编。",
    "     安装程序另要 Inno Setup 7（7.1.1），装在一个 wine 前缀的 C:\\Inno7：用 --wineprefix <目录> 指过去（也可以设",
    "     OPENDOTS_WINEPREFIX）；不给前缀时用上面那个 sh 文件里的 WINEPREFIX。Inno 的 license.txt 默认取这个前缀里的",
    "     C:\\Inno7\\license.txt，也可以用 --inno-license <文件> 给出。",
    "     不要安装程序就加 --no-inno。在 Windows 上可以改用 scripts/package/build-windows.ps1（.NET Framework 自带的 csc，不要 mono、wine）。",
    "  2. 解开源码包，在里面 git init 并提交一次（构建脚本要读 commit），或者直接从源码仓库取这个 commit。",
    "     前一种做法得到的是新的 commit：重新构建出的包里 app/build.json 等处写的 commit 会和原来的包不一样。",
    `  3. pnpm install --frozen-lockfile && pnpm package --target ${i.target}`,
    "",
    "附带的 Node.js 是官方原版，没有改过：",
    `  ${i.nodeFile}`,
    `  下载地址：https://nodejs.org/dist/v${i.nodeVersion}/${i.nodeFile}`,
    `  SHA-256：${i.nodeSha256}`,
    "  哈希钉在 scripts/package/node.json，钉的时候用 nodejs/release-keys 的 keyring 验过 SHASUMS256.txt 的签名（scripts/package/pin-node.ts）。",
    "",
  ].join("\n");
}
