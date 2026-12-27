// SPDX-License-Identifier: GPL-3.0-or-later
// 助手管进程（m7-spec 4.1–4.4）：proc.*、运行记录、断线清理、重连清理、fs.pruneTmp。
// 在本进程里接起本机和助手两头（内存里的流），起真进程。只在 Linux 上跑。
import { once } from "node:events";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HelperFacts } from "../src/facts.ts";
import { MARKER_ENV } from "../src/proc/kill.ts";
import { instanceLayout } from "../src/proc/layout.ts";
import { cmdlineHash, createProcFs } from "../src/proc/procfs.ts";
import { type RunRecord, runRecordSchema } from "../src/proc/records.ts";
import { helperHelloSchema, type LocalHello, RpcClient } from "../src/protocol/index.ts";
import { createHelperRuntime, type RuntimeOptions } from "../src/runtime.ts";
import { localHello, NONCE } from "./fixtures.ts";
import { connectLocal } from "./local-end.ts";
import { alive, bootId, collectEvents, isLinux, PATH_ENV, procId, randHex, Reaper, spawnRemote, testFacts, waitFor } from "./proc-fixtures.ts";

// 起真进程、机器很忙时慢
vi.setConfig({ testTimeout: 90_000 });
const reaper = new Reaper();
const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const s of stops.splice(0)) await s().catch(() => {});
  reaper.cleanup();
});
const procfs = createProcFs();

interface StartOpts {
  root?: string;
  instanceId?: string;
  facts?: HelperFacts;
  hello?: Partial<LocalHello>;
  process?: RuntimeOptions["process"];
}

async function start(o: StartOpts = {}) {
  const root = o.root ?? reaper.tmp("odr-root-");
  const instanceId = o.instanceId ?? randHex();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const logs: string[] = [];
  const facts = o.facts ?? testFacts();
  const { helper, service } = createHelperRuntime({
    root,
    instanceId,
    nonce: NONCE,
    input: stdin,
    output: stdout,
    log: (l) => logs.push(l),
    facts: async () => facts,
    heartbeat: null,
    process: { force: "pgroup", killWaitMs: 8000, descendantIntervalMs: 50, lockTermWaitMs: 500, ...o.process },
  });
  const local = connectLocal(stdout, stdin);
  const ev = collectEvents(local.mux);
  const got = once(local.mux, "hello");
  local.mux.sendHello(localHello({ instanceId, ...o.hello }));
  const hello = helperHelloSchema.parse((await got)[0]);
  const rpc = new RpcClient(local.mux);
  const stop = async (): Promise<void> => {
    stdin.end();
    await helper.done;
  };
  stops.push(stop);
  return { root, instanceId, layout: instanceLayout(root, instanceId), helper, service, local, rpc, ev, hello, logs, stop, facts };
}

const sh = (script: string) => ({ command: "sh", args: ["-c", script], env: { PATH: PATH_ENV } });

