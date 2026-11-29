// SPDX-License-Identifier: GPL-3.0-or-later
// 在服务器上 clone（m7-spec 第 10 节，L1）：助手这一头的 project.clone。
// 在本进程里接起本机和助手两头（内存里的流），git 换成一个假 git 脚本（按地址里的词决定成功、失败、卡住），起真进程。只在 Linux 上跑。
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cloneArgs, cloneEnv, parseProgressLine } from "../src/clone.ts";
import { instanceLayout } from "../src/proc/layout.ts";
import { createProcFs, type ProcFs } from "../src/proc/procfs.ts";
import { runRecordSchema } from "../src/proc/records.ts";
import { helperHelloSchema, type LocalHello, projectCloneResultSchema, RpcClient } from "../src/protocol/index.ts";
import { createHelperRuntime } from "../src/runtime.ts";
import { localHello, NONCE } from "./fixtures.ts";
import { connectLocal } from "./local-end.ts";
import { alive, collectEvents, isLinux, PATH_ENV, randHex, Reaper, testFacts, waitFor } from "./proc-fixtures.ts";

vi.setConfig({ testTimeout: 90_000 });
const reaper = new Reaper();
const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const s of stops.splice(0)) await s().catch(() => {});
  reaper.cleanup();
});

/** 假 git：把参数记进旁边的 args.log；地址里带 fail 的失败，带 hang 的卡住，带 hostkey 的报指纹没确认，别的成功。 */
const FAKE_GIT = `#!/bin/sh
here=$(dirname "$0")
: > "$here/args.log"
for a; do printf '%s\\n' "$a" >> "$here/args.log"; done
printf 'GIT_TERMINAL_PROMPT=%s HTTPS_PROXY=%s NO_PROXY=%s SECRET=%s\\n' "$GIT_TERMINAL_PROMPT" "$HTTPS_PROXY" "$NO_PROXY" "$SECRET" > "$here/env.log"
for a; do prev2=$prev; prev=$a; done
url=$prev2; dir=$prev
printf "Cloning into '%s'...\\n" "$dir" >&2
case "$url" in
  *fail*) echo partial > "$dir/half"; printf 'fatal: could not read from %s\\n' "$url" >&2; exit 128 ;;
  *hostkey*) printf 'Host key verification failed.\\nfatal: Could not read from remote repository.\\n' >&2; exit 128 ;;
  *hang*) echo partial > "$dir/half"; echo $$ > "$here/pid"; printf 'Receiving objects:  10%% (1/10)\\r' >&2; exec sleep 300 ;;
esac
printf 'Receiving objects:  10%% (1/10)\\rReceiving objects: 100%% (10/10), done.\\nResolving deltas: 100%% (3/3), done.\\n' >&2
mkdir -p "$dir/.git"
printf 'ref: refs/heads/trunk\\n' > "$dir/.git/HEAD"
echo hi > "$dir/README"
exit 0
`;

interface StartOpts {
  settings?: Partial<LocalHello["settings"]>;
  serverEnv?: NodeJS.ProcessEnv;
  procfs?: ProcFs;
}

