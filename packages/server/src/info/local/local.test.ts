// SPDX-License-Identifier: GPL-3.0-or-later
// 本地读取（m2-spec 4.3 第 3 条、9.3、场景 54 的各条）：在临时目录里搭出工作区、数据目录、主目录，
// 核对根目录、路径检查、拒绝读取、内容扫描、二进制判断、符号链接、硬链接、FIFO、病态正则、上限和开始时的核对。
import { execFileSync } from "node:child_process";
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { InfoTask } from "@opendots/contracts";
import { createLocalToolProvider, InfoScopeError, LIMIT_TEXT, SECRET_PLACEHOLDER, type LocalLimits } from "./index.ts";
import { dotEntity, fakeStore, infoTask, settingsWith, testCtx, textOf, toolNamed, workspaceEntity } from "./testing.ts";

const KEY_LINES = ["-----BEGIN RSA PRIVATE KEY-----", "MIIEowIBAAKCAQEAsecretkeymaterialAAAA", "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQ", "-----END RSA PRIVATE KEY-----"];

let base: string;
let dataDir: string;
let wt1: string;
let wt2: string;
let outside: string;
let home: string;
let projects: string;
let hasFifo = false;

function w(p: string, content: string | Buffer): void {
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, content);
}

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "od-local-"));
  dataDir = join(base, "data");
  wt1 = join(dataDir, "worktrees", "wt1");
  wt2 = join(dataDir, "worktrees", "wt2");
  outside = join(base, "outside");
  home = join(base, "home");
  projects = join(home, "projects");
  w(join(dataDir, "opendots.db"), "数据库");
  w(join(dataDir, "outputs", "o.txt"), "输出");
  w(join(wt1, "README.md"), "# 说明\nhello readme\n");
  w(join(wt1, "src", "a.ts"), "export const hello = 1;\nconst token = 'AKIAIOSFODNN7EXAMPLE';\nconst pw = 'hunter2-known-secret';\n");
  w(join(wt1, "src", "b.ts"), "import { hello } from './a';\n");
  w(join(wt1, ".env"), "TOKEN=abc\n");
  w(join(wt1, ".git", "config"), "[remote]\n url = https://tok@example.invalid/r.git\n");
  w(join(wt1, ".bash_history"), "export SECRET=1\n");
  w(join(wt1, "server.pem"), "pem\n");
  w(join(wt1, "keys.txt"), ["开头", ...KEY_LINES, "结尾 hello"].join("\n") + "\n");
  w(join(wt1, "bin.dat"), Buffer.from([0x50, 0x4b, 0x00, 0x01, 0x02, 0x68, 0x65, 0x6c, 0x6c, 0x6f]));
  w(join(wt1, "big.txt"), Array.from({ length: 3000 }, (_, i) => `第 ${i + 1} 行`).join("\n") + "\n");
  w(join(wt1, "long.txt"), `${"x".repeat(5000)}\n第二行\n`);
  w(join(wt1, "node_modules", "pkg", "index.js"), "hello from node_modules\n");
  w(join(wt2, "other.txt"), "另一个工作区 hello\n");
  w(join(outside, "secret.txt"), "outside secret hello\n");
  w(join(outside, "sub", "x.txt"), "x\n");
  w(join(home, ".ssh", "id_rsa"), "ssh key\n");
  w(join(home, ".ssh", "known_hosts"), "hosts\n");
  w(join(home, ".docker", "config.json"), "{\"auths\":{}}\n");
  w(join(home, ".config", "google-chrome", "Default", "Preferences"), "{}\n");
  w(join(projects, "notes.md"), "笔记 hello\n");
  symlinkSync(join(outside, "secret.txt"), join(wt1, "link-out"));
  symlinkSync("src/a.ts", join(wt1, "link-in"));
  symlinkSync("src", join(wt1, "src-link"), "dir");
  symlinkSync("../../opendots.db", join(wt1, "link-data"));
  symlinkSync(outside, join(wt1, "dirlink"), "dir");
  symlinkSync("loop2", join(wt1, "loop1"));
  symlinkSync("loop1", join(wt1, "loop2"));
  symlinkSync(".env", join(wt1, "env-link"));
  w(join(outside, "hard-target.txt"), "硬链接的目标\n");
  linkSync(join(outside, "hard-target.txt"), join(wt1, "hard.txt"));
  try {
    execFileSync("mkfifo", [join(wt1, "fifo")]);
    hasFifo = true;
  } catch {
    hasFifo = false;
  }
});

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

