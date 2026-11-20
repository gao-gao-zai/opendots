// SPDX-License-Identifier: GPL-3.0-or-later
// 许可证文件（m6-spec 9.1、9.3）：THIRD_PARTY_NOTICES.txt 和 SOURCE.txt。
//
// THIRD_PARTY_NOTICES.txt 是第三方许可证的唯一来源：rolldown 会去掉依赖文件头的普通版权注释（m6-checks F3），
// 所以每个包的许可证原文都从包目录里取（LICENSE、LICENCE、COPYING、NOTICE、THIRD_PARTY_NOTICES，含目录），
// npm 包里没带的，从 scripts/package/licenses/<包名>@<版本>.txt 取（人从源码仓库取原文提交进来）。
// 两处都没有就算缺：构建失败（不变量 7），除非带 --allow-missing-licenses（产物名加 -incomplete，不能发布）。
//
// 内容：打进 server.mjs、info-worker.mjs、claude-runner.mjs、opendots-mcp.mjs 的 npm 包（按模块清单），网页依赖
// （vite build.license 的 JSON），仓库里 THIRD_PARTY_NOTICES.md 记的改编代码，Inno Setup（只在安装版里），Node.js 的 LICENSE。
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { BundledPackage } from "./manifest.ts";

/** 包目录顶层里算许可证的文件名（不区分大小写）。.js、.ts、.json 这种代码文件不算。 */
const LICENSE_NAME = /^(licen[cs]e|copying|notice|third[-_]party[-_]notices)([-_.][^/]*)?$/i;
const CODE_EXT = /\.(js|cjs|mjs|ts|cts|mts|json|map|d\.ts)$/i;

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

/** 给每个包找许可证原文。 */
export function collectPackageLicenses(pkgs: readonly BundledPackage[], overrideDir: string, fs: LicenseFs = nodeFs): PackageLicense[] {
  return pkgs.map((pkg) => {
    const own = findLicenseFiles(pkg.dir, fs);
    // 包自带的只有 THIRD_PARTY_NOTICES（抄来的别人的代码）、没有自己的许可证时，自己的也要从 override 取。
    const hasOwn = own.some((f) => !/^third[-_]party/i.test(f.name));
    const ov = overrideLicensePath(overrideDir, pkg.name, pkg.version);
    if (hasOwn) return { pkg, from: "package", files: own };
    if (fs.exists(ov)) return { pkg, from: "override", files: [{ name: `scripts/package/licenses/${pkg.name}@${pkg.version}.txt`, text: fs.readFile(ov) }, ...own] };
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

export interface NoticesInput {
  version: string;
  commit: string;
  nodeVersion: string;
  packages: readonly PackageLicense[];
  web: readonly WebLicense[];
  /** 仓库根目录 THIRD_PARTY_NOTICES.md 的全文（改编进源码的第三方代码）。 */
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

/** 拼 THIRD_PARTY_NOTICES.txt。缺许可证的包也列出来，写明"缺原文"（只在 --allow-missing-licenses 时会走到）。 */
export function renderNotices(input: NoticesInput): string {
  const out: string[] = [];
  const npm = input.packages;
  out.push(
    `OpenDots ${input.version}（commit ${input.commit}）第三方声明 / Third-party notices`,
    RULE,
    "",
    "OpenDots 整体按 GPL-3.0-or-later 发布，全文见同目录的 COPYING。",
    "OpenDots.exe、odjob.exe 和 app/ 下的 server.mjs、info-worker.mjs、opendots-mcp.mjs 里我们自己的代码是 GPL-3.0-or-later；",
    "app/claude-runner.mjs 只含 claude-runner 自己的代码（MIT，见同目录的 claude-runner.LICENSE）。",
    `附带的 Node.js ${input.nodeVersion} 是官方原版，它的许可证（含 OpenSSL、ICU、V8、npm 等）在安装目录的 ${input.nodeLicensePath}，全文也附在本文件最后一节。`,
    "Claude Agent SDK 不在包里：第一次启用 Claude 时由附带的 npm 装到数据目录，按它自己的条款使用。",
    "",
    "本文件由构建脚本按打包器的模块清单生成；各包的许可证原文取自包目录（npm 包里没带的取自源码仓库，见 scripts/package/licenses/）。",
    "",
    "目录：",
    `  1. 打进 app/*.mjs 的 npm 包（${npm.length} 个）`,
    `  2. 网页依赖（app/web，${input.web.length} 个）`,
    "  3. 改编进 OpenDots 源码的第三方代码",
    ...(input.innoLicense !== null ? ["  4. Inno Setup（安装程序和卸载程序 unins000.exe）", "  5. Node.js"] : ["  4. Node.js"]),
    "",
  );

  out.push(RULE, `1. 打进 app/*.mjs 的 npm 包（${npm.length} 个）`, RULE, "");
  for (const p of npm) {
    out.push(SUB, `${p.pkg.name}@${p.pkg.version}${p.pkg.license ? `（${p.pkg.license}）` : ""}`, `用在：${p.pkg.artifacts.join("、")}`);
    if (p.from === "missing") out.push("！！缺许可证原文（这份包不能发布）");
    for (const f of p.files) out.push("", `[${f.name}]`, "", f.text.trimEnd());
    out.push("");
  }

  const s2 = `2. 网页依赖（app/web，${input.web.length} 个）`;
  out.push(RULE, s2, RULE, "");
  for (const w of input.web) {
    out.push(SUB, `${w.name}@${w.version}${w.identifier ? `（${w.identifier}）` : ""}`, "", (w.text ?? "！！vite 没有给出许可证原文").trimEnd(), "");
  }

  out.push(RULE, "3. 改编进 OpenDots 源码的第三方代码（仓库根目录 THIRD_PARTY_NOTICES.md 原文）", RULE, "", input.adaptedNotices.trimEnd(), "");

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
    `源码包：安装目录的 source/${i.sourceArchive}（git archive 出的这个 commit 里所有进 git 的文件：源码、pnpm-lock.yaml、`,
    "        构建脚本 scripts/package/、托盘源码 native/windows/tray/、文档）。同一个文件也和二进制一起放在发布目录里。",
    "",
    "怎么构建：",
    "  1. 装 Node 24.15 以上、pnpm（版本见 package.json 的 packageManager）、git；Windows 包另要 mono 的 mcs（或在 Windows 上用",
    "     scripts/package/build-windows.ps1），安装程序另要 Inno Setup 7。",
    "  2. 解开源码包，在里面 git init 并提交一次（构建脚本要读 commit），或者直接从源码仓库取这个 commit。",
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
