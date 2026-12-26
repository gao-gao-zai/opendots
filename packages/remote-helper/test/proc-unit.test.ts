// SPDX-License-Identifier: GPL-3.0-or-later
// H2 的零件：布局、/proc、运行记录、单实例锁、清临时目录、杀进程树（m7-spec 4.1–4.4）。真进程，只在 Linux 上跑。
import { mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { join, posix } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Killer, markerEnvEntry, MARKER_ENV } from "../src/proc/kill.ts";
import { helperInstanceKey, instanceLayout, isInside, rootFromHelperPath } from "../src/proc/layout.ts";
import { InstanceLock, isHelperArgv } from "../src/proc/lock.ts";
import { cmdlineHash, createProcFs, hashCmdline } from "../src/proc/procfs.ts";
import { type RunRecord, RunStore } from "../src/proc/records.ts";
import { pruneTmp } from "../src/proc/tmp.ts";
import { alive, bootId, isLinux, PATH_ENV, randHex, Reaper, waitFor } from "./proc-fixtures.ts";

// 起真进程、机器很忙时慢
vi.setConfig({ testTimeout: 90_000 });
const reaper = new Reaper();
afterEach(() => reaper.cleanup());
const procfs = createProcFs();

describe("布局", () => {
  it("从助手的位置倒推根目录；不在 bin/<版本>/ 下返回 null", () => {
    const v = "a".repeat(64);
    expect(rootFromHelperPath(`/root/.opendots-remote/bin/${v}/helper.mjs`)).toBe("/root/.opendots-remote");
    expect(rootFromHelperPath(`/x/bin/short/helper.mjs`)).toBeNull();
    expect(rootFromHelperPath(`/tmp/helper.mjs`)).toBeNull();
    expect(rootFromHelperPath(`/bin/${v}/helper.mjs`)).toBeNull();
    expect(rootFromHelperPath(`relative/bin/${v}/helper.mjs`)).toBeNull();
  });
  it("实例目录、实例键", () => {
    const L = instanceLayout("/h/.opendots-remote", "0123456789abcdef");
    expect(L.runsDir).toBe("/h/.opendots-remote/clients/0123456789abcdef/runs");
    expect(L.tmpAgents).toBe("/h/.opendots-remote/clients/0123456789abcdef/tmp/agents");
    expect(() => instanceLayout("/h/x/", "0123456789abcdef")).toThrow();
    expect(() => instanceLayout("/h", "../x")).toThrow();
    expect(helperInstanceKey("0123456789abcdef")).toMatch(/^r[0-9a-f]{8}$/);
    expect(helperInstanceKey("0123456789abcdef")).not.toBe(helperInstanceKey("0123456789abcdee"));
    expect(isInside("/a/b", "/a/b/c")).toBe(true);
    expect(isInside("/a/b", "/a/bc")).toBe(false);
    expect(isInside("/a/b", "/a/b")).toBe(false);
  });
  it("像不像这个实例的助手的命令行", () => {
    const inst = "0123456789abcdef0123456789abcdef";
    const nonce = "fedcba9876543210";
    expect(isHelperArgv(["/x/node", "bin/v/helper.mjs", inst, nonce], inst)).toBe(true);
    expect(isHelperArgv(["/x/node", "bin/v/helper.mjs", inst, nonce, "/root"], inst)).toBe(true);
    expect(isHelperArgv(["/x/node", "bin/v/helper.mjs", "1".repeat(32), nonce], inst)).toBe(false);
    expect(isHelperArgv(["/bin/sleep", inst, nonce], inst)).toBe(false);
    expect(isHelperArgv(["/x/node", "other.js", inst, nonce], inst)).toBe(false);
  });
});