describe.runIf(isLinux)("proc.*（进程组方式）", () => {
  it("起进程、stdin/stdout、退出事件在输出发完之后；记录留到 proc.forget", async () => {
    const t = await start();
    expect(t.hello.isolation).toBe("pgroup");
    const id = procId();
    const p = await spawnRemote(t.rpc, t.local.mux, { processId: id, kind: "agent", ...sh("echo hi; cat; echo err >&2"), cwd: "/", scratch: null });
    expect(p.result.file).toBe("/usr/bin/sh");
    expect(p.result.container).toBe(`pgid:${p.result.pid}`);
    expect(p.result.bootId).toBe(bootId());
    const rec = runRecordSchema.parse(JSON.parse(readFileSync(join(t.layout.runsDir, `${id}.json`), "utf8")));
    expect(rec).toMatchObject({ phase: "running", pid: p.result.pid, kind: "agent", marker: `${t.instanceId}:${id}`, bootId: bootId() });
    expect(rec.cmdlineHash).toBe(cmdlineHash(["/usr/bin/sh", "-c", "echo hi; cat; echo err >&2"]));
    p.stdin.write("abc\n");
    p.stdin.end();
    let outAtExit = "";
    const exited = t.ev.wait((e) => e.event === "proc.exited" && e.processId === id).then((e) => {
      outAtExit = p.stdout();
      return e;
    });
    expect(await exited).toEqual({ event: "proc.exited", processId: id, code: 0, signal: null });
    expect(outAtExit).toBe("hi\nabc\n");
    expect(p.stderr()).toBe("err\n");
    await expect(t.rpc.request("proc.list", {})).resolves.toMatchObject({ processes: [{ processId: id, state: "exited" }] });
    expect(existsSync(join(t.layout.runsDir, `${id}.json`))).toBe(true);
    await expect(t.rpc.request("proc.forget", { processId: id })).resolves.toEqual({ forgotten: true });
    expect(existsSync(join(t.layout.runsDir, `${id}.json`))).toBe(false);
    await expect(t.rpc.request("proc.forget", { processId: id })).resolves.toEqual({ forgotten: false });
    await waitFor(() => t.local.mux.channelCount.proc === 0);
  });

  it("环境变量标记带进进程里；spawn 的环境不继承助手的", async () => {
    const t = await start();
    const id = procId();
    const p = await spawnRemote(t.rpc, t.local.mux, { processId: id, kind: "check", command: "/usr/bin/env", args: [], env: { PATH: PATH_ENV, A: "1" }, cwd: "/", scratch: null });
    await p.stdoutEnded;
    expect(p.stdout().split("\n").filter(Boolean).sort()).toEqual([`${MARKER_ENV}=${t.instanceId}:${id}`, "A=1", `PATH=${PATH_ENV}`].sort());
  });

  // A1 块（m7-spec 3.5、8.2、9.1）：要继承的变量本机只给名字和前缀，值由助手从登录环境填；本机给了的不覆盖
  it("inherit：从登录环境按名字、前缀填，本机给了的不覆盖，NO_PROXY 带回环地址；登录环境只读一次", async () => {
    let reads = 0;
    const login = new Map([
      ["HTTPS_PROXY", "http://login-proxy:3128"],
      ["CUDA_HOME", "/usr/local/cuda"],
      ["ANTHROPIC_MODEL", "x"],
      ["A", "login"],
      ["SECRET_TOKEN", "不该带上"],
      ["NO_PROXY", "corp.lan"],
    ]);
    const t = await start({ process: { loginEnv: async () => (reads++, { env: login, problem: null }) } });
    const run = async (inherit: { names: string[]; prefixes: string[] } | null) => {
      const id = procId();
      const p = await spawnRemote(t.rpc, t.local.mux, { processId: id, kind: "check", command: "/usr/bin/env", args: [], env: { PATH: PATH_ENV, A: "1" }, cwd: "/", scratch: null, inherit });
      await p.stdoutEnded;
      return p.stdout().split("\n").filter(Boolean).filter((l) => !l.startsWith(`${MARKER_ENV}=`)).sort();
    };
    expect(await run({ names: ["HTTPS_PROXY", "A", "NO_PROXY", "MISSING"], prefixes: ["ANTHROPIC_"] })).toEqual(
      ["A=1", "ANTHROPIC_MODEL=x", "HTTPS_PROXY=http://login-proxy:3128", "NO_PROXY=127.0.0.1,localhost,::1,corp.lan", `PATH=${PATH_ENV}`].sort(),
    );
    // 不要继承的：一个都不填，也不读登录环境
    expect(await run(null)).toEqual(["A=1", `PATH=${PATH_ENV}`]);
    expect(await run({ names: ["CUDA_HOME"], prefixes: [] })).toEqual(["A=1", "CUDA_HOME=/usr/local/cuda", `PATH=${PATH_ENV}`]);
    expect(reads).toBe(1);
    // 值不进日志
    expect(t.logs.join("\n")).not.toContain("login-proxy");
  });

  it("terminate：杀整棵树；还在跑时 forget 回 still_running", async () => {
    const t = await start();
    const id = procId();
    const p = await spawnRemote(t.rpc, t.local.mux, { processId: id, kind: "agent", ...sh("sleep 300 & wait"), cwd: "/", scratch: null });
    await expect(t.rpc.request("proc.forget", { processId: id })).rejects.toMatchObject({ code: "still_running" });
    await expect(t.rpc.request("proc.terminate", { processId: id })).resolves.toEqual({ exited: true });
    expect(alive(p.result.pid)).toBe(false);
    const e = await t.ev.wait((x) => x.event === "proc.exited" && x.processId === id);
    expect(e).toMatchObject({ code: null, signal: "SIGKILL" });
    await expect(t.rpc.request("proc.terminate", { processId: id })).resolves.toEqual({ exited: true });
    await expect(t.rpc.request("proc.terminate", { processId: "prc_nope" })).rejects.toMatchObject({ code: "unknown_process" });
  });

  it("根进程退出后，逃出进程组的后代（setsid）也要杀掉，之后才发退出事件", async () => {
    const t = await start();
    const id = procId();
    const p = await spawnRemote(t.rpc, t.local.mux, { processId: id, kind: "agent", ...sh("setsid sleep 300 </dev/null >/dev/null 2>&1 & echo $!"), cwd: "/", scratch: null });
    await p.stdoutEnded;
    const esc = reaper.add(Number(p.stdout().trim()));
    await t.ev.wait((x) => x.event === "proc.exited" && x.processId === id);
    expect(alive(esc)).toBe(false);
  });

  it("启动中的运行记录写完后才写后代快照，同一进程不会并发覆盖", async () => {
    const t = await start({ process: { descendantIntervalMs: 60_000 } });
    const id = procId();
    const write = t.service.store.write.bind(t.service.store);
    const release = Promise.withResolvers<void>();
    let initial: RunRecord | undefined;
    let writing = false, overlap = false;
    t.service.store.write = async (rec) => {
      if (rec.phase !== "running") return write(rec);
      if (!initial) {
        initial = rec;
        const snapshot = structuredClone(rec);
        writing = true;
        await release.promise;
        try { await write(snapshot); } finally { writing = false; }
      } else {
        overlap ||= writing;
        await write(rec);
      }
    };
    const spawning = spawnRemote(t.rpc, t.local.mux, {
      processId: id, kind: "agent", ...sh("sleep 300 & echo $!; exec sleep 300"), cwd: "/", scratch: null,
    });
    let tracking: Promise<void> | undefined;
    try {
      await waitFor(async () => !!initial && (await procfs.list()).some(s => s.ppid === initial?.pid));
      tracking = t.service.trackDescendants();
      await waitFor(() => !!initial?.descendants.length);
    } finally {
      release.resolve();
    }
    const p = await spawning;
    await tracking;
    await waitFor(() => /^\d+\n$/.test(p.stdout()));
    const child = reaper.add(Number(p.stdout().trim()));
    expect(overlap).toBe(false);
    const disk = runRecordSchema.parse(JSON.parse(readFileSync(t.service.store.file(id), "utf8")));
    expect(disk.descendants).toContainEqual({ pid: child, startTicks: (await procfs.stat(child))?.startTicks });
    await expect(t.rpc.request("proc.terminate", { processId: id })).resolves.toEqual({ exited: true });
  });

  it("写后代快照失败后，同一份快照仍会在下次巡检补写", async () => {
    const t = await start({ process: { descendantIntervalMs: 60_000 } });
    const id = procId();
    const p = await spawnRemote(t.rpc, t.local.mux, {
      processId: id, kind: "agent", ...sh("sleep 300 & echo $!; exec sleep 300"), cwd: "/", scratch: null,
    });
    await waitFor(() => /^\d+\n$/.test(p.stdout()));
    const child = reaper.add(Number(p.stdout().trim()));
    const read = () => runRecordSchema.parse(JSON.parse(readFileSync(t.service.store.file(id), "utf8")));
    const write = vi.spyOn(t.service.store, "write").mockRejectedValueOnce(new Error("synthetic write failure"));
    await t.service.trackDescendants();
    expect(write).toHaveBeenCalledTimes(1);
    expect(read().descendants).toEqual([]);
    await t.service.trackDescendants();
    expect(read().descendants).toContainEqual({ pid: child, startTicks: (await procfs.stat(child))?.startTicks });
    await t.service.trackDescendants();
    expect(write).toHaveBeenCalledTimes(2);
    await expect(t.rpc.request("proc.terminate", { processId: id })).resolves.toEqual({ exited: true });
  });

  it("进程组方式下定期把后代记进运行记录（清空了环境的也记下）", async () => {
    const t = await start();
    const id = procId();
    const p = await spawnRemote(t.rpc, t.local.mux, {
      processId: id,
      kind: "agent",
      ...sh("env -i /usr/bin/setsid /bin/sleep 300 </dev/null >/dev/null 2>&1 & echo $!; exec sleep 300"),
      cwd: "/",
      scratch: null,
    });
    // 整套测试一起跑时机器很忙，10 秒有时不够：这里放宽到 30 秒
    await waitFor(() => /^\d+\n$/.test(p.stdout()), 30_000);
    const esc = reaper.add(Number(p.stdout().trim()));
    const file = join(t.layout.runsDir, `${id}.json`);
    await waitFor(() => runRecordSchema.parse(JSON.parse(readFileSync(file, "utf8"))).descendants.some((d) => d.pid === esc), 30_000);
    const rec = runRecordSchema.parse(JSON.parse(readFileSync(file, "utf8")));
    expect(rec.descendants.find((d) => d.pid === esc)?.startTicks).toBe((await procfs.stat(esc))?.startTicks);
    await expect(t.rpc.request("proc.terminate", { processId: id })).resolves.toEqual({ exited: true });
    expect(alive(esc)).toBe(false);
  }, 90_000);

  it("起不来的：命令找不到、编号重复、scratch 不在实例目录下、cwd 不在、通道编号不对", async () => {
    const t = await start();
    const base = { kind: "agent" as const, cwd: "/", scratch: null };
    await expect(spawnRemote(t.rpc, t.local.mux, { processId: procId(), ...base, command: "no-such-cmd-x", args: [], env: { PATH: PATH_ENV } })).rejects.toMatchObject({
      code: "command_not_found",
    });
    // 没有 PATH 时只认绝对路径
    await expect(spawnRemote(t.rpc, t.local.mux, { processId: procId(), ...base, command: "sh", args: [], env: {} })).rejects.toMatchObject({ code: "command_not_found" });
    const id = procId();
    await spawnRemote(t.rpc, t.local.mux, { processId: id, ...base, ...sh("exit 0") });
    await expect(spawnRemote(t.rpc, t.local.mux, { processId: id, ...base, ...sh("exit 0") })).rejects.toMatchObject({ code: "duplicate_process" });
    await expect(spawnRemote(t.rpc, t.local.mux, { processId: procId(), ...base, ...sh("exit 0"), scratch: "/tmp/x" })).rejects.toMatchObject({ code: "bad_scratch" });
    const bad = procId();
    await expect(spawnRemote(t.rpc, t.local.mux, { processId: bad, ...base, ...sh("exit 0"), cwd: "/no/such/dir" })).rejects.toMatchObject({ code: "spawn_failed" });
    expect(existsSync(join(t.layout.runsDir, `${bad}.json`))).toBe(false);
    await expect(
      t.rpc.request("proc.spawn", { processId: procId(), ...base, ...sh("exit 0"), stdio: { stdin: 2, stdout: 3, stderr: 5 } }),
    ).rejects.toMatchObject({ code: "bad_params" });
    expect(t.local.mux.closed).toBe(false);
  });
});