async function start(o: StartOpts = {}) {
  const root = join(reaper.tmp("odr-clone-root-"), ".opendots-remote");
  mkdirSync(root);
  const work = realpathSync(reaper.tmp("odr-clone-work-"));
  const binDir = realpathSync(reaper.tmp("odr-clone-bin-"));
  const git = join(binDir, "git");
  writeFileSync(git, FAKE_GIT);
  chmodSync(git, 0o755);
  const instanceId = randHex();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const logs: string[] = [];
  const { helper } = createHelperRuntime({
    root,
    instanceId,
    nonce: NONCE,
    input: stdin,
    output: stdout,
    log: (l) => logs.push(l),
    facts: async () => testFacts(),
    heartbeat: null,
    process: { force: "pgroup", killWaitMs: 8000, descendantIntervalMs: 50, lockTermWaitMs: 500, ...(o.procfs ? { procfs: o.procfs } : {}) },
    clone: { serverEnv: o.serverEnv ?? { PATH: PATH_ENV, HOME: work, SECRET: "s3cret" }, progressIntervalMs: 0 },
  });
  const local = connectLocal(stdout, stdin);
  const ev = collectEvents(local.mux);
  const got = once(local.mux, "hello");
  local.mux.sendHello(localHello({ instanceId, settings: { paths: { git }, proxy: {}, inheritEnv: [], ...o.settings } }));
  helperHelloSchema.parse((await got)[0]);
  const rpc = new RpcClient(local.mux);
  const stop = async (): Promise<void> => {
    stdin.end();
    await helper.done;
  };
  stops.push(stop);
  const layout = instanceLayout(root, instanceId);
  const leftovers = (): string[] => readdirSync(work).filter((n) => n.includes(".opendots-clone-"));
  const records = (): string[] => readdirSync(layout.runsDir).filter((n) => n.endsWith(".json"));
  return { root, work, binDir, git, rpc, local, ev, logs, stop, layout, leftovers, records, helper };
}

const cloneId = (): string => `clone_${randHex(8)}`;

describe("project.clone 的小工具（10.2、9.1）", () => {
  it("git 的参数：-c 在 clone 前面，只许 https、ssh；地址前有 --；不加 --recurse-submodules", () => {
    expect(cloneArgs("https://h/r.git", "/w/r.opendots-clone-x", "dev")).toEqual([
      "-c",
      "protocol.allow=never",
      "-c",
      "protocol.https.allow=always",
      "-c",
      "protocol.ssh.allow=always",
      "clone",
      "--progress",
      "--branch",
      "dev",
      "--",
      "https://h/r.git",
      "/w/r.opendots-clone-x",
    ]);
    expect(cloneArgs("git@h:r", "/w/x", null)).not.toContain("--branch");
    expect(cloneArgs("git@h:r", "/w/x", null).join(" ")).not.toContain("recurse");
  });

  it.runIf(isLinux && spawnSync("git", ["--version"]).status === 0)("真 git 认这套参数：file:// 和 ext:: 被 protocol.allow=never 挡住", () => {
    const home = reaper.tmp("odr-clone-home-");
    const env = { PATH: PATH_ENV, HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };
    for (const url of [`file://${home}/nope.git`, "ext::sh -c true"]) {
      const r = spawnSync("git", cloneArgs(url, join(home, "out"), null), { env, encoding: "utf8", timeout: 20_000 });
      expect(r.status, url).not.toBe(0);
      expect(r.stderr, url).toMatch(/transport '(file|ext)' not allowed/);
    }
    expect(existsSync(join(home, "out", ".git"))).toBe(false);
  });

  it("环境：只带白名单和要继承的；GIT_TERMINAL_PROMPT=0；代理填了用设置的、没填用服务器的；NO_PROXY 都并上回环地址", () => {
    const server = { PATH: "/usr/bin", HOME: "/home/u", SECRET: "x", GIT_SSH_COMMAND: "ssh -i k", HTTPS_PROXY: "http://srv:1", no_proxy: "corp" };
    const a = cloneEnv(server, { paths: {}, proxy: {}, inheritEnv: [] });
    expect(a).toMatchObject({ PATH: "/usr/bin", HOME: "/home/u", GIT_TERMINAL_PROMPT: "0", HTTPS_PROXY: "http://srv:1", NO_PROXY: "corp,127.0.0.1,localhost,::1" });
    expect(a.SECRET).toBeUndefined();
    expect(a.GIT_SSH_COMMAND).toBeUndefined();
    const b = cloneEnv(server, { paths: {}, proxy: { https: "http://mine:3128" }, inheritEnv: ["SECRET"] });
    expect(b).toMatchObject({ HTTPS_PROXY: "http://mine:3128", https_proxy: "http://mine:3128", NO_PROXY: "127.0.0.1,localhost,::1", SECRET: "x" });
    expect(b.no_proxy).toBe("127.0.0.1,localhost,::1");
  });

  it("进度行：阶段和百分比", () => {
    expect(parseProgressLine("Receiving objects:  45% (450/1000), 1.2 MiB | 1 MiB/s")).toEqual({ phase: "Receiving objects", percent: 45 });
    expect(parseProgressLine("remote: Counting objects: 100% (5/5), done.")).toEqual({ phase: "Counting objects", percent: 100 });
    expect(parseProgressLine("fatal: nope")).toBeNull();
  });
});

