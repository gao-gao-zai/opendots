// SPDX-License-Identifier: GPL-3.0-or-later
// 源码文件的 SPDX 头（D-103；公开前检查 LIC-4）和按目录定的许可证（D-39、D-83、D-263）。spdx.test.ts 拿它查受版本管理的全部文件，
// 也就是源码包（m6-spec 9.3，git archive HEAD）里的文件。
//
// - 要有头的：下面 SOURCE_EXT 这些扩展名的文件。不查数据文件（.json、.jsonl、.ndjson、.md、.txt、.yml 等），
//   也不查 packages/adapter-codex/gen/ 下 Codex 生成的类型（Apache-2.0，见那里的 LICENSE、README.md）。
// - 头在第一行（BOM 不算）；第一行是 #! 或 <!doctype 时在第二行。写法按文件类型：// 、# 、/* … */、-- 、<!-- … -->，
//   Inno 的 .iss 用 ; （只给 [Code] 引用的用 // ）。
// - 许可证只认 GPL-3.0-or-later、MIT 和改编自 pi 的文件用的 GPL-3.0-or-later AND MIT（THIRD_PARTY_NOTICES.md）。
// - packages/claude-runner/、spikes/claude-agent-sdk/ 下的必须是 MIT。
// - MIT 的文件（在进程内加载闭源的 Claude Agent SDK 的代码要用 MIT、不能带 GPL 代码）只能 import MIT 的文件：
//   相对路径指到的仓库文件也得是 MIT，指不到仓库里的文件也算错；@opendots/* 里只有 @opendots/claude-runner 是 MIT。
//   别的 npm 包、node: 内置模块不在这里查。相对路径照 TS 的写法解析，"./x.js" 找不到时找 "./x.ts"。
// - 反过来，在进程内加载 SDK 的文件必须是 MIT：SDK_LOADERS 里的文件（定义 loadSdk 的 harness.ts），从它 import 了
//   loadSdk 的文件，import 或 require 了 @anthropic-ai/claude-agent-sdk 的文件（只 import type 的不算）。
//   整行的注释里写的 import 不算。
import { posix } from "node:path";

/** 要有 SPDX 头的源码文件。 */
export const SOURCE_EXT = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|cs|iss|sh|ps1|py|css|sql|html)$/;
/** 不查的目录（生成的代码）。 */
export const SKIP_PREFIXES = ["packages/adapter-codex/gen/"] as const;
export const ALLOWED_LICENSES = ["GPL-3.0-or-later", "MIT", "GPL-3.0-or-later AND MIT"] as const;
/** 整个目录都按 MIT 发布。 */
export const MIT_PREFIXES = ["packages/claude-runner/", "spikes/claude-agent-sdk/"] as const;
/** @opendots/* 里 MIT 的包。 */
const MIT_WORKSPACE_PACKAGES = new Set(["@opendots/claude-runner"]);
/** 在进程内 import SDK 的文件，提供 loadSdk。 */
export const SDK_LOADERS = ["packages/testkit/e2e/m5-checks/claude/harness.ts"] as const;
const SDK_PACKAGE = "@anthropic-ai/claude-agent-sdk";

/** 各类文件的注释写法：头那一行要以 open 里的一种开头、以 close 结尾。 */
const COMMENT: { ext: RegExp; open: string[]; close: string }[] = [
  { ext: /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|cs)$/, open: ["// "], close: "" },
  { ext: /\.iss$/, open: ["; ", "// "], close: "" },
  { ext: /\.(sh|ps1|py)$/, open: ["# "], close: "" },
  { ext: /\.css$/, open: ["/* "], close: " */" },
  { ext: /\.sql$/, open: ["-- "], close: "" },
  { ext: /\.html$/, open: ["<!-- "], close: " -->" },
];
/** 会 import 别的文件、要查 MIT 边界的文件。 */
const SCRIPT_EXT = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;

export interface RepoFile {
  /** 相对仓库根目录、用 / 分隔的路径（git ls-files 给的）。 */
  path: string;
  text: string;
}