function specialistTask(over: Partial<InfoTask["scope"]> = {}): InfoTask {
  return infoTask({ mode: "local", scope: { roots: [wt1], workspaceIds: ["ws_1"], paths: [], ...over } });
}

function specialistStore(wsOver: Parameters<typeof workspaceEntity>[0] = { id: "ws_1", path: wt1 }) {
  return fakeStore({ dots: [dotEntity()], workspaces: [workspaceEntity(wsOver), workspaceEntity({ id: "ws_2", path: wt2 })] });
}

async function open(task: InfoTask, opts: { store?: ReturnType<typeof fakeStore>; allowedDirs?: string[]; limits?: Partial<LocalLimits>; ctx?: Partial<Parameters<typeof testCtx>[1]> } = {}) {
  const provider = createLocalToolProvider({
    store: opts.store ?? specialistStore(),
    denyRead: () => [join(dataDir, "opendots.db"), join(home, ".ssh"), join(home, ".docker", "config.json")],
    home,
    env: {},
    platform: process.platform,
    ...(opts.limits ? { limits: opts.limits } : {}),
  });
  const ctx = testCtx(task, { dataDir, settings: settingsWith({ allowedDirs: opts.allowedDirs ?? [] }), ...opts.ctx });
  const set = await provider(ctx);
  const call = async (tool: string, args: Record<string, unknown>) => {
    const r = await toolNamed(set.tools, tool).execute("call_1", args, undefined);
    return textOf(r);
  };
  return { set, ctx, call };
}

async function denied(call: (t: string, a: Record<string, unknown>) => Promise<string>, path: string, re: RegExp): Promise<void> {
  await expect(call("read_file", { path })).rejects.toThrow(re);
}

describe("工具集", () => {
  it("local 模式只有 list_dir、read_file、grep，没有联网的工具；web 模式返回空", async () => {
    const { set } = await open(specialistTask());
    expect(set.tools.map((t) => t.name)).toEqual(["list_dir", "read_file", "grep"]);
    await set.close();
    const web = createLocalToolProvider({ store: specialistStore(), denyRead: () => [], home, env: {} });
    const s2 = await web(testCtx(infoTask({ mode: "web" }), { dataDir }));
    expect(s2.tools).toEqual([]);
  });
});

