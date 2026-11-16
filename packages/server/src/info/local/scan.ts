// SPDX-License-Identifier: GPL-3.0-or-later
// 按内容扫描常见的密钥格式（m2-spec 4.3 第 3 条）：读出的内容先过 createRedactor（已知的密钥值，由调用方做），
// 再过这里，命中的换成占位符。扫不全，标为尽力而为（3.2"执行力度"）。
// 所有正则都是线性的（没有嵌套量词），在主线程跑没有回溯风险。
// web 模式的问题（4.2）、抓到的网页也用 scanSecrets：spec 写的位置是 server/src/info/scan.ts，由那边转出这里的函数。

export const SECRET_PLACEHOLDER = "[已隐去：疑似密钥]";

/** PEM 私钥块的开头、结尾（RSA、EC、OPENSSH、ENCRYPTED、PGP 的 "PRIVATE KEY BLOCK" 都算）。 */
const PEM_BEGIN = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/;
const PEM_END = /-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/;
/** 整段文字里的私钥块；没有结尾的一直隐到文字末尾（分页时截在中间）。 */
const PEM_BLOCK = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----|$)/g;

/**
 * 单行的令牌格式。前面不能紧挨着字母数字（`task-…`、`desk-…` 不算 `sk-`），长度取各家令牌的下限，免得误伤普通单词。
 * - AWS 访问密钥：AKIA / ASIA + 16 位
 * - GitHub：ghp_ / gho_ / ghu_ / ghs_ / ghr_，github_pat_
 * - GitLab：glpat-
 * - OpenAI、Anthropic 等：sk-（含 sk-ant-、sk-proj-）
 * - Slack：xoxb- / xoxp- / xoxa- / xoxr- / xoxs-
 */
const TOKEN_PATTERNS: readonly RegExp[] = [
  /(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![0-9A-Z])/g,
  /(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9]{20,}/g,
  /(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{20,}/g,
  /(?<![A-Za-z0-9])glpat-[A-Za-z0-9_-]{20,}/g,
  /(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{20,}/g,
  /(?<![A-Za-z0-9])xox[abprs]-[A-Za-z0-9-]{10,}/g,
];

/** 扫一段文字：私钥块和令牌换成占位符。没有命中时返回原字符串。 */
export function scanSecrets(text: string): string {
  if (text.length === 0) return text;
  let out = text.includes("PRIVATE KEY") ? text.replace(PEM_BLOCK, SECRET_PLACEHOLDER) : text;
  // 只有结尾、没有开头的（分页时从私钥中间开始）：从文字开头隐到结尾那一行。
  if (out.includes("-----END ")) {
    const m = PEM_END.exec(out);
    if (m && !PEM_BEGIN.test(out.slice(0, m.index))) out = SECRET_PLACEHOLDER + out.slice(m.index + m[0].length);
  }
  for (const re of TOKEN_PATTERNS) {
    re.lastIndex = 0;
    if (re.test(out)) {
      re.lastIndex = 0;
      out = out.replace(re, SECRET_PLACEHOLDER);
    }
  }
  return out;
}

/** 已知密钥值（ctx.redact）之后再扫内容格式。工具交给模型的文字都过它。 */
export function cleanText(redact: (s: string) => string, text: string): string {
  return scanSecrets(redact(text));
}

/**
 * 逐行跟踪"是不是在私钥块里"（流式读文件、grep 用）：私钥块常跨几十行，分页或逐行匹配时
 * 单看一段文字认不出中间那些 base64 行。只看每行的前 200 个字符找标记（PEM 的标记总在行首，YAML 里可能有缩进）。
 */
export class PemTracker {
  private inside = false;

  /**
   * 喂一行，返回这一行怎么处理：
   * - `normal`：照常；
   * - `begin`：私钥块开头（这一行换成占位符）；
   * - `inside`：在私钥块里（包括结尾那一行），整行不出。
   */
  feed(line: string): "normal" | "begin" | "inside" {
    const head = line.length > 200 ? line.slice(0, 200) : line;
    if (this.inside) {
      if (PEM_END.test(head)) this.inside = false;
      return "inside";
    }
    if (PEM_BEGIN.test(head)) {
      // 同一行里就结束了（JSON 里带 \n 转义的一整行），交给 scanSecrets 处理。
      if (PEM_END.test(line)) return "normal";
      this.inside = true;
      return "begin";
    }
    return "normal";
  }

  get insideKey(): boolean {
    return this.inside;
  }
}

/** 一份文字按行切开之后，哪些行在私钥块里（grep 用：这些行即使匹配也不返回）。 */
export function privateKeyLines(lines: readonly string[]): Set<number> {
  const hidden = new Set<number>();
  const t = new PemTracker();
  for (let i = 0; i < lines.length; i++) if (t.feed(lines[i]!) !== "normal") hidden.add(i);
  return hidden;
}
