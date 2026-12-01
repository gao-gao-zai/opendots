// SPDX-License-Identifier: GPL-3.0-or-later
// 产物扫描（m6-spec 3.2 第 3 步、第 9.2 节、第 13 节第 3、6 条；规则按 m6-checks F1、F12、F13 收窄）。有发现就构建失败。
//
// 规则：
//   sdk-module     模块清单（.map 的 sources）里有来自 node_modules/@anthropic-ai/claude-agent-sdk/ 或它的平台包
//                  claude-agent-sdk-<平台>-<架构>/ 的模块。不按包名字符串查：我们自己的代码里本来就有这个包名（9.2）。
//                  @anthropic-ai/sdk 是另一个包，照常打进去，不算。
//   sdk-signature  产物里出现 SDK 独有的特征串（F12：钉住版本 0.3.326 的 sdk.mjs 里代码中的字面量、标识符，不取注释）。
//                  换 SDK 版本（adapter-claude/src/versions.ts）时要重新确认这两个串还在。
//   import-meta-main  出现 import.meta.main（打成单文件后它对每个模块都成立，F2 第 5 条）。
//   main-check     出现"是不是主模块"的判断：`=== process.argv[1]`、`process.argv[1] ===`、`require.main ===`（F13）。
//   ts-path        出现指向 .ts 的路径字面量（不含 .d.ts）。分两种行：
//                  - 来源里有我们的代码（仓库 packages/ 下、不在 node_modules 里）的行：凡是以 .ts 结尾的字符串字面量都报，
//                    不要求 ./ 开头（"worker.ts"、join(import.meta.dirname, "worker.ts")、`${dir}/main.ts` 都算）。
//                    单独的扩展名 ".ts" 和通配 "*.ts" 不是文件，不算。放行的只有 OUR_TS_LITERAL_ALLOWED 里按来源文件 + 字面量
//                    列出来的（layout.ts 的开发版布局）。
//                  - 别的行（依赖）：只报相对路径 "./x.ts"、'../x.ts'；来源是白名单里的文件时放行：pi-ai 按变量加载、
//                    走不到的两个文件（F1）。
//   new-url-relative  `new URL("…", import.meta.url)` 这种按产物位置拼的相对路径（打成单文件后 import.meta.url 都是产物本身，
//                  拼出来的就错了；B 块改成问 layout 以后，我们的代码里不该再有）。我们的代码：第一个参数是不带协议、
//                  不以 / 开头的字符串就报（"migrations/"、"worker.ts" 也算）；依赖：只报 ./、../ 开头的。
//   pe-subsystem   见 pe.ts（托盘 2、odjob 3）。
import type { BundleManifest } from "./manifest.ts";

export type ScanRule = "sdk-module" | "sdk-signature" | "import-meta-main" | "main-check" | "ts-path" | "new-url-relative";

export interface Finding {
  rule: ScanRule | "pe-subsystem" | "pe-assembly-ref";
  /** 产物文件名。 */
  artifact: string;
  /** 产物里的行号（从 1 起）；按模块清单查出来的为 null。 */
  line: number | null;
  /** 命中的那一段（截短）。 */
  text: string;
  /** 这一行来自哪些源文件（按 .map 定位，相对仓库根目录）。 */
  sources: string[];
}

/** F12 的两个特征串。 */
export const SDK_SIGNATURES = ["Query closed before response received", "CLAUDE_AGENT_SDK_VERSION"] as const;

/** 来源路径（正斜杠）是 Claude Agent SDK 或它的平台包。 */
export function isClaudeAgentSdkSource(path: string): boolean {
  return /\/node_modules\/@anthropic-ai\/claude-agent-sdk(-[a-z0-9]+-[a-z0-9]+)?\//.test(path);
}

