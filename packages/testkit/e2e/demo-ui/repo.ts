// SPDX-License-Identifier: GPL-3.0-or-later
// 演示实例的项目仓库：一个小的"记账本"（TypeScript 写的本地记账工具），几个文件、几次提交，提交时间在几天前。
// 只在调用方给的临时目录里建，git 的环境和 testkit 的 git() 一样隔离（不读系统、用户的 git 配置）。
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const DAY_MS = 24 * 60 * 60_000;

function run(cwd: string, args: string[], who: { name: string; email: string }, at: Date): void {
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
      GIT_AUTHOR_NAME: who.name,
      GIT_AUTHOR_EMAIL: who.email,
      GIT_COMMITTER_NAME: who.name,
      GIT_COMMITTER_EMAIL: who.email,
      GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_DATE: date,
    },
  });
}

function write(dir: string, files: Record<string, string>): void {
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), text);
  }
}

const ME = { name: "林晓", email: "linxiao@example.com" };

/** 每次提交：几天前、谁、说明、改了哪些文件。 */
const COMMITS: { daysAgo: number; message: string; files: Record<string, string> }[] = [
  {
    daysAgo: 9,
    message: "初始化记账本：账本、分类和命令行入口",
    files: {
      "README.md": `# 记账本

一个本地优先的个人记账小工具：数据存在本机的 SQLite 里，命令行和网页都能用。

## 快速开始

\`\`\`sh
pnpm install
pnpm ledger add -- 38.5 餐饮 "午饭"
pnpm ledger report -- 2026-11
\`\`\`

更多用法见 [docs/usage.md](docs/usage.md)。
`,
      "package.json": `${JSON.stringify(
        {
          name: "ledger-app",
          version: "0.2.0",
          private: true,
          type: "module",
          scripts: { ledger: "node src/cli.ts", test: "vitest run", typecheck: "tsc --noEmit" },
          dependencies: { "better-sqlite3": "^11.5.0", "iconv-lite": "^0.6.3" },
          devDependencies: { typescript: "^5.6.3", vitest: "^2.1.4" },
        },
        null,
        2,
      )}\n`,
      "src/ledger.ts": `// 账本：一条记录是一笔收入或支出，金额以分为单位存整数。
export interface Entry {
  id: string;
  date: string; // yyyy-MM-dd
  amount: number; // 分；支出为负
  category: string;
  memo: string;
}

export class Ledger {
  private readonly entries: Entry[] = [];

  add(entry: Entry): void {
    this.entries.push(entry);
  }

  balance(): number {
    return this.entries.reduce((sum, e) => sum + e.amount, 0);
  }

  inMonth(month: string): Entry[] {
    return this.entries.filter((e) => e.date.startsWith(month));
  }
}
`,
      "src/categories.ts": `export const CATEGORIES = ["餐饮", "交通", "住房", "购物", "娱乐", "医疗", "工资", "其他"] as const;
export type Category = (typeof CATEGORIES)[number];
`,
      "src/cli.ts": `import { Ledger } from "./ledger.ts";

const ledger = new Ledger();
const [cmd, ...args] = process.argv.slice(2);
// TODO: 把账本存进 SQLite，现在只在内存里
console.log(cmd, args, ledger.balance());
`,
      "docs/usage.md": `# 用法

- \`ledger add <金额> <分类> [备注]\`：记一笔
- \`ledger report <月份>\`：月度报表
`,
      ".gitignore": "node_modules/\n*.sqlite\n",
    },
  },
  {
    daysAgo: 6,
    message: "加上月度报表：按分类汇总收支",
    files: {
      "src/report.ts": `import type { Entry } from "./ledger.ts";

export interface MonthReport {
  month: string;
  income: number;
  expense: number;
  byCategory: Record<string, number>;
}

export function monthReport(month: string, entries: Entry[]): MonthReport {
  const byCategory: Record<string, number> = {};
  let income = 0;
  let expense = 0;
  for (const e of entries) {
    if (e.amount >= 0) income += e.amount;
    else expense += -e.amount;
    byCategory[e.category] = (byCategory[e.category] ?? 0) + e.amount;
  }
  return { month, income, expense, byCategory };
}

// FIXME: 金额直接 toFixed，没有千分位，也不认币种
export function formatAmount(cents: number): string {
  return (cents / 100).toFixed(2);
}
`,
      "test/report.test.ts": `import { describe, expect, it } from "vitest";
import { formatAmount, monthReport } from "../src/report.ts";

describe("月度报表", () => {
  it("按分类汇总", () => {
    const r = monthReport("2026-11", [
      { id: "1", date: "2026-11-02", amount: -3850, category: "餐饮", memo: "午饭" },
      { id: "2", date: "2026-11-05", amount: 1200000, category: "工资", memo: "" },
    ]);
    expect(r.expense).toBe(3850);
    expect(formatAmount(r.income)).toBe("12000.00");
  });
});
`,
    },
  },
  {
    daysAgo: 4,
    message: "支持从通用 CSV 导入银行流水",
    files: {
      "src/import/csv.ts": `import type { Entry } from "../ledger.ts";

/** 通用 CSV：日期,金额,分类,备注。 */
export function parseCsv(text: string): Entry[] {
  return text
    .trim()
    .split(/\\r?\\n/)
    .slice(1)
    .map((line, i) => {
      const [date = "", amount = "0", category = "其他", memo = ""] = line.split(",");
      return { id: \`csv-\${i}\`, date, amount: Math.round(Number(amount) * 100), category, memo };
    });
}
`,
      "src/import/index.ts": `export { parseCsv } from "./csv.ts";
`,
      "docs/import.md": `# 导入银行流水

目前支持通用 CSV（日期,金额,分类,备注）。
`,
    },
  },
  {
    daysAgo: 2,
    message: "修复跨月统计的边界问题",
    files: {
      "CHANGELOG.md": `# 更新日志

## [0.2.0] - 2026-11-10

### 新增
- 月度报表，按分类汇总收支
- 从通用 CSV 导入银行流水

### 修复
- 月末最后一天的记录被算进下个月
`,
    },
  },
];

/** 在 dir 建好演示仓库（默认分支 main），返回 dir。now 是"现在"，提交时间按它往前推。 */
export function makeDemoRepo(dir: string, now: number): string {
  mkdirSync(dir, { recursive: true });
  run(dir, ["init", "-q", "-b", "main"], ME, new Date(now - 10 * DAY_MS));
  for (const c of COMMITS) {
    write(dir, c.files);
    const at = new Date(now - c.daysAgo * DAY_MS - 3 * 60 * 60_000);
    run(dir, ["add", "-A"], ME, at);
    run(dir, ["commit", "-q", "-m", c.message], ME, at);
  }
  run(dir, ["tag", "v0.2.0"], ME, new Date(now - 2 * DAY_MS));
  return dir;
}
