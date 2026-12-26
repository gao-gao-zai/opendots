// SPDX-License-Identifier: GPL-3.0-or-later
// G1（m7-spec 3.3、6.1、6.3）：服务器的 Host 和 RemoteExec 经真的助手（本进程里，内存流接起两头）跑。
// 平台 git 在助手的平台容器（强制进程组方式）里真跑；测试用的仓库、助手的根目录都在临时目录里，不碰真的 home。
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createHelperRuntime,
  type GitRunner,
  LIMITS,
  type LocalHello,
  parseBootId,
  PROTOCOL_VERSION,
} from "@opendots/remote-helper";
import { checkpointCommit } from "../git/checkpoint.ts";
import type { Exec } from "../git/exec.ts";
import { Git, minimalGitEnv } from "../git/git.ts";
import { clearPlatformIndexLock, indexLockPathOf, stampOf } from "../git/locks.ts";
import { addDetachedWorktree, createWorktree, removeWorktree, verifyWorktree } from "../git/worktree.ts";
import { HostUnsupportedError } from "../host/api.ts";
import { nodeHostFs } from "../host/local.ts";
import { resolveCommand } from "../process/resolve.ts";
import { copyIgnoredFiles } from "../workspace/copy.ts";
import { isMachineUnavailableError } from "./errors.ts";
import { createRemoteExec } from "./exec.ts";
import { canonRemotePath, createRemoteHost, remoteInstanceDirs } from "./host.ts";
import { awaitHelperBanner, LocalMuxSession } from "./mux.ts";

vi.setConfig({ testTimeout: 60_000 });
const isLinux = process.platform === "linux";
const NONCE = "0123456789abcdef0123456789abcdef";
const MID = "mch_g1test";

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
  instanceId: string;
  session: LocalMuxSession;
  git: () => GitRunner | null;
  env: Record<string, string>;
  /** 断开（助手读到 EOF，收尾）。 */
  drop: () => Promise<void>;
}

const rigs: Rig[] = [];
afterEach(async () => {
  for (const r of rigs.splice(0)) {
    await r.drop().catch(() => {});
    await rm(r.base, { recursive: true, force: true });
  }
});

async function connect(o: { settingsGit?: string } = {}): Promise<Rig> {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), "odr-g1-")));
  const home = path.join(base, "home");
  await mkdir(home);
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
  });
  const banner = await awaitHelperBanner(fromHelper, NONCE, { timeoutMs: 10_000 });
  if (banner.kind !== "found") throw new Error(`没等到握手行：${banner.kind}`);
  const session = new LocalMuxSession({ input: banner.frames, output: toHelper, heartbeat: null });
  const hello: LocalHello = {
    protocol: PROTOCOL_VERSION,
    instanceId,
    limits: { ...LIMITS },
    settings: { paths: o.settingsGit ? { git: o.settingsGit } : {}, proxy: {}, inheritEnv: [] },
    claudeRunnerHash: null,
    keepTmp: { agents: [], runs: [] },
  };
  await session.handshake(hello, 10_000);
  let dropped = false;
  const rig: Rig = {
    base,
    home,
    instanceId,
    session,
    git: rt.git,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home },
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

function hostOf(r: Rig, o: { exec?: Exec } = {}) {
  return createRemoteHost({ machineId: MID, session: () => r.session, home: r.home, instanceId: r.instanceId, env: r.env, ...o });
}

/** 不加固的普通 git（只给测试搭场景）。 */
async function raw(cwd: string, args: string[], env: Record<string, string>): Promise<string> {
  const { execFileSync } = await import("node:child_process");
  return execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", ...args], {
    cwd,
    env: { PATH: env.PATH!, HOME: env.HOME!, GIT_CONFIG_NOSYSTEM: "1", LANG: "C" },
    encoding: "utf8",
  });
}

async function initRepo(r: Rig, name = "proj"): Promise<string> {
  const root = path.join(r.base, name);
  await mkdir(root);
  await raw(root, ["init", "-q", "-b", "main"], r.env);
  await writeFile(path.join(root, "README.md"), "# hi\n");
  await raw(root, ["add", "-A"], r.env);
  await raw(root, ["commit", "-q", "-m", "init"], r.env);
  return root;
}