describe.runIf(isLinux)("断线收尾（4.3）", () => {
  it("stdin EOF：杀掉整棵树（连逃出进程组的），删 scratch，记录留着等下次报，放锁", async () => {
    const t = await start();
    const scratch = join(t.layout.tmpRuns, "clone-1");
    mkdirSync(scratch, { recursive: true });
    const id = procId();
    const p = await spawnRemote(t.rpc, t.local.mux, {
      processId: id,
      kind: "clone",
      ...sh("setsid sleep 300 </dev/null >/dev/null 2>&1 & echo $!; exec sleep 300"),
      cwd: "/",
      scratch,
    });
    await waitFor(() => /^\d+\n$/.test(p.stdout()));
    const esc = reaper.add(Number(p.stdout().trim()));
    expect(existsSync(t.layout.lockFile)).toBe(true);
    await t.stop();
    expect(alive(p.result.pid)).toBe(false);
    expect(alive(esc)).toBe(false);
    expect(existsSync(scratch)).toBe(false);
    expect(existsSync(join(t.layout.runsDir, `${id}.json`))).toBe(true);
    expect(existsSync(t.layout.lockFile)).toBe(false);

    // 下次连上：判成没了，报回去；收到别的请求不删（本机可能还没记下结束，N1 复核 LIFE-7），本机发 proc.forget 才删
    const t2 = await start({ root: t.root, instanceId: t.instanceId });
    expect(t2.hello.cleanup).toEqual({ gone: [id], stuck: [], unknown: [] });
    expect(existsSync(join(t.layout.runsDir, `${id}.json`))).toBe(true);
    await t2.rpc.request("proc.list", {});
    expect(existsSync(join(t.layout.runsDir, `${id}.json`))).toBe(true);
    await expect(t2.rpc.request("proc.forget", { processId: id })).resolves.toEqual({ forgotten: true });
    expect(existsSync(join(t.layout.runsDir, `${id}.json`))).toBe(false);
  });
});