describe.runIf(isLinux)("/proc", () => {
  it("命令行的哈希和 /proc/<pid>/cmdline 对得上；启动时间每次读都一样", async () => {
    const pid = reaper.spawnDetached(["/bin/sleep", "30"]);
    await waitFor(async () => (await procfs.cmdline(pid))?.toString().startsWith("/bin/sleep") === true);
    expect(hashCmdline((await procfs.cmdline(pid)) as Buffer)).toBe(cmdlineHash(["/bin/sleep", "30"]));
    const a = await procfs.stat(pid);
    const b = await procfs.stat(pid);
    expect(a?.startTicks).toBe(b?.startTicks);
    expect(a?.pgid).toBe(pid);
  });

  it("按环境变量标记找进程：整条对上才算", async () => {
    const m = `${randHex()}:prc_x`;
    const pid = reaper.spawnDetached(["/bin/sleep", "30"], { PATH: PATH_ENV, [MARKER_ENV]: m });
    const other = reaper.spawnDetached(["/bin/sleep", "30"], { PATH: PATH_ENV, [MARKER_ENV]: `${m}y` });
    await waitFor(async () => (await procfs.cmdline(pid)) !== null && (await procfs.cmdline(other)) !== null);
    const found = await procfs.scanMarkers([markerEnvEntry(m)]);
    expect(found.get(markerEnvEntry(m))).toEqual([pid]);
  });
});

describe("运行记录", () => {
  const rec = (processId: string): RunRecord => ({
    v: 1,
    processId,
    kind: "agent",
    phase: "running",
    container: "pgid:123",
    pid: 123,
    startTicks: 5,
    cmdlineHash: "a".repeat(64),
    bootId: "b".repeat(32),
    identity: { machineIdHash: "c".repeat(64), uid: 0 },
    marker: "x:y",
    descendants: [],
    scratch: null,
    createdAt: new Date(0).toISOString(),
  });

  it("写、读、删；解析不了的留着报出来；没写完的临时文件删掉", async () => {
    const dir = reaper.tmp();
    const s = new RunStore(dir);
    const write = async (record: RunRecord) => {
      // Directory fsync is Linux durability behavior. Windows rejects that step,
      // after the atomic file replacement; retain all serialization/read coverage.
      if (process.platform === "win32") await expect(s.write(record)).rejects.toMatchObject({ code: "EPERM" });
      else await s.write(record);
    };
    await write(rec("prc_1"));
    await write({ ...rec("prc_1"), pid: 124 });
    await write(rec("prc_2"));
    writeFileSync(join(dir, "prc_3.json"), "{nope");
    writeFileSync(join(dir, "prc_4.json"), JSON.stringify(rec("prc_5")));
    writeFileSync(join(dir, ".prc_6.abcd.tmp"), "half");
    const r = await s.readAll();
    expect(r.records.map((x) => [x.processId, x.pid])).toEqual([
      ["prc_1", 124],
      ["prc_2", 123],
    ]);
    expect(r.bad.sort()).toEqual(["prc_3.json", "prc_4.json"]);
    expect(existsSync(join(dir, ".prc_6.abcd.tmp"))).toBe(false);
    await s.remove("prc_1");
    expect((await s.readAll()).records.map((x) => x.processId)).toEqual(["prc_2"]);
    expect(() => s.file("../x")).toThrow();
  });
});

