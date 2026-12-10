// SPDX-License-Identifier: GPL-3.0-or-later
// 本地读取的加固（审查时补的）：glob 不回溯爆炸、scope.paths 写错时不放宽、Linux 上 `..\..` 不绕过字符串检查、
// 目录在检查之后被换成符号链接、/proc 这类伪文件系统、截断处的密钥、拒绝读取的日志脱敏。
import { lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { InfoTask } from "@opendots/contracts";
import { compileGlob, GLOB_MAX_ALTERNATIVES, GlobTooComplex } from "./glob.ts";
import { createLocalToolProvider, extraDenyPaths, InfoScopeError, LocalGuard, PathDenied, ScopeFilter } from "./index.ts";
import { dotEntity, fakeStore, infoTask, settingsWith, testCtx, textOf, toolNamed, workspaceEntity } from "./testing.ts";

let base: string;
let dataDir: string;
let wt: string;
let outside: string;
let home: string;

function w(p: string, content: string): void {
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, content);
}

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "od-local-hard-"));
  dataDir = join(base, "data");
  wt = join(dataDir, "worktrees", "wt");
  outside = join(base, "outside");
  home = join(base, "home");
  w(join(wt, "src", "a.ts"), "export const hello = 1;\n");
  w(join(wt, "src", "deep", "b.ts"), "hello deep\n");
  w(join(wt, "README.md"), "hello readme\n");
  // 目录名像文件名："*.md" 不该把它下面的文件选进来
  w(join(wt, "notes.md", "secret.txt"), "hello hidden in dir\n");
  w(join(wt, "notes.md", "inner.md"), "hello inner md\n");
  w(join(wt, `${"e".repeat(60)}.txt`), "hello long name\n");
  w(join(outside, "secret.txt"), "outside secret\n");
  w(join(outside, "inner", "x.txt"), "x\n");
  mkdirSync(home, { recursive: true });
  symlinkSync("src", join(wt, "src-link"), "dir");
});

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

function task(paths: string[] = []): InfoTask {
  return infoTask({ mode: "local", scope: { roots: [wt], workspaceIds: ["ws_1"], paths } });
}

async function open(t: InfoTask, opts: { redact?: (s: string) => string; maxChars?: number } = {}) {
  const provider = createLocalToolProvider({
    store: fakeStore({ dots: [dotEntity()], workspaces: [workspaceEntity({ id: "ws_1", path: wt })] }),
    denyRead: () => [],
    home,
    env: {},
    platform: process.platform,
    ...(opts.maxChars ? { limits: { maxChars: opts.maxChars } } : {}),
  });
  const ctx = testCtx(t, { dataDir, settings: settingsWith(), ...(opts.redact ? { redact: opts.redact } : {}) });
  const set = await provider(ctx);
  const call = async (tool: string, args: Record<string, unknown>) => textOf(await toolNamed(set.tools, tool).execute("c", args, undefined));
  return { set, ctx, call };
}

async function guardFor(root: string): Promise<LocalGuard> {
  return LocalGuard.create({ roots: [root], dataDir, denyPaths: [], platform: process.platform, scope: new ScopeFilter([], [root], process.platform), workspaceRoots: true });
}

