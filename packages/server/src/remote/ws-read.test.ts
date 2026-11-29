// SPDX-License-Identifier: GPL-3.0-or-later
// D1（m7-spec 第 7 节）：Dot 读服务器上的文件、登记项目前的探测，经真的助手（本进程里，内存流接起两头）。
// 平台 git 在助手的平台容器（强制进程组方式）里真跑；仓库、助手的根目录、助手里 git 用的 HOME 都在临时目录里，不碰真的 home。
import { randomBytes } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Agent, Machine, Project, Workspace } from "@opendots/contracts";
import { createHelperRuntime, LIMITS, type LocalHello, parseBootId, PROTOCOL_VERSION, type WsReadResult } from "@opendots/remote-helper";
import { Git } from "../git/git.ts";
import { createLocalHost } from "../host/local.ts";
import { resolveCommand } from "../process/resolve.ts";
import { docDiffFor, probeRemoteProjectDir, recheckRemoteRead, workspaceReadFor } from "../runtime/workspace-io.ts";
import type { ReadStore } from "../types.ts";
import { docDiff } from "../workspace/read.ts";
import { isMachineUnavailableError } from "./errors.ts";
import { awaitHelperBanner, LocalMuxSession } from "./mux.ts";
import { createRemoteWorkspaceIo, type RemoteWorkspaceIo } from "./ws-read.ts";

vi.setConfig({ testTimeout: 60_000 });
const isLinux = process.platform === "linux";
const NONCE = "0123456789abcdef0123456789abcdef";
const MID = "mch_d1test";
const DOC_RULES = ["*.md", "docs/"];

let realGit: string | null = null;
beforeAll(() => {
  if (!isLinux) return;
  try {
    const p = realpathSync(resolveCommand("git", { env: { PATH: process.env.PATH ?? "/usr/bin:/bin" }, cwd: "/", platform: "linux" }));
    realGit = path.basename(p) === "git" ? p : null;
  } catch {
    realGit = null;
  }
});

interface Rig {
  base: string;
  home: string;
  session: LocalMuxSession;
  env: Record<string, string>;
  drop: () => Promise<void>;
}

const rigs: Rig[] = [];
afterEach(async () => {
  for (const r of rigs.splice(0)) {
    await r.drop().catch(() => {});
    await rm(r.base, { recursive: true, force: true });
  }
});

async function connect(): Promise<Rig> {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), "odr-d1-")));
  const home = path.join(base, "home");
  await mkdir(home);
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home };
  const instanceId = randomBytes(16).toString("hex");
  const toHelper = new PassThrough();
  const fromHelper = new PassThrough();
  const rt = createHelperRuntime({
    root: path.join(home, ".opendots-remote"),
    instanceId,
    nonce: NONCE,
    input: toHelper,
    output: fromHelper,
    log: () => {},
    facts: async () => ({
      helperVersion: "d".repeat(64),
      bootId: parseBootId(readFileSync("/proc/sys/kernel/random/boot_id", "utf8")),
      identity: { machineIdHash: "f".repeat(64), uid: process.getuid?.() ?? 0 },
    }),
    heartbeat: null,
    process: { force: "pgroup", killWaitMs: 5_000 },
    env,
  });
  const banner = await awaitHelperBanner(fromHelper, NONCE, { timeoutMs: 10_000 });
  if (banner.kind !== "found") throw new Error(`没等到握手行：${banner.kind}`);
  const session = new LocalMuxSession({ input: banner.frames, output: toHelper, heartbeat: null });
  const hello: LocalHello = {
    protocol: PROTOCOL_VERSION,
    instanceId,
    limits: { ...LIMITS },
    settings: { paths: {}, proxy: {}, inheritEnv: [] },
    claudeRunnerHash: null,
    keepTmp: { agents: [], runs: [] },
  };
  await session.handshake(hello, 10_000);
  let dropped = false;
  const rig: Rig = {
    base,
    home,
    session,
    env,
    drop: async () => {
      if (dropped) return;
      dropped = true;
      session.close();
      toHelper.end();
      await rt.helper.done;
    },
  };
  rigs.push(rig);
  return rig;
}