describe("专业 Dot 只读选定的工作区", () => {
  it("读工作区里的文件；带行号；已知密钥值和令牌换成占位符", async () => {
    const { call, ctx } = await open(specialistTask(), { ctx: { redact: (s) => s.replaceAll("hunter2-known-secret", "‹secret:pw›") } });
    const t = await call("read_file", { path: "src/a.ts" });
    expect(t).toContain("1\texport const hello = 1;");
    expect(t).toContain(SECRET_PLACEHOLDER);
    expect(t).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(t).toContain("‹secret:pw›");
    expect(t).not.toContain("hunter2-known-secret");
    expect(t).toContain("文件结束");
    expect(ctx.taken.tool_call).toBe(1);
    expect(ctx.taken.chars).toBe(t.length);
    // 绝对路径也行
    expect(await call("read_file", { path: join(wt1, "src", "b.ts") })).toContain("import { hello }");
  });

  it("别的工作区、数据目录、外面的文件、.. 都读不到", async () => {
    const { call, ctx } = await open(specialistTask());
    await denied(call, join(wt2, "other.txt"), /不在可读的范围里/);
    await denied(call, join(dataDir, "opendots.db"), /不在可读的范围里/);
    await denied(call, join(outside, "secret.txt"), /不在可读的范围里/);
    await denied(call, "../wt2/other.txt", /\.\./);
    await denied(call, "src/../../wt2/other.txt", /\.\./);
    expect(ctx.logs.filter((l) => l.kind === "local_denied").length).toBe(5);
  });

  it("按名字拒绝：.env、.git/config、.bash_history、*.pem；经符号链接指向 .env 的也拒", async () => {
    const { call } = await open(specialistTask());
    await denied(call, ".env", /按名字拒绝读取/);
    await denied(call, ".git/config", /按名字拒绝读取/);
    await denied(call, ".bash_history", /按名字拒绝读取/);
    await denied(call, "server.pem", /按名字拒绝读取/);
    await denied(call, "env-link", /按名字拒绝读取/);
  });

  it("符号链接：指向外面的、指向数据目录的、目录链接都拒；指向里面的照常；绕成环的报错", async () => {
    const { call } = await open(specialistTask());
    await denied(call, "link-out", /指向可读范围以外/);
    await denied(call, "link-data", /指向可读范围以外/);
    await denied(call, "dirlink/secret.txt", /指向可读范围以外/);
    await denied(call, "loop1", /太多层/);
    expect(await call("read_file", { path: "link-in" })).toContain("export const hello");
    expect(await call("read_file", { path: "src-link/b.ts" })).toContain("import { hello }");
  });

  it("硬链接到外面的文件被拒", async () => {
    const { call } = await open(specialistTask());
    await denied(call, "hard.txt", /硬链接/);
  });

  it.skipIf(process.platform === "win32")("FIFO 被拒，而且不卡住", async () => {
    if (!hasFifo) return;
    const { call } = await open(specialistTask());
    const t0 = Date.now();
    await denied(call, "fifo", /命名管道/);
    // 目录里有 FIFO 时 grep 照样跑完
    const g = await call("grep", { pattern: "hello" });
    expect(g).toContain("src/a.ts:1:");
    expect(Date.now() - t0).toBeLessThan(5000);
  });

  it("二进制文件只返回大小", async () => {
    const { call } = await open(specialistTask());
    expect(await call("read_file", { path: "bin.dat" })).toBe("bin.dat 是二进制文件（10 字节），不返回内容。");
  });

  it("目录：read_file 提示用 list_dir；找不到的文件报找不到", async () => {
    const { call } = await open(specialistTask());
    await denied(call, "src", /list_dir/);
    await denied(call, "nope.txt", /找不到/);
  });
});

describe("内容扫描", () => {
  it("私钥块换成占位符；从私钥中间开始读也看不到", async () => {
    const { call } = await open(specialistTask());
    const t = await call("read_file", { path: "keys.txt" });
    expect(t).toContain(`2\t${SECRET_PLACEHOLDER}`);
    expect(t).not.toContain("MIIEowIBAAKCAQEA");
    expect(t).not.toContain("b3BlbnNz");
    expect(t).toContain("6\t结尾 hello");
    const mid = await call("read_file", { path: "keys.txt", offset: 3, limit: 2 });
    expect(mid).not.toContain("b3BlbnNz");
    expect(mid).not.toContain("END RSA");
    expect(mid).toContain(SECRET_PLACEHOLDER);
  });

  it("grep 不返回私钥块里的行", async () => {
    const { call } = await open(specialistTask());
    expect(await call("grep", { pattern: "b3BlbnNz" })).toContain("0 条");
    expect(await call("grep", { pattern: "PRIVATE KEY" })).toContain("0 条");
    expect(await call("grep", { pattern: "结尾 hello", path: "keys.txt" })).toContain("keys.txt:6: 结尾 hello");
  });
});