export function needsSpdx(path: string): boolean {
  return SOURCE_EXT.test(path) && !SKIP_PREFIXES.some((p) => path.startsWith(p));
}

/** 头所在的那一行（去掉 BOM、行尾的 \r）；文件是空的为 null。 */
export function headerLine(text: string): string | null {
  const lines = text.replace(/^\uFEFF/, "").split("\n", 2).map((l) => l.replace(/\r$/, ""));
  const first = lines[0];
  if (first === undefined || first === "") return null;
  if (first.startsWith("#!") || /^<!doctype\b/i.test(first)) return lines[1] ?? null;
  return first;
}

/** 文件头写的许可证（SPDX 表达式）；没有头或写法不对为 null。 */
export function spdxOf(path: string, text: string): string | null {
  const c = COMMENT.find((x) => x.ext.test(path));
  const line = headerLine(text);
  if (c === undefined || line === null) return null;
  const tag = c.open.map((o) => `${o}SPDX-License-Identifier: `).find((t) => line.startsWith(t));
  if (tag === undefined || !line.endsWith(c.close)) return null;
  const expr = line.slice(tag.length, line.length - c.close.length).trim();
  return expr === "" ? null : expr;
}

/** 去掉整行的注释（// 、/* 、* 开头的行），免得注释里举例写的 import 被当真。 */
function dropCommentLines(text: string): string {
  return text
    .split("\n")
    .filter((l) => !/^\s*(\/\/|\/\*|\*)/.test(l))
    .join("\n");
}

/** 文件里 import、export … from、import()、require() 的模块名（只认字符串字面量，不看整行的注释）。 */
export function importSpecifiers(source: string): string[] {
  const text = dropCommentLines(source);
  const out: string[] = [];
  const patterns = [
    /\bfrom\s*["']([^"'\n]+)["']/g,
    /\bimport\s*["']([^"'\n]+)["']/g,
    /\bimport\s*\(\s*["']([^"'\n]+)["']\s*\)/g,
    /\brequire\s*\(\s*["']([^"'\n]+)["']\s*\)/g,
  ];
  for (const re of patterns) for (const m of text.matchAll(re)) out.push(m[1] as string);
  return [...new Set(out)];
}

/** TS 的写法：import "./x.js" 指的是 x.ts。 */
const TS_EXT: Record<string, string[]> = { ".js": [".ts", ".tsx"], ".jsx": [".tsx"], ".mjs": [".mts"], ".cjs": [".cts"] };

/** 相对路径的 import 指到的仓库文件（找不到为 null，比如没进版本管理的生成目录）。 */
export function resolveRelative(from: string, spec: string, paths: ReadonlySet<string>): string | null {
  const base = posix.normalize(posix.join(posix.dirname(from), spec));
  for (const cand of [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}.mjs`, `${base}/index.ts`, `${base}/index.js`]) {
    if (paths.has(cand)) return cand;
  }
  const ext = posix.extname(base);
  for (const to of TS_EXT[ext] ?? []) {
    const cand = base.slice(0, base.length - ext.length) + to;
    if (paths.has(cand)) return cand;
  }
  return null;
}

/** 不是只 import type 的静态 import、export … from：[import 的那部分, 模块名]。 */
function valueImports(text: string): [string, string][] {
  const out: [string, string][] = [];
  for (const m of text.matchAll(/\b(?:import|export)\s+([^;"'`]*?)\s*\bfrom\s*["']([^"'\n]+)["']/g)) {
    const clause = m[1] as string;
    if (!/^type[\s{*]/.test(clause)) out.push([clause, m[2] as string]);
  }
  for (const m of text.matchAll(/\bimport\s*["']([^"'\n]+)["']/g)) out.push(["", m[1] as string]);
  return out;
}