async function raw(cwd: string, args: string[], env: Record<string, string>): Promise<string> {
  const { execFileSync } = await import("node:child_process");
  return execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", ...args], {
    cwd,
    env: { PATH: env.PATH!, HOME: env.HOME!, GIT_CONFIG_NOSYSTEM: "1", LANG: "C" },
    encoding: "utf8",
  });
}

async function initRepo(r: Rig, name = "proj"): Promise<{ root: string; start: string }> {
  const root = path.join(r.base, name);
  await mkdir(path.join(root, "docs"), { recursive: true });
  await mkdir(path.join(root, "src"), { recursive: true });
  await writeFile(path.join(root, "README.md"), "# 标题\n\n简介\n\n## 第二节\n\n内容\n");
  await writeFile(path.join(root, "docs", "guide.md"), "# 指南\n\n一\n");
  await writeFile(path.join(root, "src", "main.ts"), "export const x = 1;\n");
  await raw(root, ["init", "-q", "-b", "main"], r.env);
  await raw(root, ["add", "-A"], r.env);
  await raw(root, ["commit", "-q", "-m", "init"], r.env);
  const start = (await raw(root, ["rev-parse", "HEAD"], r.env)).trim();
  return { root, start };
}

/** 读模型里一台服务器、一个服务器上的项目和它的工作区。 */
function storeFor(root: string, opts: { machine?: boolean } = {}): { store: ReadStore; ws: Workspace } {
  const project = { id: "prj_r", name: "p", rootPath: root, docRules: DOC_RULES, machineId: MID } as unknown as Project;
  const machine = { id: MID, name: "gpu1" } as unknown as Machine;
  const ws = { id: "ws_r", projectId: "prj_r", path: root, kind: "project_root", status: "ready", machineId: MID } as unknown as Workspace;
  const tables: Record<string, Record<string, unknown>> = {
    projects: { prj_r: project },
    machines: opts.machine === false ? {} : { [MID]: machine },
    workspaces: { ws_r: ws },
  };
  return { store: { get: (coll: string, id: string) => tables[coll]?.[id] ?? null } as unknown as ReadStore, ws };
}

/** 本机的 Git 不该被用到：用到了就抛。 */
const localGitTrap = new Git({
  host: createLocalHost({
    env: {},
    tmpDir: "/nonexistent",
    worktreesDir: "/nonexistent",
    emptyHooksDir: "/nonexistent",
    exec: () => Promise.reject(new Error("服务器上的工作区不该用本机的 git")),
  }),
});

function ioOf(r: Rig, o: { git?: string | null; session?: () => LocalMuxSession | null } = {}): RemoteWorkspaceIo {
  return createRemoteWorkspaceIo({ machineId: MID, machineName: "gpu1", gitBinary: o.git === undefined ? realGit : o.git, session: o.session ?? (() => r.session) });
}

const agentOn = (start: string) => ({ id: "agt_1", executionKind: "workspace", workspaceId: "ws_r", startCommit: start }) as unknown as Agent;