describe.runIf(isLinux)("单实例锁", () => {
  const INST = "0123456789abcdef0123456789abcdef";
  const NONCE = "fedcba9876543210fedcba9876543210";
  const files = () => {
    const d = reaper.tmp();
    return { lockFile: join(d, "helper.lock"), pidFile: join(d, "helper.pid"), dir: d };
  };

  it("拿到、放开；放开后别人能拿", async () => {
    const f = files();
    const a = new InstanceLock({ ...f, instanceId: INST, procfs, log: () => {} });
    await a.acquire();
    expect(readFileSync(f.pidFile, "utf8").trim()).toBe(String(process.pid));
    await a.release();
    expect(existsSync(f.lockFile)).toBe(false);
    const b = new InstanceLock({ ...f, instanceId: INST, procfs, log: () => {} });
    await b.acquire();
    expect(b.isHeld).toBe(true);
    await b.release();
  });

  it("锁的主人已经不在（被 SIGKILL 留下的）：删掉重拿，不发信号", async () => {
    const f = files();
    writeFileSync(f.lockFile, JSON.stringify({ pid: 999_999_9, startTicks: 1 }));
    writeFileSync(f.pidFile, "9999999\n");
    const signals: [number, string][] = [];
    const l = new InstanceLock({ ...f, instanceId: INST, procfs, log: () => {}, signal: (p, s) => signals.push([p, s]) });
    await l.acquire();
    expect(signals).toEqual([]);
    await l.release();
  });

  it("helper.pid 指向的进程不是这个实例的助手（pid 被别人用了）：不杀它，删了重拿", async () => {
    const f = files();
    const pid = reaper.spawnDetached(["/bin/sleep", "30"]);
    await waitFor(async () => (await procfs.cmdline(pid)) !== null);
    writeFileSync(f.lockFile, JSON.stringify({ pid, startTicks: (await procfs.stat(pid))?.startTicks }));
    writeFileSync(f.pidFile, `${pid}\n`);
    const signals: [number, string][] = [];
    const l = new InstanceLock({ ...f, instanceId: INST, procfs, log: () => {}, signal: (p, s) => signals.push([p, s]) });
    await l.acquire();
    expect(signals).toEqual([]);
    expect(alive(pid)).toBe(true);
    await l.release();
  });

  it("上一个助手还在：SIGTERM；不理 SIGTERM 的等一会儿 SIGKILL，然后拿到锁", async () => {
    for (const ignoreTerm of [false, true]) {
      const f = files();
      const script = join(f.dir, "helper.mjs");
      const ready = join(f.dir, "ready");
      writeFileSync(
        script,
        `import { writeFileSync } from "node:fs";${ignoreTerm ? 'process.on("SIGTERM", () => {});' : ""}writeFileSync(${JSON.stringify(ready)}, "1");setInterval(() => {}, 1000);`,
      );
      const pid = reaper.spawnDetached([process.execPath, script, INST, NONCE]);
      await waitFor(() => existsSync(ready)); // 等它装好 SIGTERM 的处理
      writeFileSync(f.lockFile, JSON.stringify({ pid, startTicks: (await procfs.stat(pid))?.startTicks }));
      writeFileSync(f.pidFile, `${pid}\n`);
      const logs: string[] = [];
      const l = new InstanceLock({ ...f, instanceId: INST, procfs, log: (x) => logs.push(x), termWaitMs: 500 });
      await l.acquire();
      expect(alive(pid)).toBe(false);
      expect(logs.some((x) => x.includes("SIGKILL"))).toBe(ignoreTerm);
      await l.release();
    }
  });
});

describe("清临时目录", () => {
  it("删不在保留名单上的；在用的留着；链接只删链接本身", async () => {
    const base = reaper.tmp();
    const inst = join(base, "clients", "i");
    const agents = join(inst, "tmp", "agents");
    const runs = join(inst, "tmp", "runs");
    const outside = join(base, "outside");
    for (const d of [join(agents, "keep"), join(agents, "drop", "deep"), join(agents, "busy"), join(runs, "r1"), outside]) mkdirSync(d, { recursive: true });
    writeFileSync(join(outside, "precious"), "x");
    symlinkSync(outside, join(agents, "link"));
    const r = await pruneTmp({
      instanceDir: inst,
      tmpAgents: agents,
      tmpRuns: runs,
      keep: { agents: ["keep"], runs: [] },
      inUse: [posix.join(agents, "busy", "cwd")],
    });
    expect(r.removed.sort()).toEqual(["agents/drop", "agents/link", "runs/r1"]);
    expect(readdirSync(agents).sort()).toEqual(["busy", "keep"]);
    expect(readFileSync(join(outside, "precious"), "utf8")).toBe("x");
  });

  it("tmp/agents 本身是指到别处的链接：拒绝", async () => {
    const base = reaper.tmp();
    const inst = join(base, "clients", "i");
    mkdirSync(join(inst, "tmp", "runs"), { recursive: true });
    const outside = join(base, "outside");
    mkdirSync(join(outside, "victim"), { recursive: true });
    symlinkSync(outside, join(inst, "tmp", "agents"));
    await expect(
      pruneTmp({ instanceDir: inst, tmpAgents: join(inst, "tmp", "agents"), tmpRuns: join(inst, "tmp", "runs"), keep: { agents: [], runs: [] }, inUse: [] }),
    ).rejects.toThrow();
    expect(existsSync(join(outside, "victim"))).toBe(true);
  });
});