describe.runIf(isLinux)("project.clone（助手，10.3）", () => {
  it("成功：clone 到同级临时目录再改名成目标，回 realpath 和 HEAD 的分支；发进度事件；运行记录、临时目录都不留", async () => {
    const t = await start();
    const id = cloneId();
    const target = join(t.work, "repo");
    const r = projectCloneResultSchema.parse(await t.rpc.request("project.clone", { cloneId: id, url: "https://h.example/acme/repo.git", targetPath: target, branch: "trunk" }));
    expect(r).toEqual({ rootPath: target, defaultBranch: "trunk" });
    expect(readFileSync(join(target, "README"), "utf8")).toBe("hi\n");
    const args = readFileSync(join(t.binDir, "args.log"), "utf8").trimEnd().split("\n");
    expect(args.slice(0, 10)).toEqual(["-c", "protocol.allow=never", "-c", "protocol.https.allow=always", "-c", "protocol.ssh.allow=always", "clone", "--progress", "--branch", "trunk"]);
    expect(args.at(-3)).toBe("--");
    expect(args.at(-2)).toBe("https://h.example/acme/repo.git");
    expect(args.at(-1)).toMatch(new RegExp(`^${t.work}/repo\\.opendots-clone-[0-9a-f]{16}$`));
    expect(readFileSync(join(t.binDir, "env.log"), "utf8")).toBe("GIT_TERMINAL_PROMPT=0 HTTPS_PROXY= NO_PROXY=127.0.0.1,localhost,::1 SECRET=\n");
    const progress = t.ev.events.filter((e) => e.event === "clone.progress");
    expect(progress).toContainEqual({ event: "clone.progress", cloneId: id, phase: "Receiving objects", percent: 100 });
    expect(t.leftovers()).toEqual([]);
    expect(t.records()).toEqual([]);
  });

  it("目标是空目录也行；经过符号链接的父目录按 realpath 放", async () => {
    const t = await start();
    mkdirSync(join(t.work, "empty"));
    const r1 = projectCloneResultSchema.parse(await t.rpc.request("project.clone", { cloneId: cloneId(), url: "git@h.example:a/b.git", targetPath: join(t.work, "empty"), branch: null }));
    expect(r1.rootPath).toBe(join(t.work, "empty"));
    const linkDir = join(reaper.tmp("odr-clone-link-"), "via");
    symlinkSync(t.work, linkDir);
    const r2 = projectCloneResultSchema.parse(await t.rpc.request("project.clone", { cloneId: cloneId(), url: "ssh://git@h.example/a/b.git", targetPath: join(linkDir, "r2"), branch: null }));
    expect(r2.rootPath).toBe(join(t.work, "r2"));
  });

  it("失败：只删自己建的临时目录，目标路径不动；错误带 stderr 末尾，地址里的用户信息打码", async () => {
    const t = await start();
    mkdirSync(join(t.work, "keep"));
    writeFileSync(join(t.work, "other.txt"), "x");
    const p = t.rpc.request("project.clone", { cloneId: cloneId(), url: "ssh://bot@h.example/fail.git", targetPath: join(t.work, "keep"), branch: null });
    const err = await p.then(
      () => null,
      (e: unknown) => e as { code: string; message: string },
    );
    expect(err?.code).toBe("clone_failed");
    expect(err?.message).toContain("退出码 128");
    expect(err?.message).toContain("fatal: could not read from ssh://***@h.example/fail.git");
    expect(err?.message).not.toContain("bot@");
    expect(readdirSync(t.work).sort()).toEqual(["keep", "other.txt"]);
    expect(readdirSync(join(t.work, "keep"))).toEqual([]);
    expect(t.records()).toEqual([]);
  });

  it("ssh 没确认过 git 主机的指纹：提示先在服务器上手动连一次", async () => {
    const t = await start();
    await expect(t.rpc.request("project.clone", { cloneId: cloneId(), url: "git@hostkey.example:a/b", targetPath: join(t.work, "r"), branch: null })).rejects.toMatchObject({
      code: "clone_failed",
      message: expect.stringContaining("先在服务器上手动连一次"),
    });
    expect(t.leftovers()).toEqual([]);
  });

  it("目标不是空目录、父目录不在、在助手自己的目录里、地址不合格：不起 git，什么都不建", async () => {
    const t = await start();
    mkdirSync(join(t.work, "full"));
    writeFileSync(join(t.work, "full", "a"), "x");
    writeFileSync(join(t.work, "file"), "x");
    symlinkSync(join(t.work, "full"), join(t.work, "link"));
    const req = (targetPath: string, url = "https://h.example/a.git") => t.rpc.request("project.clone", { cloneId: cloneId(), url, targetPath, branch: null });
    await expect(req(join(t.work, "full"))).rejects.toMatchObject({ code: "target_exists" });
    await expect(req(join(t.work, "file"))).rejects.toMatchObject({ code: "target_exists" });
    await expect(req(join(t.work, "link"))).rejects.toMatchObject({ code: "target_exists" });
    await expect(req(join(t.work, "nope", "r"))).rejects.toMatchObject({ code: "parent_missing" });
    await expect(req(join(t.root, "clients", "x"))).rejects.toMatchObject({ code: "bad_target" });
    for (const url of ["file:///etc", "ext::sh", "-u", "http://h/a", "https://u:p@h/a"]) await expect(req(join(t.work, "r"), url), url).rejects.toMatchObject({ code: "bad_params" });
    await expect(t.rpc.request("project.clone", { cloneId: cloneId(), url: "https://h/a", targetPath: join(t.work, "r"), branch: "-x" })).rejects.toMatchObject({ code: "bad_params" });
    expect(existsSync(join(t.binDir, "args.log"))).toBe(false);
    expect(t.leftovers()).toEqual([]);
    expect(existsSync(join(t.work, "r"))).toBe(false);
  });

  it("本机取消：杀掉 git，删临时目录，目标不动", async () => {
    const t = await start();
    const ac = new AbortController();
    const p = t.rpc.request("project.clone", { cloneId: cloneId(), url: "https://h.example/hang.git", targetPath: join(t.work, "r"), branch: null }, { signal: ac.signal });
    p.catch(() => {});
    // 等到换行：读到空文件会得到 pid 0，reaper 收尾时 kill(0) 会杀掉整个测试进程组
    await waitFor(() => existsSync(join(t.binDir, "pid")) && readFileSync(join(t.binDir, "pid"), "utf8").endsWith("\n"));
    const pid = Number(readFileSync(join(t.binDir, "pid"), "utf8"));
    reaper.add(pid);
    expect(t.leftovers()).toHaveLength(1);
    ac.abort();
    await expect(p).rejects.toBeDefined();
    await waitFor(() => !alive(pid) && t.leftovers().length === 0 && t.records().length === 0);
    expect(existsSync(join(t.work, "r"))).toBe(false);
  });

  it("断线：收尾杀掉 git、删临时目录和运行记录，目标不动", async () => {
    const t = await start();
    const id = cloneId();
    const p = t.rpc.request("project.clone", { cloneId: id, url: "https://h.example/hang.git", targetPath: join(t.work, "r"), branch: null });
    p.catch(() => {});
    // 等到换行：读到空文件会得到 pid 0，reaper 收尾时 kill(0) 会杀掉整个测试进程组
    await waitFor(() => existsSync(join(t.binDir, "pid")) && readFileSync(join(t.binDir, "pid"), "utf8").endsWith("\n"));
    const pid = Number(readFileSync(join(t.binDir, "pid"), "utf8"));
    reaper.add(pid);
    const rec = runRecordSchema.parse(JSON.parse(readFileSync(join(t.layout.runsDir, `${id}.json`), "utf8")));
    expect(rec).toMatchObject({ kind: "clone", owner: "helper", scratch: expect.stringMatching(/\/r\.opendots-clone-[0-9a-f]{16}$/) });
    // 本机的 proc.* 碰不到它，proc.list 也不列
    await expect(t.rpc.request("proc.list", {})).resolves.toEqual({ processes: [] });
    await expect(t.rpc.request("proc.terminate", { processId: id })).rejects.toMatchObject({ code: "unknown_process" });
    // 本机这一端在这个测试台里收不到 EOF（助手的 stdout 不结束），请求不等它回
    await t.stop();
    expect(alive(pid)).toBe(false);
    expect(t.leftovers()).toEqual([]);
    expect(t.records()).toEqual([]);
    expect(existsSync(join(t.work, "r"))).toBe(false);
  });

  it("断线时 git 刚起来、运行还没登记好：收尾等它登记完再杀，不漏", async () => {
    // 起进程之后、登记进运行表之前要读一次 /proc/<pid>/stat：在机器很忙时这一步慢，断线正好落在这中间
    const real = createProcFs();
    const slow = { on: false };
    const procfs: ProcFs = { ...real, stat: async (pid) => {
      if (slow.on) await new Promise((r) => setTimeout(r, 400));
      return real.stat(pid);
    } };
    const t = await start({ procfs });
    const id = cloneId();
    slow.on = true;
    const p = t.rpc.request("project.clone", { cloneId: id, url: "https://h.example/hang.git", targetPath: join(t.work, "r"), branch: null });
    p.catch(() => {});
    await waitFor(() => existsSync(join(t.binDir, "pid")) && readFileSync(join(t.binDir, "pid"), "utf8").endsWith("\n"));
    const pid = Number(readFileSync(join(t.binDir, "pid"), "utf8"));
    reaper.add(pid);
    await t.stop();
    expect(alive(pid)).toBe(false);
    expect(t.leftovers()).toEqual([]);
    expect(t.records()).toEqual([]);
    expect(existsSync(join(t.work, "r"))).toBe(false);
  });

  it("助手被 SIGKILL 留下的 clone 记录：下次连上按记录删临时目录，不进 HELLO 的清理结果", async () => {
    const t = await start();
    await t.stop();
    // 造一份上一次留下的记录：进程已经没了（pid 不在），临时目录还在
    const tmp = join(t.work, "r.opendots-clone-0123456789abcdef");
    mkdirSync(tmp);
    writeFileSync(join(tmp, "half"), "x");
    const id = cloneId();
    const facts = testFacts();
    writeFileSync(
      join(t.layout.runsDir, `${id}.json`),
      JSON.stringify({
        v: 1,
        processId: id,
        kind: "clone",
        phase: "running",
        container: "pgid:999999",
        pid: 999999,
        startTicks: 1,
        cmdlineHash: "0".repeat(64),
        bootId: facts.bootId,
        identity: facts.identity,
        marker: `${t.layout.instanceId}:${id}`,
        descendants: [],
        scratch: tmp,
        createdAt: new Date().toISOString(),
        owner: "helper",
      }),
    );
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const { helper } = createHelperRuntime({
      root: t.root,
      instanceId: t.layout.instanceId,
      nonce: NONCE,
      input: stdin,
      output: stdout,
      log: () => {},
      facts: async () => facts,
      heartbeat: null,
      process: { force: "pgroup", killWaitMs: 2000, lockTermWaitMs: 500 },
    });
    stops.push(async () => {
      stdin.end();
      await helper.done;
    });
    const local = connectLocal(stdout, stdin);
    const got = once(local.mux, "hello");
    local.mux.sendHello(localHello({ instanceId: t.layout.instanceId }));
    const hello = helperHelloSchema.parse((await got)[0]);
    expect(hello.cleanup).toEqual({ gone: [], stuck: [], unknown: [] });
    expect(existsSync(tmp)).toBe(false);
    expect(t.records()).toEqual([]);
  });
});