describe.skipIf(!isLinux)("Dot 读服务器上的文件（ws.read、ws.docDiff）", () => {
  it("按机器分派：读目录树、目录、章节都在服务器上跑，本机的 git 一次都没用", async () => {
    // 开发机和 CI 上都有 git：没有就是环境坏了，别让下面的用例全都悄悄跳过
    expect(realGit).not.toBeNull();
    if (!realGit) return;
    const r = await connect();
    const { root } = await initRepo(r);
    const { store, ws } = storeFor(root);
    const read = workspaceReadFor({ git: localGitTrap, store, remote: () => ioOf(r) });
    const tree = await read(ws, { workspaceId: ws.id, op: "tree" });
    expect(tree).toContain("README.md");
    expect(tree).toContain("docs/");
    const toc = await read(ws, { workspaceId: ws.id, op: "doc_toc", path: "README.md" });
    expect(toc).toContain("第二节");
    const sec = await read(ws, { workspaceId: ws.id, op: "doc_section", path: "README.md", section: "1.1" });
    expect(sec).toContain("内容");
    const log = await read(ws, { workspaceId: ws.id, op: "log" });
    expect(log).toContain("init");
  });

  it("助手这头的检查：源码、.git、符号链接、硬链接、跳出工作区都拒绝", async () => {
    if (!realGit) return;
    const r = await connect();
    const { root } = await initRepo(r);
    const outside = path.join(r.base, "outside.md");
    await writeFile(outside, "# 外面\n");
    await symlink("guide.md", path.join(root, "docs", "alias.md"));
    await symlink(outside, path.join(root, "escape.md"));
    await link(path.join(root, "docs", "guide.md"), path.join(root, "docs", "hard.md"));
    const { store, ws } = storeFor(root);
    const read = workspaceReadFor({ git: localGitTrap, store, remote: () => ioOf(r) });
    const doc = (p: string) => read(ws, { workspaceId: ws.id, op: "doc_toc", path: p });
    await expect(doc("src/main.ts")).rejects.toThrow(/不是文档/);
    await expect(doc(".git/config")).rejects.toThrow(/\.git/);
    await expect(doc("docs/alias.md")).rejects.toThrow(/符号链接/);
    await expect(doc("escape.md")).rejects.toThrow(/跳出/);
    await expect(doc("docs/hard.md")).rejects.toThrow(/硬链接/);
    await expect(doc("../outside.md")).rejects.toThrow(/\.\./);
  });

  it("doc_diff 收偏移、一页一页读，拼起来和本机读的一样（偏移按码点数）", async () => {
    if (!realGit) return;
    const r = await connect();
    const { root, start } = await initRepo(r);
    // 未跟踪的大文档，带多字节字符和表情（码点和 UTF-16 长度不一样）
    const body = Array.from({ length: 3000 }, (_, i) => `第 ${i} 行 😀 ${"字".repeat(10)}`).join("\n");
    await writeFile(path.join(root, "docs", "big.md"), `${body}\n`);
    const { store } = storeFor(root);
    const diff = docDiffFor({ git: localGitTrap, store, remote: () => ioOf(r) });
    const pages: string[] = [];
    let offset = 0;
    for (let i = 0; i < 20; i++) {
      const p = await diff(agentOn(start), "docs/big.md", offset);
      pages.push(p.text);
      if (p.nextOffset === null) break;
      expect(p.nextOffset).toBeGreaterThan(offset);
      offset = p.nextOffset;
    }
    expect(pages.length).toBeGreaterThan(1);
    // 本机直接读同一个仓库，整篇
    const localGit = new Git({ host: createLocalHost({ env: r.env, tmpDir: r.base, worktreesDir: r.base, emptyHooksDir: path.join(r.base, "hooks") }), binary: realGit });
    await mkdir(path.join(r.base, "hooks"), { recursive: true });
    const whole = await docDiff({ git: localGit, workspacePath: root, startCommit: start, path: "docs/big.md", docRules: DOC_RULES, limits: { diffChars: 10_000_000 } });
    expect(whole.kind).toBe("ok");
    expect(pages.join("")).toBe(whole.kind === "ok" ? whole.text : "");
    // 非法偏移在本机就拒绝
    await expect(diff(agentOn(start), "docs/big.md", -1)).rejects.toThrow(/offset/);
    // 源码不给 diff
    await expect(diff(agentOn(start), "src/main.ts", 0)).rejects.toThrow(/不是文档/);
  });

  it("机器连不上：回“机器 gpu1 现在连不上，读不了。”，是 MachineUnavailableError；连接中途断了也一样", async () => {
    if (!realGit) return;
    const r = await connect();
    const { root } = await initRepo(r);
    const { store, ws } = storeFor(root);
    const offline = workspaceReadFor({ git: localGitTrap, store, remote: () => ioOf(r, { session: () => null }) });
    const e = await offline(ws, { workspaceId: ws.id, op: "tree" }).catch((x: unknown) => x);
    expect(isMachineUnavailableError(e)).toBe(true);
    expect((e as Error).message).toBe("机器 gpu1 现在连不上，读不了。");
    await r.drop();
    const dropped = workspaceReadFor({ git: localGitTrap, store, remote: () => ioOf(r) });
    const e2 = await dropped(ws, { workspaceId: ws.id, op: "tree" }).catch((x: unknown) => x);
    expect(isMachineUnavailableError(e2)).toBe(true);
  });

  it("机器记录不在、项目不在：抛错，不回落本机", async () => {
    const { store, ws } = storeFor("/srv/p", { machine: false });
    const read = workspaceReadFor({ git: localGitTrap, store, remote: () => { throw new Error("不该走到这里"); } });
    await expect(read(ws, { workspaceId: ws.id, op: "tree" })).rejects.toThrow(/服务器 mch_d1test 已经不在了/);
    const orphan = { ...ws, projectId: "prj_gone" } as Workspace;
    await expect(read(orphan, { workspaceId: ws.id, op: "tree" })).rejects.toThrow(/项目 prj_gone 不在了/);
    // 连接管理没接上时也不回落
    const { store: s2, ws: w2 } = storeFor("/srv/p");
    await expect(workspaceReadFor({ git: localGitTrap, store: s2 })(w2, { workspaceId: w2.id, op: "tree" })).rejects.toThrow(/连接管理没接上/);
  });

  it("只认探测到的 git：给别的路径，助手拒绝", async () => {
    if (!realGit) return;
    const r = await connect();
    const { root } = await initRepo(r);
    const { store, ws } = storeFor(root);
    const read = workspaceReadFor({ git: localGitTrap, store, remote: () => ioOf(r, { git: "/usr/bin/env" }) });
    await expect(read(ws, { workspaceId: ws.id, op: "tree" })).rejects.toThrow(/bad_binary/);
  });
});

