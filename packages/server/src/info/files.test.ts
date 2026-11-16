// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { InfoResult } from "@opendots/contracts";
import { formatInfoResult } from "@opendots/core";
import { InfoTaskFiles, infoLogFile, infoTaskDir, pageOf, readInfoLog, readInfoPage, readInfoResultText, safeSegment } from "./files.ts";
import { fitInfoResult, renderedLength, renderInfoResultText } from "./result.ts";
import { checkInfoSettingsPatch } from "./settings-check.ts";

const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "od-info-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const result = (over: Partial<InfoResult> = {}): InfoResult => ({
  summary: "结论：可以。",
  findings: [
    { claim: "第一条发现", sourceRefs: [1] },
    { claim: "第二条发现", sourceRefs: [2, 1] },
  ],
  sources: [
    { n: 1, kind: "url", ref: "https://example.com/a", title: "A" },
    { n: 2, kind: "file", ref: "src/a.ts", title: "a.ts" },
  ],
  gaps: ["没查到 C"],
  submitted: true,
  truncated: false,
  ...over,
});

describe("文件布局", () => {
  it("编号变成安全的目录名：一一对应，常见编号原样", () => {
    expect(safeSegment("inf_0190a1b2-c3d4")).toBe("inf_0190a1b2-c3d4");
    expect(safeSegment("inf:x")).toBe("inf~3Ax");
    expect(safeSegment("inf~3Ax")).toBe("inf~7E3Ax");
    expect(safeSegment("../x")).toBe("..~2Fx");
    expect(safeSegment("..")).toBe("~2E~2E");
    expect(infoLogFile("/data", "inf_1")).toBe(join("/data", "info", "inf_1", "log.jsonl"));
  });

  it("日志按序号写、分页读；网页和结果全文能读回来", async () => {
    const data = tmp();
    let n = 0;
    const f = new InfoTaskFiles(data, "inf:1", () => `2026-11-16T00:00:0${n++}.000Z`);
    for (let i = 0; i < 5; i++) f.log({ tool: "fetch_url", params: { url: `https://e.com/${i}` }, resultChars: i, durationMs: 1, outbound: true, error: null });
    f.writePage({ n: 1, url: "https://e.com/0", finalUrl: "https://e.com/0?x", title: "T", contentType: "text/html", chars: 2, truncated: false, fetchedAt: "t" }, "# md");
    f.writeResult({ status: "completed", result: result(), failure: null, usage: { modelRequests: 1, toolCalls: 0, pagesFetched: 0, charsRead: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 }, finishedAt: "t" }, "全文");
    await f.flush();
    expect(f.error).toBeNull();
    const first = await readInfoLog(data, "inf:1", 0, 2);
    expect(first.items.map((e) => e.seq)).toEqual([1, 2]);
    expect(first.nextCursor).toBe(2);
    const rest = await readInfoLog(data, "inf:1", 2, 10);
    expect(rest.items.map((e) => e.seq)).toEqual([3, 4, 5]);
    expect(rest.nextCursor).toBeNull();
    expect(rest.items[0]).toMatchObject({ tool: "fetch_url", outbound: true, at: "2026-11-16T00:00:02.000Z" });
    expect(await readInfoPage(data, "inf:1", 1)).toEqual({ n: 1, url: "https://e.com/0?x", title: "T", markdown: "# md" });
    expect(await readInfoPage(data, "inf:1", 2)).toBeNull();
    expect(await readInfoPage(data, "inf:1", 0)).toBeNull();
    expect(await readInfoResultText(data, "inf:1")).toBe("全文");
    expect(JSON.parse(readFileSync(join(infoTaskDir(data, "inf:1"), "result.json"), "utf8"))).toMatchObject({ status: "completed", result: { summary: "结论：可以。" } });
    expect(await readInfoLog(data, "inf_none", 0, 10)).toEqual({ items: [], nextCursor: null });
    expect(await readInfoResultText(data, "inf_none")).toBeNull();
  });

  it("按字数分页", () => {
    expect(pageOf("abcdefg", 1, 3)).toEqual({ text: "abc", page: 1, pages: 3 });
    expect(pageOf("abcdefg", 3, 3)).toEqual({ text: "g", page: 3, pages: 3 });
    expect(pageOf("abcdefg", 9, 3)).toEqual({ text: "g", page: 3, pages: 3 });
    expect(pageOf("", 1, 3)).toEqual({ text: "", page: 1, pages: 1 });
  });
});