describe.runIf(isLinux)("杀进程树（进程组方式）", () => {
  const K = "rabcdef01";
  const killer = (over: Partial<ConstructorParameters<typeof Killer>[0]> = {}) =>
    new Killer({ procfs, cgroupRoot: "/sys/fs/cgroup", instanceKey: K, scanMarkers: true, ...over });

  it("逃出进程组、父进程已经退出的（setsid）：按环境变量标记找到、杀掉", async () => {
    const m = `${randHex()}:prc_esc`;
    const outFile = join(reaper.tmp(), "pid");
    // 根进程起一个 setsid 的后台进程后自己退出：后台进程换了会话、过继给 1 号进程，进程组、父子关系都找不到它
    const root = reaper.spawnDetached(["/bin/sh", "-c", `setsid /bin/sleep 300 </dev/null >/dev/null 2>&1 & echo $! > ${outFile}`], { PATH: PATH_ENV, [MARKER_ENV]: m });
    await waitFor(() => existsSync(outFile) && readFileSync(outFile, "utf8").trim() !== "");
    const esc = reaper.add(Number(readFileSync(outFile, "utf8").trim()));
    // The shell can exit before its background job even runs setsid. Wait
    // for the final exec so the probe really has to use the inherited marker.
    await waitFor(async () => !alive(root) && (await procfs.cmdline(esc))?.toString().startsWith("/bin/sleep") === true);
    expect(alive(esc)).toBe(true);
    expect((await procfs.stat(esc))?.pgid).toBe(esc);
    const t = { container: `pgid:${root}`, pid: root, startTicks: null, cmdlineHash: "0".repeat(64), marker: m, descendants: [] };
    expect((await killer().probe(t)).alive).toEqual([esc]);
    // 不扫标记就找不到
    expect((await killer({ scanMarkers: false }).probe(t)).alive).toEqual([]);
    expect(await killer().kill(t, Date.now() + 5000)).toBe(true);
    expect(alive(esc)).toBe(false);
  });

  it("清空了环境的：靠记下的后代（pid + 启动时间）找到；启动时间不对的不认", async () => {
    const pid = reaper.spawnDetached(["/usr/bin/env", "-i", "/bin/sleep", "300"]);
    await waitFor(async () => (await procfs.cmdline(pid))?.toString().startsWith("/bin/sleep") === true);
    const st = await procfs.stat(pid);
    const base = { container: null, pid: null, startTicks: null, cmdlineHash: "0".repeat(64), marker: `${randHex()}:p` };
    expect((await killer().probe({ ...base, descendants: [{ pid, startTicks: (st?.startTicks ?? 0) + 1 }] })).alive).toEqual([]);
    const t = { ...base, descendants: [{ pid, startTicks: st?.startTicks ?? 0 }] };
    expect((await killer().probe(t)).alive).toEqual([pid]);
    expect(await killer().kill(t, Date.now() + 5000)).toBe(true);
    expect(alive(pid)).toBe(false);
  });

  it("进程组、根进程：命令行对不上的根进程不认（4.4 的表），组长换了人的进程组不认", async () => {
    const pid = reaper.spawnDetached(["/bin/sleep", "300"]);
    await waitFor(async () => (await procfs.cmdline(pid))?.toString().startsWith("/bin/sleep") === true);
    const st = (await procfs.stat(pid))?.startTicks ?? 0;
    const k = killer({ scanMarkers: false });
    const good = { container: `pgid:${pid}`, pid, startTicks: st, cmdlineHash: cmdlineHash(["/bin/sleep", "300"]), marker: "m", descendants: [] };
    expect(await k.probe(good)).toMatchObject({ root: "match", containerAlive: true, alive: [pid] });
    expect(await k.probe({ ...good, container: null, cmdlineHash: "0".repeat(64) })).toMatchObject({ root: "changed", alive: [] });
    expect(await k.probe({ ...good, startTicks: st + 1 })).toMatchObject({ root: "absent", containerAlive: false, alive: [] });
    // 杀不掉（信号被吞了）：到时限返回 false
    expect(await killer({ scanMarkers: false, signal: () => {} }).kill(good, Date.now() + 200)).toBe(false);
    expect(await k.kill(good, Date.now() + 5000)).toBe(true);
  });

  it("不像本实例的 cgroup 路径不认", () => {
    const k = killer();
    expect(k.cgroupDir(`cgroup:/sys/fs/cgroup/system.slice/opendots-${K}-prc_1.scope`)).not.toBeNull();
    expect(k.cgroupDir("cgroup:/sys/fs/cgroup/system.slice/sshd.service")).toBeNull();
    expect(k.cgroupDir(`cgroup:/tmp/opendots-${K}`)).toBeNull();
  });

  it("boot id 读得到", () => {
    expect(bootId()).toMatch(/^[0-9a-f]{32}$/);
  });
});