describe("list_dir", () => {
  it("照样列出拒绝读取的名字但标不可读；符号链接只描述不展开；FIFO、硬链接标出来", async () => {
    const { call } = await open(specialistTask());
    const t = await call("list_dir", { path: "." });
    const line = (name: string) => t.split("\n").find((l) => l.startsWith(name)) ?? "";
    expect(line(".env ")).toContain("不可读");
    expect(line(".git/")).toContain("不可读");
    expect(line(".bash_history")).toContain("不可读");
    expect(line("server.pem")).toContain("不可读");
    expect(line("hard.txt")).toContain("硬链接，不可读");
    expect(line("link-out")).toContain("指向可读范围以外");
    expect(line("dirlink")).toContain("指向可读范围以外");
    expect(line("link-in")).toContain("-> src/a.ts");
    expect(line("src/a.ts")).toMatch(/\d+ 字节/);
    expect(line("node_modules/")).toContain("不展开");
    if (hasFifo) expect(line("fifo")).toContain("命名管道，不可读");
    expect(t).not.toContain(".git/config");
    expect(t).not.toContain("secret.txt");
  });

  it("深度和条数上限", async () => {
    const { call } = await open(specialistTask(), { limits: { listMaxEntries: 5 } });
    const t = await call("list_dir", { path: ".", depth: 1 });
    expect(t).toContain("已列满 5 项");
    const one = await call("list_dir", { path: "src", depth: 1 });
    expect(one).toContain("src/a.ts");
  });
});

describe("read_file 的分页和截断", () => {
  it("每次最多 2000 行，提示下一次的 offset", async () => {
    const { call } = await open(specialistTask());
    const p1 = await call("read_file", { path: "big.txt" });
    expect(p1).toContain("第 1–2000 行");
    expect(p1).toContain("用 offset=2001 接着读");
    const p2 = await call("read_file", { path: "big.txt", offset: 2001 });
    expect(p2).toContain("2001\t第 2001 行");
    expect(p2).toContain("3000\t第 3000 行");
    expect(p2).toContain("文件结束，共 3000 行");
    expect(await call("read_file", { path: "big.txt", offset: 5000 })).toContain("只有 3000 行");
    const exact = await call("read_file", { path: "big.txt", offset: 2991, limit: 10 });
    expect(exact).toContain("文件结束");
  });

  it("一行太长时按字数截断，不会读到行尾", async () => {
    const { call } = await open(specialistTask(), { limits: { maxChars: 1000 } });
    const t = await call("read_file", { path: "long.txt" });
    expect(t).toContain("这一行太长，已截断");
    expect(t).toContain("用 offset=2 接着读");
    expect(t.length).toBeLessThan(1200);
    expect(await call("read_file", { path: "long.txt", offset: 2 })).toContain("2\t第二行");
  });

  it("为了跳到 offset 扫过上限还没到就停下，提示文件太大", async () => {
    const { call } = await open(specialistTask(), { limits: { skipMaxBytes: 4096 } });
    const t = await call("read_file", { path: "big.txt", offset: 2900 });
    expect(t).toContain("太大");
  });
});