describe("结果的文字版和截断", () => {
  it("结论、发现（注明来源）、来源、没查到的", () => {
    expect(renderInfoResultText(result())).toBe(
      [
        "结论：\n结论：可以。",
        "发现：\n1. 第一条发现（来源 [1]）\n2. 第二条发现（来源 [2][1]）",
        "来源：\n[1] A — https://example.com/a（网页）\n[2] a.ts — src/a.ts（文件）",
        "没查到的：\n- 没查到 C",
      ].join("\n\n"),
    );
  });

  it("只有一份格式：result.md 用的 renderInfoResultText 就是 core 的 formatInfoResult（info_result、info_read 也用它）", () => {
    expect(renderInfoResultText).toBe(formatInfoResult);
  });

  it("截断用的字数模型和 core 的 formatInfoResult 逐字对得上（随机的结果，含首尾空白、空标题、没注来源）", () => {
    let seed = 7;
    const rnd = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % n;
    };
    const word = () => [" ", "", "甲", "ab ", "\n乙", "  x  "][rnd(6)]!.repeat(1 + rnd(4));
    for (let k = 0; k < 300; k++) {
      const r = result({
        summary: word(),
        findings: Array.from({ length: rnd(5) }, () => ({ claim: word(), sourceRefs: Array.from({ length: rnd(3) }, () => 1 + rnd(12)) })),
        sources: Array.from({ length: rnd(5) }, (_, i) => ({ n: 1 + rnd(12) + i, kind: (["url", "file", "mcp"] as const)[rnd(3)]!, ref: word(), title: word() })),
        gaps: Array.from({ length: rnd(4) }, word),
      });
      expect(renderedLength(r)).toBe(formatInfoResult(r).length);
      const max = 1 + rnd(120);
      const fit = fitInfoResult(r, max);
      if (fit !== r) expect(formatInfoResult(fit).length).toBeLessThanOrEqual(Math.max(max, "结论：\n（没有写结论）".length));
    }
  });

  it("没超就原样；超了截到 maxChars 以内，结论优先，truncated 记 true", () => {
    const r = result();
    expect(fitInfoResult(r, 10_000)).toBe(r);
    const big = result({
      summary: "结".repeat(3000),
      findings: Array.from({ length: 50 }, (_, i) => ({ claim: `发现 ${i} ${"x".repeat(100)}`, sourceRefs: [i + 1] })),
      sources: Array.from({ length: 50 }, (_, i) => ({ n: i + 1, kind: "url" as const, ref: `https://e.com/${i}`, title: `T${i}` })),
    });
    for (const max of [8000, 2000, 500, 50]) {
      const fit = fitInfoResult(big, max);
      expect(fit.truncated).toBe(true);
      expect(renderInfoResultText(fit).length).toBeLessThanOrEqual(max);
      expect(fit.summary.startsWith("结结结")).toBe(true);
    }
    // 留下的发现引用的来源一并留下
    const mid = fitInfoResult(big, 8000);
    const refs = new Set(mid.findings.flatMap((f) => f.sourceRefs));
    for (const n of refs) expect(mid.sources.some((s) => s.n === n)).toBe(true);
  });

  it("maxChars 小到结论都放不下：结论截到放得下为止（放不下就只剩占位）", () => {
    const r = result({ summary: "结".repeat(300) });
    for (const max of [12, 9, 3]) {
      const fit = fitInfoResult(r, max);
      expect(renderInfoResultText(fit).length).toBeLessThanOrEqual(Math.max(max, "结论：\n（没有写结论）".length));
      expect(fit).toMatchObject({ findings: [], sources: [], gaps: [], truncated: true });
    }
  });

  it("几万条很短的项、按存储上限 20 万字截：字数按部分累加，不是每放一项重拼全文（平方级会卡住事件循环几十秒）", () => {
    const max = 200_000;
    const many = 40_000;
    const cases = [
      result({ findings: Array.from({ length: many }, (_, i) => ({ claim: `发现${i}`, sourceRefs: [] })), sources: [], gaps: [] }),
      result({ findings: [], sources: Array.from({ length: many }, (_, i) => ({ n: many - i, kind: "url" as const, ref: `u${i}`, title: "" })), gaps: [] }),
      result({ findings: [], sources: [], gaps: Array.from({ length: many }, (_, i) => `缺${i}`) }),
    ];
    for (const r of cases) {
      const t0 = performance.now();
      const fit = fitInfoResult(r, max);
      expect(performance.now() - t0).toBeLessThan(3000);
      const text = renderInfoResultText(fit);
      expect(text.length).toBeLessThanOrEqual(max);
      // 放到快满为止（剩下的空放不下下一项）
      expect(text.length).toBeGreaterThan(max - 100);
      expect(fit.truncated).toBe(true);
    }
    // 来源照编号排
    const ns = fitInfoResult(cases[1]!, max).sources.map((s) => s.n);
    expect(ns).toEqual([...ns].sort((a, b) => a - b));
  });
});