/** ts-path 规则放行的来源（路径后缀，正斜杠）：pi-ai 按变量 import 的 OAuth 模块和 Bedrock 懒加载（F1，走不到）。 */
export const TS_PATH_ALLOWED_SOURCES = [
  "/node_modules/@earendil-works/pi-ai/dist/auth/oauth/load.js",
  "/node_modules/@earendil-works/pi-ai/dist/api/bedrock-converse-stream.lazy.js",
] as const;

/**
 * 我们的代码里放行的 .ts 字面量：按来源文件（相对仓库根目录）+ 字面量全文认，这一行的来源必须全是这个文件。
 * layout.ts 的开发版布局（直接跑源码时才走；打包版里 resolveLayout 先看到 build.json，走 packagedLayout）；
 * model-catalog.ts 里指向官方 SDK 源码网页的出处链接。
 */
export const OUR_TS_LITERAL_ALLOWED: readonly { source: string; literal: string }[] = [
  { source: "packages/server/src/runtime/layout.ts", literal: "layout.ts" },
  { source: "packages/server/src/runtime/layout.ts", literal: "worker.ts" },
  { source: "packages/server/src/runtime/layout.ts", literal: "main.ts" },
  { source: "packages/server/src/runtime/layout.ts", literal: "mcp-shim-main.ts" },
  // 模型资料里给用户看的出处链接（官方 SDK 源码在 GitHub 上的网页），不是我们的源码路径
  {
    source: "packages/core/src/model-catalog.ts",
    literal: "https://github.com/anthropics/anthropic-sdk-typescript/blob/main/src/resources/messages/messages.ts",
  },
];

/** 一行代码里的命中。 */
interface Hit {
  at: number;
  len: number;
}

/** 一行的来源。 */
interface LineSources {
  /** 绝对路径（正斜杠）；.map 里查不到的为 null。 */
  abs: readonly (string | null)[];
  /** 相对仓库根目录。 */
  rel: readonly string[];
  /** 有来自我们代码的（仓库 packages/ 下、不在 node_modules 里）。 */
  ours: boolean;
}

interface LineRule {
  rule: ScanRule;
  /** 这一行第一处不放行的命中；没有为 null。 */
  match(text: string, src: LineSources): Hit | null;
}

function firstMatch(re: RegExp, text: string): Hit | null {
  re.lastIndex = 0;
  const m = re.exec(text);
  return m === null ? null : { at: m.index, len: m[0].length };
}

/** 一行里以 .ts 结尾的字符串字面量（不含 .d.ts、单独的 ".ts"、"*.ts"）。按结尾的 `.ts` 加引号找，往回找同一种引号当开头：
 * 不靠成对匹配引号，注释里的撇号、正则里的引号打乱不了"有没有"，最多让取出来的字面量不对（那就对不上白名单，照样报）。 */