describe.skipIf(!isLinux)("登记项目前探测（ws.probeProject）", () => {
  it("realpath、是不是目录、是不是仓库、当前分支、git 版本", async () => {
    if (!realGit) return;
    const r = await connect();
    const { root } = await initRepo(r);
    await symlink(root, path.join(r.base, "via-link"));
    const plain = path.join(r.base, "plain");
    await mkdir(path.join(plain, "sub"), { recursive: true });
    await writeFile(path.join(r.base, "file.txt"), "x");
    const io = ioOf(r);
    const repo = await io.probeProject(path.join(r.base, "via-link"));
    expect(repo).toMatchObject({ realPath: root, isDir: true, isGitRepo: true, defaultBranch: "main" });
    expect(repo.gitVersion).toMatch(/^git version \d+\.\d+/);
    expect(await io.probeProject(plain)).toMatchObject({ realPath: plain, isDir: true, isGitRepo: false, defaultBranch: null });
    // 仓库里的子目录不算仓库（不往上找）
    await mkdir(path.join(root, "docs", "deep"), { recursive: true });
    expect(await io.probeProject(path.join(root, "docs"))).toMatchObject({ isGitRepo: false });
    expect(await io.probeProject(path.join(r.base, "file.txt"))).toMatchObject({ isDir: false, isGitRepo: false });
    expect(await io.probeProject(path.join(r.base, "nope"))).toMatchObject({ realPath: null, isDir: false });
    // 登记用 realpath 以后的路径
    const probed = await probeRemoteProjectDir(io, { id: "ubuntu", idLike: ["debian"] }, path.join(r.base, "via-link"));
    expect(probed.problem).toBeUndefined();
    expect(probed).toMatchObject({ rootPath: root, isGitRepo: true, defaultBranch: "main" });
  });
});