describe("checkInfoSettingsPatch：allowedDirs", () => {
  const env = { dataDir: "/home/u/.local/share/opendots", home: "/home/u", masterKeyFile: "/home/u/.config/opendots/master.key", platform: "linux" as const, realpath: () => null };

  it("没带 allowedDirs 的补丁放行；正常的目录放行", () => {
    expect(checkInfoSettingsPatch({ info: { maxPages: 3 } }, env)).toBeNull();
    expect(checkInfoSettingsPatch({ patrol: {} }, env)).toBeNull();
    expect(checkInfoSettingsPatch({ info: { allowedDirs: ["/home/u/projects", "/srv/docs/"] } }, env)).toBeNull();
  });

  it("拒绝根、主目录、数据目录、主密钥目录，以及包含它们的、在数据目录里的", () => {
    const bad = (d: string) => checkInfoSettingsPatch({ info: { allowedDirs: [d] } }, env);
    expect(bad("/")).toMatch(/根目录/);
    expect(bad("/home/u")).toMatch(/不能是主目录/);
    expect(bad("/home/u/")).toMatch(/不能是主目录/);
    expect(bad("/home")).toMatch(/不能包含主目录/);
    expect(bad("/home/u/.local/share/opendots")).toMatch(/数据目录/);
    expect(bad("/home/u/.local/share/opendots/worktrees")).toMatch(/在数据目录里面/);
    expect(bad("/home/u/.config/opendots")).toMatch(/主密钥所在目录/);
    expect(bad("/home/u/.config")).toMatch(/包含主密钥所在目录/);
    expect(bad("relative/dir")).toMatch(/绝对路径/);
    expect(checkInfoSettingsPatch({ info: { allowedDirs: "x" } }, env)).toMatch(/目录列表/);
  });

  it("按 realpath 再查一遍：符号链接指向主目录也拒绝", () => {
    const e = { ...env, realpath: (p: string) => (p === "/srv/link" ? "/home/u" : null) };
    expect(checkInfoSettingsPatch({ info: { allowedDirs: ["/srv/link"] } }, e)).toMatch(/主目录/);
  });

  it("受保护的目录本身是符号链接：按它指向的位置也挡住（包含它、在它里面）", () => {
    const real: Record<string, string> = { "/home/u": "/mnt/disk/u", "/home/u/.local/share/opendots": "/mnt/fast/opendots" };
    const e = { ...env, realpath: (p: string) => real[p] ?? null };
    const bad = (d: string) => checkInfoSettingsPatch({ info: { allowedDirs: [d] } }, e);
    expect(bad("/mnt/disk")).toMatch(/不能包含主目录/);
    expect(bad("/mnt/disk/u")).toMatch(/不能是主目录/);
    expect(bad("/mnt/fast")).toMatch(/不能包含数据目录/);
    expect(bad("/mnt/fast/opendots/worktrees")).toMatch(/在数据目录里面/);
    // 主目录里面的项目照样能填
    expect(bad("/mnt/disk/u/projects")).toBeNull();
    expect(bad("/mnt/other")).toBeNull();
  });

  it("Windows：不区分大小写，拒绝 UNC、设备路径和盘符相对路径", () => {
    const w = { dataDir: "C:\\Users\\U\\AppData\\Local\\OpenDots", home: "C:\\Users\\U", masterKeyFile: "C:\\Users\\U\\AppData\\Roaming\\OpenDots\\master.key", platform: "win32" as const, realpath: () => null };
    const bad = (d: string) => checkInfoSettingsPatch({ info: { allowedDirs: [d] } }, w);
    expect(bad("c:\\users\\u")).toMatch(/主目录/);
    expect(bad("C:\\")).toMatch(/根目录/);
    expect(bad("\\\\server\\share")).toMatch(/UNC/);
    expect(bad("\\\\?\\C:\\x")).toMatch(/UNC/);
    expect(bad("C:foo")).toMatch(/盘符相对/);
    expect(bad("D:\\Projects")).toBeNull();
  });
});