/** 一个名叫 git 的假程序（git.run 只认文件名是 git 的）。 */
async function fakeGit(r: Rig, body: string): Promise<string> {
  const dir = path.join(r.base, "fakebin");
  await mkdir(dir, { recursive: true });
  const f = path.join(dir, "git");
  await writeFile(f, `#!/bin/sh\n${body}\n`);
  await chmod(f, 0o755);
  return f;
}

describe("路径和环境按服务器算（不经本机的 path、process.env）", () => {
  it("minimalGitEnv 按传进来的 pathApi、platform 算", () => {
    const posixEnv = minimalGitEnv({ PATH: "/usr/bin", HOME: "/home/u", SYSTEMROOT: "C:\\Windows" }, "/srv/a/proj", path.posix, "linux");
    expect(posixEnv.GIT_CEILING_DIRECTORIES).toBe("/srv/a");
    expect(posixEnv.SYSTEMROOT).toBeUndefined();
    const winEnv = minimalGitEnv({ PATH: "C:\\bin", SYSTEMROOT: "C:\\Windows" }, "C:\\work\\proj", path.win32, "win32");
    expect(winEnv.GIT_CEILING_DIRECTORIES).toBe("C:\\work");
    expect(winEnv.SYSTEMROOT).toBe("C:\\Windows");
  });

  it("服务器的 Git：hooksPath、工作目录、环境都是服务器的（Windows 本机上也一样）", async () => {
    const calls: { file: string; args: readonly string[]; cwd: string; env: Record<string, string>; lockEvidence?: boolean }[] = [];
    const exec: Exec = async (file, args, opts) => {
      calls.push({ file, args, cwd: opts.cwd, env: opts.env, ...(opts.lockEvidence ? { lockEvidence: true } : {}) });
      return { code: 0, stdout: "git version 2.43.0\n", stderr: "" };
    };
    const home = "/home/alice";
    const id = "ab".repeat(16);
    const host = createRemoteHost({ machineId: MID, session: () => null, home, instanceId: id, env: { PATH: "/usr/bin:/bin", HOME: home }, exec });
    expect(host.platform).toBe("linux");
    expect(host.pathApi).toBe(path.posix);
    expect(host.dirs.emptyHooks).toBe(`/home/alice/.opendots-remote/clients/${id}/empty-hooks`);
    expect(host.dirs.worktrees).toBe(`/home/alice/.opendots-remote/clients/${id}/worktrees`);
    const git = new Git({ host, binary: "/usr/bin/git" });
    await git.version();
    expect(calls[0]!.cwd).toBe(home);
    await git.repo("/srv/work/proj").run(["add", "-A"]);
    const add = calls.at(-1)!;
    expect(add.file).toBe("/usr/bin/git");
    expect(add.cwd).toBe("/srv/work/proj");
    expect(add.args).toContain(`core.hooksPath=/home/alice/.opendots-remote/clients/${id}/empty-hooks`);
    expect(add.env.GIT_CEILING_DIRECTORIES).toBe("/srv/work");
    expect(add.env.HOME).toBe(home);
    expect(add.env.PATH).toBe("/usr/bin:/bin");
    // 写索引的命令把证据交给助手（6.3），本机不碰服务器的文件
    expect(add.lockEvidence).toBe(true);
    const status = calls.filter((c) => c.args.includes("status"));
    expect(status.every((c) => c.lockEvidence === undefined)).toBe(true);
    // 本机的 process.env 一个都没进去
    expect(Object.keys(add.env).filter((k) => !k.startsWith("GIT_") && !["PATH", "HOME", "LANG", "LC_ALL", "PAGER"].includes(k))).toEqual([]);
  });

  it("服务器上的路径必须是绝对路径，规范化后才发给助手", () => {
    expect(canonRemotePath("/a/b/")).toBe("/a/b");
    expect(canonRemotePath("/a//b/./c")).toBe("/a/b/c");
    expect(() => canonRemotePath("a/b")).toThrow();
    expect(() => canonRemotePath("C:\\x")).toThrow();
    expect(() => remoteInstanceDirs("relative", "ab".repeat(16))).toThrow();
  });

  it("只在本机做得到的操作在服务器的 Host 上抛 HostUnsupportedError", async () => {
    const host = createRemoteHost({ machineId: MID, session: () => null, home: "/home/u", instanceId: "ab".repeat(16), env: {} });
    await expect(host.fs.copy("/a", "/b")).rejects.toBeInstanceOf(HostUnsupportedError);
    await expect(host.fs.unlink("/a")).rejects.toBeInstanceOf(HostUnsupportedError);
    await expect(host.fs.readSmallFile("/a", 10)).rejects.toBeInstanceOf(HostUnsupportedError);
  });

  it("没连着：文件操作、git 都抛 MachineUnavailableError", async () => {
    const host = createRemoteHost({ machineId: MID, session: () => null, home: "/home/u", instanceId: "ab".repeat(16), env: {} });
    const e1 = await host.fs.statBatch(["/x"]).catch((e: unknown) => e);
    expect(isMachineUnavailableError(e1)).toBe(true);
    const e2 = await host.exec("/usr/bin/git", ["version"], { cwd: "/", env: {} }).catch((e: unknown) => e);
    expect(isMachineUnavailableError(e2)).toBe(true);
    expect((e2 as { machineId: string }).machineId).toBe(MID);
  });
});