describe("grep", () => {
  it("默认按字面量；跳过 node_modules、.git、符号链接和拒绝读取的文件；glob 筛选", async () => {
    const { call } = await open(specialistTask());
    const t = await call("grep", { pattern: "hello" });
    expect(t).toContain("src/a.ts:1: export const hello = 1;");
    expect(t).toContain("README.md:2: hello readme");
    expect(t).not.toContain("node_modules");
    expect(t).not.toContain("outside secret");
    expect(t).not.toContain("link-in");
    expect(t).toMatch(/符号链接/);
    const ts = await call("grep", { pattern: "hello", glob: "*.ts" });
    expect(ts).toContain("src/b.ts:1:");
    expect(ts).not.toContain("README.md");
    const lit = await call("grep", { pattern: "hello.*readme" });
    expect(lit).toContain("0 条");
  });

  it("regex: true 时按正则；写法不对报错", async () => {
    const { call } = await open(specialistTask());
    expect(await call("grep", { pattern: "hello.*readme", regex: true })).toContain("README.md:2:");
    await expect(call("grep", { pattern: "(", regex: true })).rejects.toThrow(/正则写法有误/);
  });

  it("病态正则在时限内中止，平台照常响应", async () => {
    const dir = join(wt1, "evil");
    w(join(dir, "a.txt"), `${"a".repeat(40)}!\n`);
    const { call } = await open(specialistTask(), { limits: { regexTimeoutMs: 300 } });
    let ticks = 0;
    const iv = setInterval(() => ticks++, 20);
    const t0 = Date.now();
    const t = await call("grep", { pattern: "(a+)+$", regex: true, path: "evil" });
    const ms = Date.now() - t0;
    clearInterval(iv);
    expect(t).toContain("正则太慢，已中止，请改用字面量");
    expect(ms).toBeLessThan(3000);
    expect(ticks).toBeGreaterThan(5);
    // 之后照常能用（换一个宽松的时限：机器负载高时起 worker 线程本身就可能超过 300 毫秒，那样测的就不是"中止之后还能用"了）
    const again = await open(specialistTask(), { limits: { regexTimeoutMs: 10_000 } });
    expect(await again.call("grep", { pattern: "a+!", regex: true, path: "evil" })).toContain("evil/a.txt:1:");
    rmSync(dir, { recursive: true, force: true });
  });

  it("扫描预算：项数和字节数", async () => {
    const { call } = await open(specialistTask(), { limits: { scanMaxEntries: 3 } });
    expect(await call("grep", { pattern: "hello" })).toContain("到了这次的扫描上限");
    const b = await open(specialistTask(), { limits: { scanMaxBytes: 10 } });
    expect(await b.call("grep", { pattern: "hello" })).toContain("到了这次的扫描上限");
  });

  it("停止时尽快返回", async () => {
    const { call, ctx } = await open(specialistTask());
    ctx.abort.abort(new Error("停了"));
    await expect(call("grep", { pattern: "hello" })).rejects.toThrow(/停了/);
  });
});

describe("上限", () => {
  it("工具调用到上限后返回提示，不抛错", async () => {
    const { call } = await open(specialistTask(), { ctx: { caps: { tool_call: 1 } } });
    expect(await call("read_file", { path: "README.md" })).toContain("hello readme");
    expect(await call("read_file", { path: "README.md" })).toBe(LIMIT_TEXT);
  });

  it("字数计入 maxCharsRead，到了上限不再交出内容", async () => {
    const { call } = await open(specialistTask(), { ctx: { caps: { chars: 50 } } });
    expect(await call("read_file", { path: "big.txt" })).toBe(LIMIT_TEXT);
  });
});

describe("根目录套在一起（项目目录里放着数据目录，又选了数据目录下本任务的 worktree）", () => {
  // 项目根目录 base 里有数据目录 base/data，worktree wt1 在 base/data/worktrees 下。
  const nestedStore = () =>
    fakeStore({
      dots: [dotEntity()],
      workspaces: [workspaceEntity({ id: "ws_root", path: base, kind: "project_root" }), workspaceEntity({ id: "ws_1", path: wt1 }), workspaceEntity({ id: "ws_2", path: wt2 })],
    });
  const nestedTask = (paths: string[] = []) => infoTask({ mode: "local", scope: { roots: [base, wt1], workspaceIds: ["ws_root", "ws_1"], paths } });

  it("本任务的 worktree 照常读（按最里面的根目录算），数据目录里别的一律不读", async () => {
    const { call } = await open(nestedTask(), { store: nestedStore() });
    expect(await call("read_file", { path: join(wt1, "src", "b.ts") })).toContain("import { hello }");
    expect(await call("list_dir", { path: wt1 })).toContain("README.md");
    expect(await call("read_file", { path: "outside/secret.txt" })).toContain("outside secret");
    await denied(call, join(wt2, "other.txt"), /是 OpenDots 的数据目录，不读/);
    await denied(call, "data/outputs/o.txt", /是 OpenDots 的数据目录，不读/);
    await denied(call, join(wt1, ".env"), /按名字拒绝读取/);
  });

  it("scope.paths 里的绝对路径挂在最里面的根目录上", async () => {
    const { call } = await open(nestedTask([join(wt1, "src")]), { store: nestedStore() });
    expect(await call("read_file", { path: join(wt1, "src", "b.ts") })).toContain("import { hello }");
    await denied(call, join(wt1, "README.md"), /不在这次任务限定的路径里/);
    await denied(call, "outside/secret.txt", /不在这次任务限定的路径里/);
  });
});