export function tsLiterals(text: string): (Hit & { literal: string | null })[] {
  const out: (Hit & { literal: string | null })[] = [];
  const re = /\.ts(["'`])/g;
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    const before = text[m.index - 1];
    if (before === undefined || /[\s"'`/\\.*]/.test(before)) continue;
    if (text.slice(m.index - 2, m.index) === ".d") continue;
    const end = m.index + 3;
    const open = text.lastIndexOf(m[1] as string, m.index - 1);
    const at = open < 0 ? m.index : open;
    out.push({ at, len: end + 1 - at, literal: open < 0 ? null : text.slice(open + 1, end) });
  }
  return out;
}

function ourTsLiteral(text: string, src: LineSources): Hit | null {
  for (const h of tsLiterals(text)) {
    const ok = OUR_TS_LITERAL_ALLOWED.some((a) => a.literal === h.literal && src.rel.length > 0 && src.rel.every((r) => r === a.source));
    if (!ok) return h;
  }
  return null;
}

const TS_PATH_RELATIVE = /["'`]\.{1,2}\/[^"'`\s]*(?<!\.d)\.ts["'`]/g;
const NEW_URL_DOT = /new URL\(\s*["'`]\.{1,2}\/[^)]*import\.meta\.url/g;
const NEW_URL_RELATIVE = /new URL\(\s*["'`](?![a-zA-Z][a-zA-Z0-9+.-]*:|\/)[^)]*import\.meta\.url/g;

/** 来源全在 TS_PATH_ALLOWED_SOURCES 里（只用于依赖的行）。 */
function piAiAllowed(src: LineSources): boolean {
  return src.abs.length > 0 && src.abs.every((p) => p !== null && TS_PATH_ALLOWED_SOURCES.some((suffix) => p.endsWith(suffix)));
}

const LINE_RULES: readonly LineRule[] = [
  { rule: "import-meta-main", match: (t) => firstMatch(/import\.meta\.main\b/g, t) },
  { rule: "main-check", match: (t) => firstMatch(/===\s*process\.argv\[1\]|process\.argv\[1\]\s*===|require\.main\s*===|===\s*require\.main\b/g, t) },
  { rule: "ts-path", match: (t, src) => (src.ours ? ourTsLiteral(t, src) : piAiAllowed(src) ? null : firstMatch(TS_PATH_RELATIVE, t)) },
  { rule: "new-url-relative", match: (t, src) => firstMatch(src.ours ? NEW_URL_RELATIVE : NEW_URL_DOT, t) },
];

export interface ScanBundleInput {
  manifest: BundleManifest;
  /** 产物的全文。 */
  code: string;
  /** 仓库根目录（正斜杠，结尾不带斜杠），报告里的来源路径相对它显示。 */
  repoRoot: string;
}

/** 扫一个 JS 产物，返回所有发现（空数组 = 通过）。 */
export function scanBundle(input: ScanBundleInput): Finding[] {
  const { manifest, code } = input;
  const rel = (p: string | null): string => (p === null ? "?" : p.startsWith(`${input.repoRoot}/`) ? p.slice(input.repoRoot.length + 1) : p);
  const isOurs = (p: string | null): boolean => p !== null && p.startsWith(`${input.repoRoot}/packages/`) && !p.includes("/node_modules/");
  const findings: Finding[] = [];

  // 模块清单：SDK 的模块
  for (const src of manifest.sources) {
    if (src !== null && isClaudeAgentSdkSource(src)) {
      findings.push({ rule: "sdk-module", artifact: manifest.artifact, line: null, text: rel(src), sources: [rel(src)] });
    }
  }

  const lines = code.split("\n");
  for (const [i, text] of lines.entries()) {
    const srcIdx = manifest.lineSources[i] ?? [];
    const srcPaths = srcIdx.map((s) => manifest.sources[s] ?? null);
    const src: LineSources = { abs: srcPaths, rel: srcPaths.map(rel), ours: srcPaths.some(isOurs) };
    for (const sig of SDK_SIGNATURES) {
      if (text.includes(sig)) findings.push({ rule: "sdk-signature", artifact: manifest.artifact, line: i + 1, text: sig, sources: [...src.rel] });
    }
    for (const r of LINE_RULES) {
      const h = r.match(text, src);
      if (h !== null) findings.push({ rule: r.rule, artifact: manifest.artifact, line: i + 1, text: snippet(text, h.at, h.len), sources: [...src.rel] });
    }
  }
  return findings;
}

function snippet(text: string, at: number, len: number): string {
  const start = Math.max(0, at - 20);
  const end = Math.min(text.length, at + len + 20);
  return `${start > 0 ? "…" : ""}${text.slice(start, end).trim()}${end < text.length ? "…" : ""}`;
}

/** 把发现排成给人看的几行。 */
export function formatFindings(findings: readonly Finding[]): string[] {
  return findings.map((f) => `  [${f.rule}] ${f.artifact}${f.line === null ? "" : `:${f.line}`}  ${f.text}${f.sources.length > 0 ? `  ← ${f.sources.join(", ")}` : ""}`);
}
