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
//   ts-path        出现指向 .ts 的相对路径字面量（"./x.ts"、'../x.ts'，不含 .d.ts）。来源是白名单里的文件时放行：
//                  pi-ai 按变量加载、走不到的两个文件（F1）。
//   new-url-relative  `new URL("./…", import.meta.url)` 这种按产物位置拼的相对路径（打成单文件后 import.meta.url 都是产物本身，
//                  拼出来的就错了；B 块改成问 layout 以后，我们的代码里不该再有）。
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

interface LineRule {
  rule: ScanRule;
  re: RegExp;
  /** 命中时，这一行的来源全在白名单里就放行。 */
  allowedSources?: readonly string[];
}

const LINE_RULES: readonly LineRule[] = [
  { rule: "import-meta-main", re: /import\.meta\.main\b/g },
  { rule: "main-check", re: /===\s*process\.argv\[1\]|process\.argv\[1\]\s*===|require\.main\s*===|===\s*require\.main\b/g },
  { rule: "ts-path", re: /["'`]\.{1,2}\/[^"'`\s]*(?<!\.d)\.ts["'`]/g, allowedSources: TS_PATH_ALLOWED_SOURCES },
  { rule: "new-url-relative", re: /new URL\(\s*["'`]\.{1,2}\/[^)]*import\.meta\.url/g },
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
    for (const sig of SDK_SIGNATURES) {
      if (text.includes(sig)) findings.push({ rule: "sdk-signature", artifact: manifest.artifact, line: i + 1, text: sig, sources: srcPaths.map(rel) });
    }
    for (const r of LINE_RULES) {
      r.re.lastIndex = 0;
      const m = r.re.exec(text);
      if (m === null) continue;
      const allowed = r.allowedSources;
      if (allowed !== undefined && srcPaths.length > 0 && srcPaths.every((p) => p !== null && allowed.some((suffix) => p.endsWith(suffix)))) continue;
      findings.push({ rule: r.rule, artifact: manifest.artifact, line: i + 1, text: snippet(text, m.index, m[0].length), sources: srcPaths.map(rel) });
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