describe.runIf(isLinux)("重连清理（4.4）", () => {
  function record(L: ReturnType<typeof instanceLayout>, facts: HelperFacts, over: Partial<RunRecord>): RunRecord {
    const processId = over.processId ?? procId();
    const r: RunRecord = {
      v: 1,
      processId,
      kind: "agent",
      phase: "running",
      container: null,
      pid: null,
      startTicks: null,
      cmdlineHash: "0".repeat(64),
      bootId: facts.bootId,
      identity: facts.identity,
      marker: `${L.instanceId}:${processId}`,
      descendants: [],
      scratch: null,
      createdAt: new Date().toISOString(),
      ...over,
    };
    mkdirSync(L.runsDir, { recursive: true });
    writeFileSync(join(L.runsDir, `${processId}.json`), JSON.stringify(r));
    return r;
  }

  it("逐份看记录：重启过的、还活着的（杀掉）、都不在的算没了；身份不对、命令行不对的算不知道", async () => {
    const root = reaper.tmp("odr-root-");
    const instanceId = randHex();
    const facts = testFacts();
    const L = instanceLayout(root, instanceId);
    // 第一次连上写 instance.json
    const t0 = await start({ root, instanceId, facts });
    await t0.stop();

    const sleepArgv = ["/bin/sleep", "301"];
    const live = reaper.spawnDetached(sleepArgv);
    const changed = reaper.spawnDetached(["/bin/sleep", "302"]);
    const noEnv = reaper.spawnDetached(["/usr/bin/env", "-i", "/bin/sleep", "303"]);
    const markerId = procId();
    const marked = reaper.spawnDetached(["/bin/sleep", "304"], { PATH: PATH_ENV, [MARKER_ENV]: `${instanceId}:${markerId}` });
    for (const pid of [live, changed, noEnv, marked]) await waitFor(async () => (await procfs.cmdline(pid))?.toString().startsWith("/bin/sleep") === true);
    const ticks = async (pid: number) => (await procfs.stat(pid))?.startTicks ?? null;
    const scratch = join(L.tmpRuns, "s1");
    mkdirSync(scratch, { recursive: true });

    const rebooted = record(L, facts, { bootId: "9".repeat(32), pid: live, startTicks: 1, container: `pgid:${live}` });
    const killed = record(L, facts, { pid: live, startTicks: await ticks(live), cmdlineHash: cmdlineHash(sleepArgv), container: `pgid:${live}` });
    const goneOne = record(L, facts, { pid: 999_999_1, startTicks: 5, container: "pgid:9999991", scratch });
    const otherUid = record(L, facts, { pid: 999_999_2, startTicks: 5, container: "pgid:9999992", identity: { ...facts.identity, uid: facts.identity.uid + 1 } });
    const cmdChanged = record(L, facts, { pid: changed, startTicks: await ticks(changed), cmdlineHash: "1".repeat(64), container: "pgid:9999993" });
    const viaDesc = record(L, facts, { descendants: [{ pid: noEnv, startTicks: (await ticks(noEnv)) ?? 0 }], container: "pgid:9999994" });
    const viaMarker = record(L, facts, { processId: markerId, phase: "starting" });

    const t = await start({ root, instanceId, facts });
    expect(t.hello.cleanup).toEqual({
      gone: [rebooted, killed, goneOne, viaDesc, viaMarker].map((r) => r.processId).sort(),
      stuck: [],
      unknown: [otherUid, cmdChanged].map((r) => r.processId).sort(),
    });
    expect(alive(live)).toBe(false);
    expect(alive(noEnv)).toBe(false);
    expect(alive(marked)).toBe(false);
    expect(alive(changed)).toBe(true); // 命令行对不上的不杀
    expect(existsSync(scratch)).toBe(false);
    // 收到请求不删（N1 复核 LIFE-7）：本机记下结束以后逐个发 proc.forget 才删
    await t.rpc.request("proc.list", {});
    expect(readdirSync(L.runsDir).length).toBe(7);
    for (const id of t.hello.cleanup.gone) await expect(t.rpc.request("proc.forget", { processId: id })).resolves.toEqual({ forgotten: true });
    expect(readdirSync(L.runsDir).length).toBe(2);
    expect(
      readdirSync(L.runsDir)
        .map((n) => n.replace(/\.json$/, ""))
        .sort(),
    ).toEqual([otherUid, cmdChanged].map((r) => r.processId).sort());
  });

  it("instance.json 里的身份和现在的对不上：都不在的也只能报不知道", async () => {
    const root = reaper.tmp("odr-root-");
    const instanceId = randHex();
    const facts = testFacts();
    const t0 = await start({ root, instanceId, facts: { ...facts, identity: { ...facts.identity, machineIdHash: "e".repeat(64) } } });
    await t0.stop();
    const L = instanceLayout(root, instanceId);
    const r = record(L, facts, { pid: 999_999_1, startTicks: 5, container: "pgid:9999991" });
    const t = await start({ root, instanceId, facts });
    expect(t.hello.cleanup).toEqual({ gone: [], stuck: [], unknown: [r.processId] });
  });

  it("按 HELLO 的保留名单清临时目录；连上以后 fs.pruneTmp 不删在用的", async () => {
    const root = reaper.tmp("odr-root-");
    const instanceId = randHex();
    const L = instanceLayout(root, instanceId);
    for (const d of ["a1", "a2"]) mkdirSync(join(L.tmpAgents, d), { recursive: true });
    for (const d of ["r1", "r2"]) mkdirSync(join(L.tmpRuns, d), { recursive: true });
    const t = await start({ root, instanceId, hello: { keepTmp: { agents: ["a1"], runs: ["r2"] } } });
    expect(existsSync(join(L.tmpAgents, "a1"))).toBe(true);
    expect(existsSync(join(L.tmpAgents, "a2"))).toBe(false);
    expect(existsSync(join(L.tmpRuns, "r1"))).toBe(false);
    expect(existsSync(join(L.tmpRuns, "r2"))).toBe(true);
    // 一个检查在 tmp/runs/r2 里跑着：名单里漏了它也不删
    await spawnRemote(t.rpc, t.local.mux, { processId: procId(), kind: "check", ...sh("sleep 300"), cwd: join(L.tmpRuns, "r2"), scratch: null });
    await expect(t.rpc.request("fs.pruneTmp", { agents: [], runs: [] })).resolves.toEqual({ removed: ["agents/a1"], failed: [] });
    expect(existsSync(join(L.tmpRuns, "r2"))).toBe(true);
    await expect(t.rpc.request("fs.pruneTmp", { agents: ["../x"], runs: [] })).rejects.toMatchObject({ code: "bad_params" });
  });
});