describe("scope.paths 进一步限定", () => {
  it("只能读限定的路径；列目录只列通往范围的项", async () => {
    const { call } = await open(specialistTask({ paths: ["src"] }));
    expect(await call("read_file", { path: "src/a.ts" })).toContain("hello");
    await denied(call, "README.md", /不在这次任务限定的路径里/);
    const t = await call("list_dir", { path: "." });
    expect(t).toContain("src/");
    expect(t).not.toContain("README.md");
    const g = await call("grep", { pattern: "hello" });
    expect(g).not.toContain("README.md");
    expect(g).toContain("src/a.ts:1:");
  });

  it("glob 写法", async () => {
    const { call } = await open(specialistTask({ paths: ["*.md"] }));
    expect(await call("read_file", { path: "README.md" })).toContain("hello readme");
    await denied(call, "src/a.ts", /不在这次任务限定的路径里/);
  });
});

describe("总 Dot：只读 allowedDirs", () => {
  const chief = () => fakeStore({ dots: [dotEntity({ role: "chief", projectIds: [] })], workspaces: [workspaceEntity({ id: "ws_1", path: wt1 })] });
  const chiefTask = (roots: string[], workspaceIds: string[] = []) => infoTask({ mode: "local", scope: { roots, workspaceIds, paths: [] } });

  it("读 allowedDirs 下的文件", async () => {
    const { call } = await open(chiefTask([projects]), { store: chief(), allowedDirs: [projects] });
    expect(await call("read_file", { path: "notes.md" })).toContain("笔记 hello");
  });

  it("拒绝读取列表、凭据目录、浏览器配置照样生效", async () => {
    const { call } = await open(chiefTask([home]), { store: chief(), allowedDirs: [home] });
    await denied(call, ".ssh/known_hosts", /拒绝读取的列表/);
    await denied(call, ".docker/config.json", /拒绝读取的列表/);
    await denied(call, ".config/google-chrome/Default/Preferences", /拒绝读取的列表/);
    expect(await call("read_file", { path: "projects/notes.md" })).toContain("笔记");
    const ls = await call("list_dir", { path: ".", depth: 1 });
    expect(ls).toMatch(/\.ssh\/ +（不可读）/);
  });

  it("allowedDirs 包含数据目录时，数据目录里的一律不读（包括 worktree）", async () => {
    const { call } = await open(chiefTask([base]), { store: chief(), allowedDirs: [base] });
    expect(await call("read_file", { path: "outside/secret.txt" })).toContain("outside secret");
    await denied(call, "data/outputs/o.txt", /数据目录/);
    await denied(call, "data/worktrees/wt1/src/a.ts", /数据目录/);
    const g = await call("grep", { pattern: "hello" });
    expect(g).not.toContain("worktrees");
    expect(g).toContain("outside/secret.txt:1:");
  });

  it("总 Dot 读不了工作区；根目录就是数据目录时按失败处理", async () => {
    await expect(open(chiefTask([wt1], ["ws_1"]), { store: chief(), allowedDirs: [wt1] })).rejects.toThrow(/总 Dot 不能读工作区/);
    await expect(open(chiefTask([dataDir]), { store: chief(), allowedDirs: [dataDir] })).rejects.toThrow(/数据目录/);
    await expect(open(chiefTask([join(dataDir, "worktrees")]), { store: chief(), allowedDirs: [join(dataDir, "worktrees")] })).rejects.toThrow(/数据目录/);
  });

  it("根目录不在 allowedDirs 里（被你从设置里删掉了）按失败处理", async () => {
    await expect(open(chiefTask([projects]), { store: chief(), allowedDirs: [] })).rejects.toThrow(InfoScopeError);
  });

  it("根目录本身在拒绝读取的位置时按失败处理", async () => {
    await expect(open(chiefTask([join(home, ".ssh")]), { store: chief(), allowedDirs: [home] })).rejects.toThrow(/拒绝读取/);
  });
});