/** 文件是否在进程内加载 SDK：import、import()、require() 了 SDK 的包，或者从 SDK_LOADERS 里 import 了 loadSdk。 */
function loadsSdk(path: string, source: string, paths: ReadonlySet<string>): boolean {
  const text = dropCommentLines(source);
  const isSdk = (spec: string) => spec === SDK_PACKAGE || spec.startsWith(`${SDK_PACKAGE}/`);
  const isLoader = (spec: string) => spec.startsWith(".") && (SDK_LOADERS as readonly string[]).includes(resolveRelative(path, spec, paths) ?? "");
  const dynamic = [...text.matchAll(/\b(?:import|require)\s*\(\s*["']([^"'\n]+)["']\s*\)/g)].map((m) => m[1] as string);
  if (dynamic.some(isSdk)) return true;
  // 动态 import 了 harness.ts，又用到了 loadSdk
  if (dynamic.some(isLoader) && /\bloadSdk\b/.test(text)) return true;
  for (const [clause, spec] of valueImports(text)) {
    if (isSdk(spec)) return true;
    if (!isLoader(spec)) continue;
    // import { loadSdk } 或者 import * as h 再用 h.loadSdk；去掉 { type X } 这种只 import 类型的
    if (/\bloadSdk\b/.test(clause.replace(/\btype\s+\w+/g, ""))) return true;
    const ns = /\*\s*as\s+([\w$]+)/.exec(clause)?.[1];
    if (ns !== undefined && new RegExp(`\\b${ns.replace(/\$/g, "\\$")}\\s*\\.\\s*loadSdk\\b`).test(text)) return true;
  }
  return false;
}

/**
 * 查一组文件，返回问题（一条一行，空数组就是没问题）。tracked 是仓库里全部受版本管理的路径（解析相对 import 用，
 * 包括 .json 这种不查头的文件）；不给就只认 list 里的。
 */
export function checkSpdx(list: readonly RepoFile[], tracked: Iterable<string> = []): string[] {
  const files = new Map(list.map((f) => [f.path, f]));
  const paths = new Set([...tracked, ...files.keys()]);
  const licenseOf = new Map<string, string | null>();
  for (const f of list) if (needsSpdx(f.path)) licenseOf.set(f.path, spdxOf(f.path, f.text));
  const out: string[] = [];
  for (const [path, lic] of licenseOf) {
    if (lic === null) {
      out.push(`${path}：开头没有 SPDX-License-Identifier（写法见 scripts/package/lib/spdx.ts）`);
      continue;
    }
    if (!(ALLOWED_LICENSES as readonly string[]).includes(lic)) out.push(`${path}：不认识的许可证 ${lic}`);
    if (MIT_PREFIXES.some((p) => path.startsWith(p)) && lic !== "MIT") out.push(`${path}：这个目录按 MIT 发布，头写的是 ${lic}`);
    if (!SCRIPT_EXT.test(path)) continue;
    const text = (files.get(path) as RepoFile).text;
    if (lic !== "MIT") {
      if ((SDK_LOADERS as readonly string[]).includes(path) || loadsSdk(path, text, paths)) out.push(`${path}：在进程内加载 Claude Agent SDK，头必须是 MIT，写的是 ${lic}`);
      continue;
    }
    for (const spec of importSpecifiers(text)) {
      if (spec.startsWith(".")) {
        const target = resolveRelative(path, spec, paths);
        const tl = target === null ? undefined : licenseOf.get(target);
        if (target === null) out.push(`${path}：MIT 的文件 import 了 ${spec}，仓库里找不到这个文件`);
        else if (tl !== undefined && tl !== "MIT") out.push(`${path}：MIT 的文件 import 了 ${target}（${tl ?? "没有 SPDX 头"}）`);
      } else if (spec.startsWith("@opendots/")) {
        const name = spec.split("/").slice(0, 2).join("/");
        if (!MIT_WORKSPACE_PACKAGES.has(name)) out.push(`${path}：MIT 的文件 import 了 ${spec}（@opendots/* 里只有 claude-runner 是 MIT）`);
      }
    }
  }
  return out;
}