function systemdAvailable(): boolean {
  return isLinux && existsSync("/run/systemd/system") && existsSync("/usr/bin/systemd-run") && process.getuid?.() === 0;
}

describe.runIf(systemdAvailable())("root：系统 systemd 的 scope（4.1 最后一行）", () => {
  it("进程在本实例的 scope 里；逃出进程组的也一起杀掉", async () => {
    const t = await start({ process: { force: "systemd" } });
    expect(t.hello.isolation).toBe("systemd-system");
    const id = procId();
    const p = await spawnRemote(t.rpc, t.local.mux, {
      processId: id,
      kind: "agent",
      ...sh("setsid sleep 300 </dev/null >/dev/null 2>&1 & echo $!; exec sleep 300"),
      cwd: "/",
      scratch: null,
    });
    expect(p.result.container).toMatch(new RegExp(`^cgroup:/sys/fs/cgroup/.*opendots-${t.service.instanceKey}-${id}\\.scope$`));
    await waitFor(() => /^\d+\n$/.test(p.stdout()));
    const esc = reaper.add(Number(p.stdout().trim()));
    await expect(t.rpc.request("proc.terminate", { processId: id })).resolves.toEqual({ exited: true });
    expect(alive(esc)).toBe(false);
    await t.ev.wait((x) => x.event === "proc.exited" && x.processId === id);
  });
});
