// SPDX-License-Identifier: GPL-3.0-or-later
// 界面预览用的项目仓库：先用演示实例的"记账本"（demo-ui/repo.ts，几天前的几次提交），再补一次提交——
// 网页版的登录和会话（SESSION_TTL 写死 12 小时、刷新 token 时不续期），给"登录页加记住我"这张任务单当底子。
// 只在调用方给的临时目录里建，git 不读系统、用户的配置。
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { makeDemoRepo } from "../demo-ui/repo.ts";

const ME = { name: "林晓", email: "linxiao@example.com" };

function git(cwd: string, args: string[], at: Date): void {
  const date = at.toISOString();
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: cwd,
      LANG: "C.UTF-8",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: ME.name,
      GIT_AUTHOR_EMAIL: ME.email,
      GIT_COMMITTER_NAME: ME.name,
      GIT_COMMITTER_EMAIL: ME.email,
      GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_DATE: date,
    },
  });
}

/** 网页版的登录和会话：Agent 的 rg、改动都落在这几个文件上。 */
const SESSION_FILES: Record<string, string> = {
  "src/server/session.ts": `// 登录会话：一个随机令牌对应一行 sessions 记录。
import { randomBytes } from "node:crypto";
import type { Db } from "./db.ts";

/** 会话有效期：写死 12 小时。 */
export const SESSION_TTL = 12 * 60 * 60 * 1000;

export interface Session {
  token: string;
  userId: string;
  expiresAt: number;
}

export function createSession(db: Db, userId: string, now = Date.now()): Session {
  const s = { token: randomBytes(32).toString("base64url"), userId, expiresAt: now + SESSION_TTL };
  db.run("INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)", s.token, s.userId, s.expiresAt);
  return s;
}

/** 刷新 token：换一个新令牌，过期时间不变（不续期）。 */
export function refreshSession(db: Db, token: string): Session | null {
  const row = db.get<Session>("SELECT token, user_id AS userId, expires_at AS expiresAt FROM sessions WHERE token = ?", token);
  if (!row || row.expiresAt <= Date.now()) return null;
  const next = { ...row, token: randomBytes(32).toString("base64url") };
  db.run("UPDATE sessions SET token = ? WHERE token = ?", next.token, token);
  return next;
}
`,
  "src/server/auth.ts": `import { createSession, SESSION_TTL } from "./session.ts";
import type { Db } from "./db.ts";

export async function login(db: Db, userId: string, password: string): Promise<{ token: string; maxAge: number } | null> {
  if (!(await checkPassword(db, userId, password))) return null;
  const s = createSession(db, userId);
  return { token: s.token, maxAge: SESSION_TTL / 1000 };
}

async function checkPassword(_db: Db, _userId: string, password: string): Promise<boolean> {
  return password.length > 0;
}
`,
  "src/server/db.ts": `export interface Db {
  run(sql: string, ...args: unknown[]): void;
  get<T>(sql: string, ...args: unknown[]): T | undefined;
}
`,
  "src/web/login.tsx": `export function LoginPage() {
  return (
    <form method="post" action="/login">
      <label>账号 <input name="user" autoComplete="username" /></label>
      <label>密码 <input name="password" type="password" autoComplete="current-password" /></label>
      <button type="submit">登录</button>
    </form>
  );
}
`,
  "migrations/0001_sessions.sql": `CREATE TABLE sessions (
  token TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
`,
  "test/session.test.ts": `import { describe, expect, it } from "vitest";
import { SESSION_TTL } from "../src/server/session.ts";

describe("会话", () => {
  it("有效期 12 小时", () => {
    expect(SESSION_TTL).toBe(12 * 60 * 60 * 1000);
  });
});
`,
  "test/fixtures/import/cmb-sample.csv": "交易日期,交易时间,收入,支出,余额,交易类型,交易备注,对手信息\n20261102,12:31:05,,38.50,\"12,961.50\",消费,午饭,某某餐厅\n",
};

/** 在 dir 建好预览仓库（默认分支 main），返回 dir。now 是故事里的"现在"，提交时间按它往前推。 */
export function makePreviewRepo(dir: string, now: number): string {
  makeDemoRepo(dir, now);
  for (const [p, text] of Object.entries(SESSION_FILES)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), text);
  }
  const at = new Date(now - 26 * 60 * 60_000);
  git(dir, ["add", "-A"], at);
  git(dir, ["commit", "-q", "-m", "网页版：账号密码登录和会话"], at);
  return dir;
}