describe.runIf(isLinux)("经真的助手", () => {
  it("git 在服务器上跑：head、检查点（大文件按 statBatch 排除）、提交信息经标准输入", async () => {
    if (realGit === null) return;
    const r = await connect();
    const root = await initRepo(r);
    const git = new Git({ host: hostOf(r), binary: realGit });
    expect((await git.version()).major).toBeGreaterThanOrEqual(2);
    const head0 = (await raw(root, ["rev-parse", "HEAD"], r.env)).trim();
    expect(await git.repo(root).head()).toBe(head0);
    await writeFile(path.join(root, "small.txt"), "x\n");
    await writeFile(path.join(root, "big.bin"), Buffer.alloc(2 * 1024 * 1024, 1));
    const res = await checkpointCommit({
      git,
      path: root,
      agentId: "ag_1",
      turnId: "agt_1",
      turnOrdinal: 1,
      marker: "turn",
      artifacts: [],
      maxNewFileMB: 1,
      isPlatformWorktree: true,
    });
    expect(res.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(res.excludedLarge).toEqual(["big.bin"]);
    const files = (await raw(root, ["show", "--name-only", "--format=", "HEAD"], r.env)).trim().split("\n");
    expect(files).toEqual(["small.txt"]);
    expect(await raw(root, ["log", "-1", "--format=%B"], r.env)).toContain("OpenDots-Turn: agt_1");
    // 服务器上本机不判锁：clearPlatformIndexLock 什么都不做
    expect(await clearPlatformIndexLock(git.repo(root))).toEqual({ found: [], removed: [] });
  });

  it("大输出（超过一个通道的初始额度）完整收回来", async () => {
    if (realGit === null) return;
    const r = await connect();
    const root = await initRepo(r);
    const blob = randomBytes(600 * 1024).toString("hex"); // 1.2 MB 文本
    await writeFile(path.join(root, "blob.txt"), blob);
    const git = new Git({ host: hostOf(r), binary: realGit });
    const id = (await git.repo(root).out(["hash-object", "-w", "blob.txt"])).trim();
    expect(await git.repo(root).out(["cat-file", "-p", id])).toBe(blob);
  });

  it("超时：助手到点杀掉，结果是 timedOut；取消：AbortError；进程都没留下", async () => {
    const r = await connect();
    const pidFile = path.join(r.base, "pid");
    const bin = await fakeGit(r, `echo $$ > '${pidFile}'\nexec sleep 30`);
    const exec = createRemoteExec({ machineId: MID, session: () => r.session });
    const t0 = Date.now();
    const res = await exec(bin, ["status"], { cwd: r.base, env: r.env, timeoutMs: 300 });
    expect(res.timedOut).toBe(true);
    expect(res.code).toBeNull();
    expect(Date.now() - t0).toBeLessThan(15_000);
    const pid = Number(await readFile(pidFile, "utf8"));
    expect(existsSync(`/proc/${pid}`) && !readFileSync(`/proc/${pid}/stat`, "utf8").includes(") Z")).toBe(false);

    const ac = new AbortController();
    const p = exec(bin, ["status"], { cwd: r.base, env: r.env, timeoutMs: 60_000, signal: ac.signal });
    setTimeout(() => ac.abort(), 200);
    await expect(p).rejects.toMatchObject({ name: "AbortError" });
  });

  it("只跑探测到的 git：别的程序、机器设置里填了别的 git，都拒绝", async () => {
    const r = await connect();
    const exec = createRemoteExec({ machineId: MID, session: () => r.session });
    await expect(exec("/bin/sh", ["-c", "echo pwned"], { cwd: r.base, env: r.env })).rejects.toThrow(/bad_binary/);
    const link = path.join(r.base, "lnk");
    await mkdir(link);
    const bin = await fakeGit(r, "echo ok");
    await symlink(bin, path.join(link, "git"));
    await expect(exec(path.join(link, "git"), [], { cwd: r.base, env: r.env })).rejects.toThrow(/bad_binary/);
    // 连接还好好的
    expect((await exec(bin, [], { cwd: r.base, env: r.env })).stdout).toBe("ok\n");

    const other = await connect({ settingsGit: "/usr/bin/git-not-this" });
    const exec2 = createRemoteExec({ machineId: MID, session: () => other.session });
    const bin2 = await fakeGit(other, "echo ok");
    await expect(exec2(bin2, [], { cwd: other.base, env: other.env })).rejects.toThrow(/bad_binary/);
  });

  it("stdout 超过上限：杀掉、报 output_too_large，连接不断", async () => {
    const r = await connect();
    const bin = await fakeGit(r, "head -c 3000000 /dev/zero");
    const s = r.session;
    const out = s.mux.openChannel();
    const err = s.mux.openChannel();
    out.end();
    err.end();
    out.resume();
    err.resume();
    const req = s.request("git.run", {
      binary: bin,
      args: [],
      cwd: r.base,
      env: r.env,
      input: null,
      timeoutMs: 30_000,
      maxStdout: 1024 * 1024,
      lockEvidence: false,
      stdio: { stdout: out.id, stderr: err.id },
    });
    await expect(req).rejects.toMatchObject({ code: "output_too_large" });
    out.establish();
    err.establish();
    expect(s.isClosed).toBe(false);
  });

  it("写索引的 git 被杀：助手记下它留下的锁（6.3）；不写索引的不记", async () => {
    const r = await connect();
    const root = await initRepo(r);
    const lock = path.join(root, ".git", "index.lock");
    const bin = await fakeGit(r, `: > '${lock}'\nexec sleep 30`);
    const exec = createRemoteExec({ machineId: MID, session: () => r.session });
    const res = await exec(bin, ["add", "-A"], { cwd: root, env: r.env, timeoutMs: 300, lockEvidence: true });
    expect(res.timedOut).toBe(true);
    const tracker = r.git()!.locks;
    expect(tracker.interrupted(root)).toBe(true);
    expect(tracker.owns(root, lock, await stampOf(nodeHostFs, lock))).toBe(true);
    expect(tracker.busy(root)).toBe(false);

    // 事先就有的锁不算它的
    const root2 = await initRepo(r, "proj2");
    const lock2 = (await indexLockPathOf({ fs: nodeHostFs, pathApi: path.posix }, root2))!;
    await writeFile(lock2, "");
    const bin2 = await fakeGit(r, "exec sleep 30");
    await exec(bin2, ["add", "-A"], { cwd: root2, env: r.env, timeoutMs: 300, lockEvidence: true });
    expect(tracker.owns(root2, lock2, await stampOf(nodeHostFs, lock2))).toBe(false);
  });

  it("连接中途断了：抛 MachineUnavailableError", async () => {
    const r = await connect();
    const bin = await fakeGit(r, "exec sleep 30");
    const exec = createRemoteExec({ machineId: MID, session: () => r.session });
    const p = exec(bin, [], { cwd: r.base, env: r.env, timeoutMs: 60_000 }).catch((e: unknown) => e);
    setTimeout(() => void r.drop(), 200);
    const e = await p;
    expect(isMachineUnavailableError(e)).toBe(true);
  });

  it("文件操作：只读的不限位置；写的只许在实例目录下面、不碰助手自己的、路径上不许有符号链接", async () => {
    const r = await connect();
    const host = hostOf(r);
    const dirs = remoteInstanceDirs(r.home, r.instanceId);
    // 助手建好了 empty-hooks 和 worktrees
    expect((await stat(dirs.emptyHooks)).isDirectory()).toBe(true);
    expect((await stat(dirs.worktrees)).isDirectory()).toBe(true);

    await writeFile(path.join(r.base, "f.txt"), "hello");
    await symlink(path.join(r.base, "f.txt"), path.join(r.base, "l"));
    const [f, l, lf, none] = [
      ...(await host.fs.statBatch([path.join(r.base, "f.txt"), path.join(r.base, "l")])),
      ...(await host.fs.statBatch([path.join(r.base, "l"), path.join(r.base, "nope")], { follow: true })),
    ];
    expect(f).toMatchObject({ type: "file", size: 5, nlink: 1 });
    expect(l?.type).toBe("symlink");
    expect(lf?.type).toBe("file");
    expect(none).toBeNull();
    expect(await host.fs.realpath(path.join(r.base, "l"))).toBe(path.join(r.base, "f.txt"));
    await expect(host.fs.realpath(path.join(r.base, "nope"))).rejects.toMatchObject({ code: "ENOENT" });
    // 拒绝读取清单用的 realpathBatch（m7-spec 8.4）：一批一次往返，不存在、悬空的为 null
    await symlink(path.join(r.base, "gone"), path.join(r.base, "dangling"));
    expect(await host.fs.realpathBatch!([path.join(r.base, "l"), path.join(r.base, "nope"), path.join(r.base, "dangling"), path.join(r.base, "f.txt")])).toEqual([
      path.join(r.base, "f.txt"),
      null,
      null,
      path.join(r.base, "f.txt"),
    ]);
    expect((await host.fs.list(r.base)).map((e) => `${e.name}:${e.type}`)).toEqual(expect.arrayContaining(["f.txt:file", "l:symlink", "home:dir"]));
    expect(await host.fs.list(path.join(r.base, "nope"))).toEqual([]);
    // 拒绝读取清单用的 listChecked：不在为 null，带 truncated
    expect(await host.fs.listChecked!(path.join(r.base, "nope"))).toBeNull();
    expect(await host.fs.listChecked!(path.join(r.base, "f.txt"))).toBeNull();
    const checked = await host.fs.listChecked!(r.base);
    expect(checked?.truncated).toBe(false);
    expect(checked?.entries.map((e) => `${e.name}:${e.type}`)).toEqual(expect.arrayContaining(["f.txt:file", "l:symlink", "home:dir"]));
    // prefix 经助手在服务器上筛（m7-spec 8.4：/tmp 里找 ssh-*）
    expect((await host.fs.listChecked!(r.base, { prefix: "f." }))?.entries.map((e) => e.name)).toEqual(["f.txt"]);

    const d = path.posix.join(dirs.tmp, "runs", "job1", "a", "b");
    await host.fs.mkdirp(d);
    expect((await stat(d)).mode & 0o777).toBe(0o700);
    const file = path.posix.join(d, "x.json");
    await host.fs.writeManaged(file, '{"a":1}');
    expect(await readFile(file, "utf8")).toBe('{"a":1}');
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    await host.fs.removeManaged(path.posix.join(dirs.tmp, "runs", "job1"));
    expect(existsSync(path.posix.join(dirs.tmp, "runs", "job1"))).toBe(false);

    await expect(host.fs.mkdirp(path.join(r.base, "outside"))).rejects.toMatchObject({ code: "outside_instance" });
    await expect(host.fs.writeManaged(path.join(r.base, "f.txt"), "x")).rejects.toMatchObject({ code: "outside_instance" });
    await expect(host.fs.removeManaged(dirs.instanceDir)).rejects.toMatchObject({ code: "outside_instance" });
    await expect(host.fs.removeManaged(path.posix.join(dirs.instanceDir, "runs"))).rejects.toMatchObject({ code: "reserved_path" });
    await expect(host.fs.writeManaged(path.posix.join(dirs.instanceDir, "instance.json"), "{}")).rejects.toMatchObject({ code: "reserved_path" });
    // 实例目录里放一个指到外面的符号链接：经它建、写、删都拒绝
    await symlink(r.base, path.posix.join(dirs.tmp, "escape"));
    await expect(host.fs.mkdirp(path.posix.join(dirs.tmp, "escape", "x"))).rejects.toMatchObject({ code: "ENOTDIR" });
    await expect(host.fs.writeManaged(path.posix.join(dirs.tmp, "escape", "f.txt"), "pwn")).rejects.toMatchObject({ code: "ENOTDIR" });
    await expect(host.fs.removeManaged(path.posix.join(dirs.tmp, "escape", "f.txt"))).rejects.toMatchObject({ code: "ENOTDIR" });
    expect(await readFile(path.join(r.base, "f.txt"), "utf8")).toBe("hello");
  });

  it("复制被忽略的文件：服务器的 Host 整个交给助手的 ws.copyIgnored，在服务器上复制（G2）", async () => {
    if (realGit === null) return;
    const r = await connect();
    const root = await initRepo(r);
    await writeFile(path.join(root, ".env"), "SECRET=1\n");
    // worktree 放在服务器上该放的地方（6.2）；复制在服务器上做，本机的 host.fs.copy 不用
    const wt = path.posix.join(remoteInstanceDirs(r.home, r.instanceId).worktrees, "prj_1", "ws_1");
    await raw(root, ["worktree", "add", "-q", "--detach", wt, "HEAD"], r.env);
    const git = new Git({ host: hostOf(r), binary: realGit });
    expect(await copyIgnoredFiles(git, root, wt, [".env", "missing.txt"])).toEqual({ copied: [".env"], missing: ["missing.txt"], skipped: [] });
    expect(readFileSync(path.join(wt, ".env"), "utf8")).toBe("SECRET=1\n");
  });
});

describe("worktree 在服务器上建、核对、删（G2，6.2–6.4）", () => {
  it("建在 clients/<实例编号>/worktrees 下面，完整时重放不变，未登记目录不能冒充 worktree", async () => {
    if (realGit === null) return;
    const r = await connect();
    const root = await initRepo(r);
    const host = hostOf(r);
    const git = new Git({ host, binary: realGit });
    const input = { git, projectRoot: root, worktreesDir: host.dirs.worktrees, projectId: "prj_1", workspaceId: "ws_1", workOrderId: null, shortName: "fix", baseRef: null, defaultBranch: "main" };
    const made = await createWorktree(input);
    expect(made.path).toBe(path.posix.join(host.dirs.worktrees, "prj_1", "ws_1"));
    expect(made.branch).toBeTruthy();
    expect(await verifyWorktree(git, root, made.path)).toMatchObject({ complete: true, branch: `refs/heads/${made.branch}` });
    // 再建一次：已经完整，原样返回
    expect(await createWorktree(input)).toEqual(made);
    // 没登记的目录
    const stray = path.posix.join(host.dirs.worktrees, "prj_1", "ws_stray");
    await mkdir(stray, { recursive: true });
    expect(await verifyWorktree(git, root, stray)).toMatchObject({ complete: false, reason: "没有登记为这个项目的 worktree" });
  });

  it("恢复中途留下的 locked，沿用登记分支，删除后只保留分支", async () => {
    if (realGit === null) return;
    const r = await connect();
    const root = await initRepo(r);
    const host = hostOf(r);
    const git = new Git({ host, binary: realGit });
    const input = { git, projectRoot: root, worktreesDir: host.dirs.worktrees, projectId: "prj_1", workspaceId: "ws_1", workOrderId: null, shortName: "fix", baseRef: null, defaultBranch: "main" };
    const wt = path.posix.join(host.dirs.worktrees, input.projectId, input.workspaceId);
    // 独立构造有锁的登记，不依赖首次创建流程。特意用不同于新建默认值的分支。
    const branch = "opendots/recover-original";
    await raw(root, ["worktree", "add", "-q", "-b", branch, wt, "HEAD"], r.env);
    await raw(root, ["worktree", "lock", wt], r.env);
    expect(await verifyWorktree(git, root, wt)).toMatchObject({ complete: false, reason: "有锁文件 locked" });
    expect(await createWorktree(input)).toMatchObject({ path: wt, branch });
    expect(await verifyWorktree(git, root, wt)).toMatchObject({ complete: true, branch: "refs/heads/" + branch });
    await removeWorktree(git, root, wt);
    expect(existsSync(wt)).toBe(false);
    expect(await raw(root, ["worktree", "list", "--porcelain"], r.env)).not.toContain(wt);
    expect(await raw(root, ["branch", "--list", branch], r.env)).toContain(branch);
  });

  it("目录坏了（.git 文件没了）：删目录交给助手，登记由 prune 清掉", async () => {
    if (realGit === null) return;
    const r = await connect();
    const root = await initRepo(r);
    const host = hostOf(r);
    const git = new Git({ host, binary: realGit });
    const head = (await raw(root, ["rev-parse", "HEAD"], r.env)).trim();
    const wt = await addDetachedWorktree(git, root, path.posix.join(host.dirs.worktrees, "prj_1", "mrg_1"), head);
    expect(await verifyWorktree(git, root, wt)).toMatchObject({ complete: true, head });
    await writeFile(path.join(wt, "junk.txt"), "x");
    await rm(path.join(wt, ".git"));
    expect(await verifyWorktree(git, root, wt)).toMatchObject({ complete: false, reason: ".git 文件缺失或无效" });
    await removeWorktree(git, root, wt);
    expect(existsSync(wt)).toBe(false);
    expect(await raw(root, ["worktree", "list", "--porcelain"], r.env)).not.toContain(wt);
  });

  it("ws.removeWorktreeDir：worktrees 外面的、不是这个项目的，都拒绝，文件还在", async () => {
    if (realGit === null) return;
    const r = await connect();
    const root = await initRepo(r);
    const other = await initRepo(r, "other");
    const host = hostOf(r);
    const ops = host.worktree!;
    await expect(ops.removeWorktreeDir({ binary: realGit, projectRoot: root, path: root })).rejects.toMatchObject({ code: "outside_worktrees" });
    // 另一个项目的 worktree 放在 worktrees 下面：拿这个项目的名义删，拒绝
    const theirs = path.posix.join(host.dirs.worktrees, "prj_2", "ws_1");
    await raw(other, ["worktree", "add", "-q", "--detach", theirs, "HEAD"], r.env);
    await expect(ops.removeWorktreeDir({ binary: realGit, projectRoot: root, path: theirs })).rejects.toMatchObject({ code: "not_project_worktree" });
    expect(existsSync(path.join(theirs, "README.md"))).toBe(true);
    // 用它自己的项目删：可以
    expect(await ops.removeWorktreeDir({ binary: realGit, projectRoot: other, path: theirs })).toBe(true);
    expect(existsSync(theirs)).toBe(false);
  });

  it("ws.copyIgnored：worktree 里的符号链接不能把写引到外面；worktree 不在 worktrees 下面的拒绝", async () => {
    if (realGit === null) return;
    const r = await connect();
    const root = await initRepo(r);
    await mkdir(path.join(root, "conf"));
    await writeFile(path.join(root, "conf", "secret.env"), "S=1\n");
    const host = hostOf(r);
    const git = new Git({ host, binary: realGit });
    const wt = path.posix.join(host.dirs.worktrees, "prj_1", "ws_1");
    await raw(root, ["worktree", "add", "-q", "--detach", wt, "HEAD"], r.env);
    const outside = path.join(r.base, "outside");
    await mkdir(outside);
    await symlink(outside, path.join(wt, "conf"));
    await expect(copyIgnoredFiles(git, root, wt, ["conf/secret.env"])).rejects.toMatchObject({ code: "escapes_worktree" });
    expect(existsSync(path.join(outside, "secret.env"))).toBe(false);
    await expect(copyIgnoredFiles(git, root, root, [".env"])).rejects.toMatchObject({ code: "outside_worktrees" });
  });

  it("ws.unlockIndex：stale 在进程组方式下确认不了上一个助手的平台 git 结束，锁不删；owned 没有证据也不删", async () => {
    if (realGit === null) return;
    const r = await connect();
    const root = await initRepo(r);
    const host = hostOf(r);
    const wt = path.posix.join(host.dirs.worktrees, "prj_1", "ws_1");
    await raw(root, ["worktree", "add", "-q", "--detach", wt, "HEAD"], r.env);
    const lock = path.posix.join(root, ".git", "worktrees", "ws_1", "index.lock");
    await writeFile(lock, "");
    expect(await host.worktree!.unlockIndex({ path: wt, mode: "stale" })).toMatchObject({ found: [lock], removed: [], kept: "没能确认上一次连接时平台的 git 都已结束" });
    expect(await host.worktree!.unlockIndex({ path: wt, mode: "owned" })).toMatchObject({ found: [lock], removed: [] });
    // 项目目录不归 stale 管
    await expect(host.worktree!.unlockIndex({ path: root, mode: "stale" })).rejects.toMatchObject({ code: "outside_worktrees" });
    expect(existsSync(lock)).toBe(true);
  });
});