describe("probeRemoteProjectDir：git 太旧、连不上、目录不对", () => {
  const fake = (res: Awaited<ReturnType<RemoteWorkspaceIo["probeProject"]>> | Error) => ({
    machineName: "gpu1",
    probeProject: async () => {
      if (res instanceof Error) throw res;
      return res;
    },
  });
  const ok = { realPath: "/srv/p", isDir: true, isGitRepo: true, defaultBranch: "main", gitVersion: "git version 2.43.0" };

  it("git 低于 2.38 拒绝登记，给升级说明（第 20 节第 5 题）", async () => {
    const p = await probeRemoteProjectDir(fake({ ...ok, gitVersion: "git version 2.34.1" }), { id: "ubuntu", idLike: ["debian"] }, "/srv/p");
    expect(p.problem).toMatch(/git 是 2\.34\.1，要 2\.38\.0 以上/);
    expect(p.problem).toMatch(/git-core/);
    const unknown = await probeRemoteProjectDir(fake({ ...ok, gitVersion: null }), null, "/srv/p");
    expect(unknown.problem).toMatch(/版本未知/);
    expect((await probeRemoteProjectDir(fake({ ...ok, gitVersion: "git version 2.38.0" }), null, "/srv/p")).problem).toBeUndefined();
    expect((await probeRemoteProjectDir(fake({ ...ok, gitVersion: "git version 3.0.0" }), null, "/srv/p")).problem).toBeUndefined();
  });

  it("连不上、不存在、不是目录、相对路径", async () => {
    const { MachineUnavailableError } = await import("./errors.ts");
    expect((await probeRemoteProjectDir(fake(new MachineUnavailableError(MID)), null, "/srv/p")).problem).toMatch(/现在连不上，连上后才能登记项目/);
    expect((await probeRemoteProjectDir(fake({ ...ok, realPath: null, isDir: false }), null, "/srv/p")).problem).toMatch(/没有 \/srv\/p/);
    expect((await probeRemoteProjectDir(fake({ ...ok, isDir: false }), null, "/srv/p")).problem).toMatch(/不是目录/);
    expect((await probeRemoteProjectDir(fake(ok), null, "srv/p")).problem).toMatch(/绝对路径/);
  });
});

describe("本机复查服务器读回来的结果（7.3）", () => {
  const base = { op: "doc_toc", requestedPath: "README.md", docRules: DOC_RULES, offset: null, machineName: "gpu1" };
  const okRes = (o: Partial<Extract<WsReadResult, { kind: "ok" }>> = {}): WsReadResult => ({ kind: "ok", text: "x", truncated: false, nextOffset: null, docPath: "README.md", ...o });

  it("解析后的路径不是文档、没给路径、带 ..、.git：不给 Dot 看", () => {
    expect(recheckRemoteRead(okRes({ docPath: "src/main.ts" }), base)).toMatchObject({ kind: "error", code: "not_doc" });
    expect(recheckRemoteRead(okRes({ docPath: null }), base)).toMatchObject({ kind: "error" });
    expect(recheckRemoteRead(okRes({ docPath: "../x.md" }), base)).toMatchObject({ kind: "error" });
    expect(recheckRemoteRead(okRes({ docPath: ".git/x.md" }), base)).toMatchObject({ kind: "error" });
    expect(recheckRemoteRead(okRes(), { ...base, requestedPath: "src/a.ts" })).toMatchObject({ kind: "error", code: "not_doc" });
    expect(recheckRemoteRead(okRes(), base)).toMatchObject({ kind: "ok", text: "x" });
  });

  it("编码、大小、偏移不对的拒绝", () => {
    expect(recheckRemoteRead(okRes({ text: "a\ud800b" }), base)).toMatchObject({ kind: "error", message: expect.stringMatching(/编码/) });
    expect(recheckRemoteRead(okRes({ text: "字".repeat(400_000) }), base)).toMatchObject({ kind: "error", message: expect.stringMatching(/1 MiB/) });
    const diff = { ...base, op: "doc_diff", offset: 100 };
    expect(recheckRemoteRead(okRes({ nextOffset: 50 }), diff)).toMatchObject({ kind: "error" });
    expect(recheckRemoteRead(okRes({ nextOffset: 130 }), diff)).toMatchObject({ kind: "ok", nextOffset: 130 });
    expect(recheckRemoteRead(okRes({ text: "a".repeat(30_001) }), diff)).toMatchObject({ kind: "error" });
    expect(recheckRemoteRead(okRes({ nextOffset: 5, docPath: null }), { ...base, op: "tree", requestedPath: undefined })).toMatchObject({ kind: "error" });
    expect(recheckRemoteRead({ kind: "error", code: "not_found", message: "找不到 a.md" }, base)).toEqual({ kind: "error", code: "not_found", message: "找不到 a.md" });
  });
});
