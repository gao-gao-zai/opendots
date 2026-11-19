// SPDX-License-Identifier: GPL-3.0-or-later
// 启动自检（D-112、6.1）：不满足就不启动，结果也照样在 GET /system 里给出。
// 挡启动的三项：Node 不低于 package.json engines 要求的 24.15（node:sqlite 从这一版起是"候选稳定"）；
// SQLite 带 FTS5 和 trigram 分词器（D-112、m3-spec 4.3，记忆的全文搜索用）；git 2.38 以上（merge-tree --write-tree，6.1）。
// Codex 的版本和登录状态不挡启动：没装或没登录时网页照样能打开，派 Agent 时再报错。

export const MIN_NODE = { major: 24, minor: 15 } as const;

/** 解析 "24.15.0" / "v26.1.0" 这样的版本号；解析不了返回 null。 */
export function parseNodeVersion(v: string): { major: number; minor: number } | null {
  const m = /^v?(\d+)\.(\d+)/.exec(v.trim());
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]) };
}

export function nodeVersionOk(v: string): boolean {
  const p = parseNodeVersion(v);
  if (!p) return false;
  return p.major > MIN_NODE.major || (p.major === MIN_NODE.major && p.minor >= MIN_NODE.minor);
}

export const FTS5_PROBLEM = "Node 自带的 SQLite 没有 FTS5，换用官方构建的 Node";
export const TRIGRAM_PROBLEM = "Node 自带的 SQLite 不支持 trigram 分词，换用官方构建的 Node";

/** SQLite 那两项（FTS5、trigram）不满足的说明。openDatabase 跑迁移之前就用它挡住（m3-spec 4.3）。 */
export function sqliteProblems(f: { fts5: boolean; trigram: boolean }): string[] {
  if (!f.fts5) return [FTS5_PROBLEM];
  if (!f.trigram) return [TRIGRAM_PROBLEM];
  return [];
}

export interface StartupFacts {
  nodeVersion: string;
  fts5: boolean;
  /** FTS5 的 trigram 分词器（m3-spec 4.3）：记忆的全文搜索要用，SQLite 3.34 以上才有。 */
  trigram: boolean;
  /** git 检测的结果：ok 为 false 时 message 说明原因（没装、版本太低）。 */
  git: { ok: boolean; message: string };
}

/** 不满足的项，每项一句话；全部满足时为空。 */
export function startupProblems(f: StartupFacts): string[] {
  const out: string[] = [];
  if (!nodeVersionOk(f.nodeVersion)) out.push(`需要 Node ${MIN_NODE.major}.${MIN_NODE.minor} 以上，当前是 ${f.nodeVersion}`);
  if (!f.fts5) out.push(FTS5_PROBLEM);
  else if (!f.trigram) out.push(TRIGRAM_PROBLEM);
  if (!f.git.ok) out.push(`git 不可用：${f.git.message}`);
  return out;
}

/** Argon2id 的实现（secrets/key-file.ts 的 Argon2Fn）。 */
type Argon2Trial = (params: { message: Buffer; nonce: Buffer; memory: number; passes: number; parallelism: number; tagLength: number }) => Promise<Buffer>;

export const ARGON2_PROBLEM = "这个 Node 不支持 Argon2（crypto.argon2 要求编译时的 OpenSSL ≥ 3.2），口令模式用不了：换用官方构建的 Node";

/**
 * Argon2 的试算（m5-spec 9.3）：用很小的参数算一次。通过返回 null。
 * 默认模式下不通过只在网页上把口令模式标成"这个 Node 不支持"；口令模式下不通过就拒绝启动。
 */
export async function argon2Problem(argon2: Argon2Trial): Promise<string | null> {
  try {
    const out = await argon2({ message: Buffer.from("opendots self-check"), nonce: Buffer.alloc(16), memory: 64, passes: 1, parallelism: 1, tagLength: 32 });
    return out.length === 32 ? null : ARGON2_PROBLEM;
  } catch (e) {
    return `${ARGON2_PROBLEM}（${(e as Error).message}）`;
  }
}

export class StartupCheckError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(`启动自检没有通过：\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    this.name = "StartupCheckError";
    this.problems = problems;
  }
}