describe("glob 不回溯爆炸（模型和 Dot 给的 glob 在主线程上匹配）", () => {
  it("常见写法照常", () => {
    expect(compileGlob("*.ts")("a.ts")).toBe(true);
    expect(compileGlob("*.ts")("a.tsx")).toBe(false);
    expect(compileGlob("src/**/*.ts")("src/a.ts")).toBe(true);
    expect(compileGlob("src/**/*.ts")("src/x/y/a.ts")).toBe(true);
    expect(compileGlob("src/**/*.ts")("lib/a.ts")).toBe(false);
    expect(compileGlob("src/*")("src/x/a.ts")).toBe(false);
    expect(compileGlob("**")("a/b/c")).toBe(true);
    expect(compileGlob("*.{ts,md}")("README.md")).toBe(true);
    expect(compileGlob("{src,lib}/{a,b}.ts")("lib/b.ts")).toBe(true);
    expect(compileGlob("{src,{lib,test}}/*.ts")("test/x.ts")).toBe(true);
    expect(compileGlob("[ab]?.txt")("bx.txt")).toBe(true);
    expect(compileGlob("[!ab]?.txt")("bx.txt")).toBe(false);
    expect(compileGlob("[a-c]*")("cat")).toBe(true);
    expect(compileGlob("./src/*.ts")("src/a.ts")).toBe(true);
    expect(compileGlob("SRC/*.TS", { nocase: true })("src/a.ts")).toBe(true);
    expect(compileGlob("SRC/*.TS")("src/a.ts")).toBe(false);
    expect(compileGlob("a[")("a[")).toBe(true); // 没配对的 [ 当普通字符
  });

  it("一串 * 对着长名字也很快；花括号展开太多、模式太长直接报错", () => {
    const t0 = Date.now();
    const many = compileGlob(`${"*e".repeat(40)}q`);
    expect(many("e".repeat(255))).toBe(false);
    expect(compileGlob(`${"**/".repeat(30)}z`)(`${"x/".repeat(60)}y`)).toBe(false);
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(() => compileGlob("{a,b}".repeat(16))).toThrow(GlobTooComplex);
    expect(() => compileGlob("{a,b}".repeat(5))).not.toThrow(); // 32 个
    expect(() => compileGlob("{a,b}".repeat(6))).toThrow(new RegExp(String(GLOB_MAX_ALTERNATIVES)));
    expect(() => compileGlob("x".repeat(300))).toThrow(/太长/);
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  it("grep 的 glob：病态写法不卡住平台", async () => {
    const { call } = await open(task());
    let ticks = 0;
    const iv = setInterval(() => ticks++, 10);
    const t0 = Date.now();
    // node:path 的 matchesGlob 对这两个分别要几十秒和几分钟
    expect(await call("grep", { pattern: "hello", glob: `${"*e".repeat(12)}q` })).toContain("0 条");
    await expect(call("grep", { pattern: "hello", glob: "{a,b}".repeat(16) })).rejects.toThrow(/glob 写法不能用/);
    clearInterval(iv);
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(await call("grep", { pattern: "hello", glob: "src/**/*.ts" })).toContain("src/deep/b.ts:1:");
  });

  it("scope.paths 的 glob：病态写法不卡住，太复杂的那条不生效、也不放宽", async () => {
    const t0 = Date.now();
    const slow = await open(task([`${"*e".repeat(12)}q`]));
    await expect(slow.call("read_file", { path: "README.md" })).rejects.toThrow(/不在这次任务限定的路径里/);
    expect(await slow.call("grep", { pattern: "hello" })).toContain("0 条");
    const huge = await open(task(["{a,b}".repeat(16)]));
    await expect(huge.call("read_file", { path: "README.md" })).rejects.toThrow(/不在这次任务限定的路径里/);
    expect(Date.now() - t0).toBeLessThan(3000);
  });

  it("scope.paths 写了 .. 或者根目录以外的绝对路径：什么都不读（原来会整个放开）", async () => {
    for (const paths of [["../other"], [join(outside, "secret.txt")]]) {
      const { call } = await open(task(paths));
      await expect(call("read_file", { path: "README.md" })).rejects.toThrow(/不在这次任务限定的路径里/);
      await expect(call("list_dir", { path: "." })).rejects.toThrow(/不在这次任务限定的路径里/);
    }
  });
});

describe("没有 / 的 glob 只按文件名（最后一段）匹配", () => {
  it("ScopeFilter：*.md 选中任意层级下的 .md 文件，不因为上级目录名匹配就选中目录里的别的文件", () => {
    const f = new ScopeFilter(["*.md"], [wt], process.platform);
    expect(f.covers(0, "README.md")).toBe(true);
    expect(f.covers(0, "a/b/readme.md")).toBe(true);
    expect(f.covers(0, "x.md/secret.txt")).toBe(false);
    expect(f.covers(0, "x.md/deep/y.ts")).toBe(false);
    expect(f.covers(0, "x.md/inner.md")).toBe(true);
    // 目录照样能进去找（下面可能有匹配的文件），但不是整个在范围里
    expect(f.dir(0, "src")).toBe("ancestor");
    expect(f.dir(0, "x.md/deep")).toBe("ancestor");
  });

  it("工具：read_file、grep、list_dir 都不给 notes.md/ 目录下的非 .md 文件", async () => {
    const { call } = await open(task(["*.md"]));
    expect(await call("read_file", { path: "notes.md/inner.md" })).toContain("hello inner md");
    await expect(call("read_file", { path: "notes.md/secret.txt" })).rejects.toThrow(/不在这次任务限定的路径里/);
    const g = await call("grep", { pattern: "hello" });
    expect(g).toContain("README.md");
    expect(g).toContain("notes.md/inner.md");
    expect(g).not.toContain("secret.txt");
    expect(g).not.toContain("a.ts");
    const ls = await call("list_dir", { path: "notes.md" });
    expect(ls).toContain("inner.md");
    expect(ls).not.toContain("secret.txt");
  });
});

describe("Linux 上的 ..\\..：换成 / 之后再挡一次", () => {
  it("在不在都报同一句，不去碰根目录以外", async () => {
    const { call } = await open(task());
    const exists = "..\\..\\..\\..\\outside\\secret.txt";
    const missing = "..\\..\\..\\..\\outside\\nope.txt";
    await expect(call("read_file", { path: exists })).rejects.toThrow(/路径里不能有 \.\./);
    await expect(call("read_file", { path: missing })).rejects.toThrow(/路径里不能有 \.\./);
    await expect(call("list_dir", { path: "src\\..\\.." })).rejects.toThrow(/路径里不能有 \.\./);
    await expect(call("grep", { pattern: "x", path: "..\\..\\..\\..\\outside" })).rejects.toThrow(/路径里不能有 \.\./);
  });
});

describe.skipIf(process.platform !== "linux")("检查之后被换掉（Linux 上经 /proc/self/fd 核对）", () => {
  it("列目录：检查时是目录，列之前换成指向外面的符号链接，拒绝", async () => {
    const dir = join(wt, "swap");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "ok.txt"), "ok\n");
    const g = await guardFor(wt);
    const st = lstatSync(dir);
    expect(await g.readDir(dir, st, 100)).toEqual(["ok.txt"]);
    renameSync(dir, join(wt, "swap-old"));
    symlinkSync(outside, dir);
    await expect(g.readDir(dir, st, 100)).rejects.toThrow(PathDenied);
    // 上级目录被换成符号链接（最后一段 O_NOFOLLOW 挡不住的那种）：/proc/self/fd 的路径对不上
    const viaLink = join(wt, "src-link", "deep");
    await expect(g.readDir(viaLink, lstatSync(viaLink), 100)).rejects.toThrow(/换掉/);
    rmSync(dir);
    rmSync(join(wt, "swap-old"), { recursive: true, force: true });
  });

  it("读文件：上级目录在解析之后被换成符号链接，/proc/self/fd 对不上就拒绝", async () => {
    const g = await guardFor(wt);
    await expect(g.openFile(join(wt, "src-link", "a.ts"))).rejects.toThrow(/换掉/);
    const ok = await g.openFile(join(wt, "src", "a.ts"));
    await ok.fh.close();
  });

  it("一个目录里项很多时只取前面一部分", async () => {
    const dir = join(base, "many");
    mkdirSync(dir, { recursive: true });
    for (let i = 0; i < 50; i++) writeFileSync(join(dir, `f${i}`), "");
    const g = await guardFor(base);
    expect((await g.readDir(dir, lstatSync(dir), 10)).length).toBe(10);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("总 Dot 的根目录按真实路径核对", () => {
  it("allowedDirs 里的子目录被换成指向外面的符号链接：按失败处理", async () => {
    const allowed = join(base, "allowed");
    mkdirSync(join(allowed, "docs-real"), { recursive: true });
    writeFileSync(join(allowed, "docs-real", "n.md"), "笔记\n");
    symlinkSync(home, join(allowed, "docs"), "dir");
    const provider = createLocalToolProvider({
      store: fakeStore({ dots: [dotEntity({ role: "chief", projectIds: [] })] }),
      denyRead: () => [],
      home: join(base, "nohome"),
      env: {},
      platform: process.platform,
    });
    const mk = (root: string) => infoTask({ mode: "local", scope: { roots: [root], workspaceIds: [], paths: [] } });
    const settings = settingsWith({ allowedDirs: [allowed] });
    await expect(provider(testCtx(mk(join(allowed, "docs")), { dataDir, settings }))).rejects.toThrow(/实际指向/);
    const ok = await provider(testCtx(mk(join(allowed, "docs-real")), { dataDir, settings }));
    expect(textOf(await toolNamed(ok.tools, "read_file").execute("c", { path: "n.md" }, undefined))).toContain("笔记");
  });
});

describe("伪文件系统", () => {
  it("/proc、/sys、/dev 在拒绝读取的位置里；总 Dot 的 allowedDirs 指到 /proc 时按失败处理", async () => {
    const l = extraDenyPaths({ home: "/home/u", platform: "linux" });
    expect(l).toEqual(expect.arrayContaining(["/proc", "/sys", "/dev"]));
    expect(extraDenyPaths({ home: "/Users/u", platform: "darwin" })).toContain("/dev");
    expect(extraDenyPaths({ home: "C:\\Users\\u", platform: "win32" })).not.toContain("/proc");
    if (process.platform !== "linux") return;
    const provider = createLocalToolProvider({
      store: fakeStore({ dots: [dotEntity({ role: "chief", projectIds: [] })] }),
      denyRead: () => [],
      home,
      env: {},
      platform: process.platform,
    });
    const t = infoTask({ mode: "local", scope: { roots: ["/proc"], workspaceIds: [], paths: [] } });
    await expect(provider(testCtx(t, { dataDir, settings: settingsWith({ allowedDirs: ["/proc"] }) }))).rejects.toThrow(InfoScopeError);
  });
});

describe("截断处的密钥", () => {
  it("grep：一行截到 300 字，截在已知密钥值中间时也不露出前半截", async () => {
    const secret = "S3CRETVALUE-0123456789abcdef";
    w(join(wt, "cut", "conf.txt"), `${"x".repeat(290)}${secret}tail\n`);
    const { call } = await open(task(), { redact: (s) => s.replaceAll(secret, "‹secret›") });
    const t = await call("grep", { pattern: "tail", path: "cut" });
    expect(t).toContain("cut/conf.txt:1:");
    expect(t).not.toContain("S3CRET");
    rmSync(join(wt, "cut"), { recursive: true, force: true });
  });

  it("read_file：太长被截断的那一行，截断处的令牌不露出前半截", async () => {
    w(join(wt, "cut2", "min.js"), `${"y".repeat(990)}ghp_${"A".repeat(36)}${"z".repeat(5000)}\n下一行\n`);
    const { call } = await open(task(), { maxChars: 1000 });
    const t = await call("read_file", { path: "cut2/min.js" });
    expect(t).toContain("这一行太长，已截断");
    expect(t).not.toContain("ghp_");
    rmSync(join(wt, "cut2"), { recursive: true, force: true });
  });
});

describe("拒绝读取的日志", () => {
  it("请求的路径里的已知密钥值换成占位符再记", async () => {
    const { call, ctx } = await open(task(), { redact: (s) => s.replaceAll("tok-123456", "‹secret›") });
    await expect(call("read_file", { path: "../tok-123456" })).rejects.toThrow();
    const entry = ctx.logs.find((l) => l.kind === "local_denied");
    expect(JSON.stringify(entry)).not.toContain("tok-123456");
    expect(entry?.detail.path).toBe("../‹secret›");
  });
});