describe("开始时重新核对（排队期间的变化）", () => {
  it("T05 工作区归属已变，打开读取工具前拒绝旧任务", async () => {
    const store = specialistStore({ id: "ws_1", path: wt1, workOrderId: "wo_b" });
    await expect(open({ ...specialistTask(), workOrderId: "wo_a" }, { store })).rejects.toThrow(/任务单不匹配/);
  });

  it("工作区被删掉、不是 ready、路径变了、项目解绑，都按失败处理", async () => {
    await expect(open(specialistTask(), { store: specialistStore({ id: "ws_1", path: wt1, status: "removed" }) })).rejects.toThrow(/removed/);
    await expect(open(specialistTask(), { store: specialistStore({ id: "ws_1", path: wt2 }) })).rejects.toThrow(/路径变了/);
    await expect(open(specialistTask(), { store: specialistStore({ id: "ws_1", path: wt1, projectId: "prj_other" }) })).rejects.toThrow(/不归这个 Dot 管/);
    await expect(open(specialistTask(), { store: fakeStore({ dots: [dotEntity()] }) })).rejects.toThrow(/不存在/);
    await expect(open(specialistTask(), { store: fakeStore({ workspaces: [workspaceEntity({ id: "ws_1", path: wt1 })] }) })).rejects.toThrow(/Dot 已经不存在/);
  });

  it("记录还是 ready 但目录已经被删了", async () => {
    const gone = join(dataDir, "worktrees", "gone");
    const task = infoTask({ mode: "local", scope: { roots: [gone], workspaceIds: ["ws_g"], paths: [] } });
    const store = fakeStore({ dots: [dotEntity()], workspaces: [workspaceEntity({ id: "ws_g", path: gone })] });
    await expect(open(task, { store })).rejects.toThrow(/不存在了/);
  });

  it("专业 Dot 的根目录必须是选定的工作区（allowedDirs 不给专业 Dot 用）", async () => {
    const task = infoTask({ mode: "local", scope: { roots: [projects], workspaceIds: ["ws_1"], paths: [] } });
    await expect(open(task, { allowedDirs: [projects] })).rejects.toThrow(/路径变了|不是选定工作区/);
    const noWs = infoTask({ mode: "local", scope: { roots: [projects], workspaceIds: [], paths: [] } });
    await expect(open(noWs, { allowedDirs: [projects] })).rejects.toThrow(/没有选定工作区/);
  });

  it("几个工作区一起读：相对路径按第一个，显示绝对路径", async () => {
    const task = infoTask({ mode: "local", scope: { roots: [wt1, wt2], workspaceIds: ["ws_1", "ws_2"], paths: [] } });
    const { call } = await open(task);
    expect(await call("read_file", { path: join(wt2, "other.txt") })).toContain("另一个工作区");
    const g = await call("grep", { pattern: "另一个工作区" });
    expect(g).toContain(join(wt2, "other.txt"));
    const ls = await call("list_dir", { path: ".", depth: 1 });
    expect(ls).toContain(`${wt1}/`);
    expect(ls).toContain(`${wt2}/`);
  });
});

describe("工具的说明", () => {
  it("写明根目录", async () => {
    const { set } = await open(specialistTask());
    const ctx = set.tools[0]!;
    expect(ctx.description).toContain(wt1);
  });
});
