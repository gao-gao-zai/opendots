// SPDX-License-Identifier: GPL-3.0-or-later
// main.ts 的循环（runtime/service-loop.ts）：关闭信号、同进程重启（带不带主密钥、afterStop）、启动失败、第 6 步在后台失败，
// 启动途中来的关闭信号打断启动（m6-spec 4.5）。
import { describe, expect, it } from "vitest";
import type { RestartRequest } from "../app.ts";
import { runServiceLoop, type LoopRound, type LoopService } from "./service-loop.ts";

/**
 * 假的服务：startLocked() 记 "start n"（第 1～4 步），unlock() 记 "unlock n"（第 6 步）。
 * 照 app.ts 的样子：stop() 同步地要第 6 步停下（quiesce），等它停下再返回；被打断的 unlock() 不 reject。
 */
class FakeService implements LoopService {
  readonly log: string[];
  readonly round: LoopRound;
  started = false;
  stopped = 0;
  startError: unknown = null;
  unlockError: unknown = null;
  stopError: unknown = null;
  /** 给了就让第 1～4 步等它（做到一半）。 */
  lockedStage: Promise<void> | null = null;
  /** 第 6 步一直做下去，直到 stop() 要它停（在检查点停下，记 "unlock stopped n"）。 */
  hangUnlock = false;
  /** 口令模式下锁着：循环不该调 unlock()。 */
  held = false;
  readonly gateControl = { isHeld: () => this.held };
  private quiesce!: () => void;
  private readonly quiesced = new Promise<void>((r) => (this.quiesce = r));
  private unlocking: Promise<void> | null = null;
  resolveRestart!: (r: RestartRequest) => void;
  readonly restartRequested = new Promise<RestartRequest>((r) => (this.resolveRestart = r));
  resolveOpen!: () => void;
  rejectOpen!: (e: unknown) => void;
  private readonly opened = new Promise<void>((res, rej) => {
    this.resolveOpen = res;
    this.rejectOpen = rej;
  });
  constructor(round: LoopRound, log: string[]) {
    this.round = round;
    this.log = log;
    this.opened.catch(() => {});
  }
  async startLocked(): Promise<void> {
    this.log.push(`start ${this.round.round}`);
    if (this.lockedStage) await this.lockedStage;
    if (this.startError) throw this.startError;
    if (this.held) this.started = true;
  }
  unlock(): Promise<void> {
    this.unlocking = (async () => {
      this.log.push(`unlock ${this.round.round}`);
      if (this.hangUnlock) {
        await this.quiesced;
        this.log.push(`unlock stopped ${this.round.round}`);
        return;
      }
      if (this.unlockError) throw this.unlockError;
      this.started = true;
    })();
    return this.unlocking;
  }
  async stop(): Promise<void> {
    this.stopped += 1;
    this.log.push(`stop ${this.round.round}`);
    this.quiesce();
    if (this.unlocking) await this.unlocking.catch(() => {});
    if (this.stopError) throw this.stopError;
  }
  whenOpen(): Promise<void> {
    return this.opened;
  }
}

function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

/** 等到第 n 个服务建好并启动。 */
async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 1000 && !cond(); i++) await new Promise((r) => setImmediate(r));
  if (!cond()) throw new Error("等不到");
}

describe("runServiceLoop", () => {
  it("关闭信号：关掉服务，返回", async () => {
    const log: string[] = [];
    const services: FakeService[] = [];
    const shutdown = deferred<string>();
    const done = runServiceLoop<FakeService>({
      initial: { dataDir: "/a", masterKeyFile: "/k/a" },
      masterKeyFileFor: (d) => `/k${d}`,
      shutdown: shutdown.promise,
      create: (round) => {
        const s = new FakeService(round, log);
        services.push(s);
        return s;
      },
      onStarted: (s) => log.push(`started ${s.round.round}`),
    });
    await until(() => log.includes("started 0"));
    shutdown.resolve("SIGTERM");
    expect(await done).toEqual({ kind: "shutdown", signal: "SIGTERM" });
    expect(log).toEqual(["start 0", "unlock 0", "started 0", "stop 0"]);
  });

  it("同进程重启：旧服务关掉、afterStop 做完，再用新目录和交过来的主密钥建下一轮；没给主密钥文件时按目录算", async () => {
    const log: string[] = [];
    const services: FakeService[] = [];
    const shutdown = deferred<string>();
    const done = runServiceLoop<FakeService>({
      initial: { dataDir: "/a", masterKeyFile: "/k/a" },
      masterKeyFileFor: (d) => `/k${d}`,
      shutdown: shutdown.promise,
      create: (round) => {
        const s = new FakeService(round, log);
        services.push(s);
        return s;
      },
      onStarted: (s) => log.push(`started ${s.round.round}`),
      onRestart: (r) => log.push(`restart ${r.reason}`),
    });
    await until(() => log.includes("started 0"));
    const key = Buffer.alloc(32, 7);
    services[0]!.resolveRestart({
      dataDir: "/b",
      masterKeyFile: null,
      unlockedKey: key,
      reason: "data_dir_move",
      afterStop: async () => {
        log.push("afterStop");
      },
    });
    await until(() => log.includes("started 1"));
    const r1 = services[1]!.round;
    expect(r1).toEqual({ round: 1, dataDir: "/b", masterKeyFile: "/k/b", unlockedKey: key, reason: "data_dir_move" });
    expect(log).toEqual(["start 0", "unlock 0", "started 0", "stop 0", "afterStop", "restart data_dir_move", "start 1", "unlock 1", "started 1"]);
    // 第二次重启：给了主密钥文件就用给的
    services[1]!.resolveRestart({ dataDir: "/b", masterKeyFile: "/custom.key", unlockedKey: null, reason: "again" });
    await until(() => services.length === 3 && services[2]!.started);
    expect(services[2]!.round.masterKeyFile).toBe("/custom.key");
    shutdown.resolve("SIGINT");
    await done;
    expect(services.map((s) => s.stopped)).toEqual([1, 1, 1]);
  });

  it("重启的空档里（关旧服务、做 afterStop 的时候）来了关闭信号：不开下一轮，直接返回 shutdown；交过来的主密钥清零", async () => {
    for (const during of ["stop", "afterStop"] as const) {
      const log: string[] = [];
      const services: FakeService[] = [];
      const shutdown = deferred<string>();
      const restarts: string[] = [];
      const done = runServiceLoop<FakeService>({
        initial: { dataDir: "/a", masterKeyFile: "/k/a" },
        masterKeyFileFor: (d) => `/k${d}`,
        shutdown: shutdown.promise,
        create: (round) => {
          const s = new FakeService(round, log);
          services.push(s);
          return s;
        },
        onStarted: (s) => log.push(`started ${s.round.round}`),
        onRestart: (r) => restarts.push(r.reason),
      });
      await until(() => log.includes("started 0"));
      const s0 = services[0]!;
      if (during === "stop") {
        // 旧服务关到一半，托盘发了 shutdown
        const stop = s0.stop.bind(s0);
        s0.stop = async () => {
          shutdown.resolve("tray");
          await stop();
        };
      }
      const key = Buffer.alloc(32, 7);
      s0.resolveRestart({
        dataDir: "/b",
        masterKeyFile: null,
        unlockedKey: key,
        reason: "data_dir_move",
        afterStop: async () => {
          log.push("afterStop");
          if (during === "afterStop") shutdown.resolve("tray");
        },
      });
      expect(await done, during).toEqual({ kind: "shutdown", signal: "tray" });
      expect(services, during).toHaveLength(1);
      expect(log, during).toEqual(["start 0", "unlock 0", "started 0", "stop 0", "afterStop"]);
      expect(restarts, during).toEqual([]);
      expect(key.every((b) => b === 0), during).toBe(true);
      expect(s0.stopped, during).toBe(1);
    }
  });

  it("afterStop 出错：交给 onAfterStopError，照样重启", async () => {
    const log: string[] = [];
    const services: FakeService[] = [];
    const shutdown = deferred<string>();
    const errors: unknown[] = [];
    const done = runServiceLoop<FakeService>({
      initial: { dataDir: "/a", masterKeyFile: "/k/a" },
      masterKeyFileFor: (d) => `/k${d}`,
      shutdown: shutdown.promise,
      create: (round) => {
        const s = new FakeService(round, log);
        services.push(s);
        return s;
      },
      onAfterStopError: (e) => errors.push(e),
    });
    await until(() => services[0]?.started === true);
    services[0]!.resolveRestart({
      dataDir: "/a",
      masterKeyFile: "/k/a",
      unlockedKey: null,
      reason: "x",
      afterStop: async () => {
        throw new Error("复制日志失败");
      },
    });
    await until(() => services[1]?.started === true);
    expect(errors).toHaveLength(1);
    shutdown.resolve("SIGINT");
    await done;
  });

  it("旧服务没关干净：交过来的主密钥清零，循环抛错", async () => {
    const log: string[] = [];
    const services: FakeService[] = [];
    const done = runServiceLoop<FakeService>({
      initial: { dataDir: "/a", masterKeyFile: "/k/a" },
      masterKeyFileFor: (d) => `/k${d}`,
      shutdown: new Promise(() => {}),
      create: (round) => {
        const s = new FakeService(round, log);
        s.stopError = new Error("关不掉");
        services.push(s);
        return s;
      },
    });
    await until(() => services[0]?.started === true);
    const key = Buffer.alloc(32, 9);
    services[0]!.resolveRestart({ dataDir: "/b", masterKeyFile: null, unlockedKey: key, reason: "x" });
    await expect(done).rejects.toThrow("关不掉");
    expect(key.every((b) => b === 0)).toBe(true);
    expect(services).toHaveLength(1);
  });

  it("下一轮的服务没建起来（create 抛错，比如拿不到实例锁）：交过来的主密钥清零，循环抛错", async () => {
    const log: string[] = [];
    const services: FakeService[] = [];
    const done = runServiceLoop<FakeService>({
      initial: { dataDir: "/a", masterKeyFile: "/k/a" },
      masterKeyFileFor: (d) => `/k${d}`,
      shutdown: new Promise(() => {}),
      create: (round) => {
        if (round.round === 1) throw new Error("实例锁被占用");
        const s = new FakeService(round, log);
        services.push(s);
        return s;
      },
    });
    await until(() => services[0]?.started === true);
    const key = Buffer.alloc(32, 9);
    services[0]!.resolveRestart({ dataDir: "/b", masterKeyFile: null, unlockedKey: key, reason: "x" });
    await expect(done).rejects.toThrow("实例锁被占用");
    expect(key.every((b) => b === 0)).toBe(true);
  });

  it("下一轮 start() 失败：关掉以后交过来的主密钥也清零", async () => {
    const log: string[] = [];
    const services: FakeService[] = [];
    const done = runServiceLoop<FakeService>({
      initial: { dataDir: "/a", masterKeyFile: "/k/a" },
      masterKeyFileFor: (d) => `/k${d}`,
      shutdown: new Promise(() => {}),
      create: (round) => {
        const s = new FakeService(round, log);
        if (round.round === 1) s.startError = new Error("自检没通过");
        services.push(s);
        return s;
      },
    });
    await until(() => services[0]?.started === true);
    const key = Buffer.alloc(32, 9);
    services[0]!.resolveRestart({ dataDir: "/b", masterKeyFile: null, unlockedKey: key, reason: "x" });
    await expect(done).rejects.toThrow("自检没通过");
    expect(services[1]!.round.unlockedKey).toBe(key);
    expect(key.every((b) => b === 0)).toBe(true);
  });

  it("start() 失败：先 onStartFailed、再尽量关掉，抛出去", async () => {
    const log: string[] = [];
    const boom = new Error("自检没通过");
    const done = runServiceLoop<FakeService>({
      initial: { dataDir: "/a", masterKeyFile: "/k/a" },
      masterKeyFileFor: (d) => `/k${d}`,
      shutdown: new Promise(() => {}),
      create: (round) => {
        const s = new FakeService(round, log);
        s.startError = boom;
        return s;
      },
      onStartFailed: (_s, e) => log.push(`failed ${(e as Error).message}`),
    });
    await expect(done).rejects.toBe(boom);
    expect(log).toEqual(["start 0", "failed 自检没通过", "stop 0"]);
  });

  it("第 6 步在后台失败（解锁之后）：同样先 onStartFailed、再关掉，抛出去", async () => {
    const log: string[] = [];
    const services: FakeService[] = [];
    const done = runServiceLoop<FakeService>({
      initial: { dataDir: "/a", masterKeyFile: "/k/a" },
      masterKeyFileFor: (d) => `/k${d}`,
      shutdown: new Promise(() => {}),
      create: (round) => {
        const s = new FakeService(round, log);
        services.push(s);
        return s;
      },
      onStartFailed: (_s, e) => log.push(`failed ${(e as Error).message}`),
    });
    await until(() => services[0]?.started === true);
    services[0]!.rejectOpen(new Error("MCP 起不来"));
    await expect(done).rejects.toThrow("MCP 起不来");
    expect(log).toEqual(["start 0", "unlock 0", "failed MCP 起不来", "stop 0"]);
  });

  it("第 6 步失败（unlock() reject）：同样先 onStartFailed、再关掉，抛出去；不调 onStarted", async () => {
    const log: string[] = [];
    const boom = new Error("MCP 起不来");
    const done = runServiceLoop<FakeService>({
      initial: { dataDir: "/a", masterKeyFile: "/k/a" },
      masterKeyFileFor: (d) => `/k${d}`,
      shutdown: new Promise(() => {}),
      create: (round) => {
        const s = new FakeService(round, log);
        s.unlockError = boom;
        return s;
      },
      onStarted: () => log.push("started"),
      onStartFailed: (_s, e) => log.push(`failed ${(e as Error).message}`),
    });
    await expect(done).rejects.toBe(boom);
    expect(log).toEqual(["start 0", "unlock 0", "failed MCP 起不来", "stop 0"]);
  });

  describe("启动途中来的关闭信号打断启动（m6-spec 4.5）", () => {
    function loop(o: { shutdown: Promise<string>; tweak?: (s: FakeService) => void; shutdownRequested?: () => string | null }) {
      const log: string[] = [];
      const services: FakeService[] = [];
      const done = runServiceLoop<FakeService>({
        initial: { dataDir: "/a", masterKeyFile: "/k/a" },
        masterKeyFileFor: (d) => `/k${d}`,
        shutdown: o.shutdown,
        ...(o.shutdownRequested ? { shutdownRequested: o.shutdownRequested } : {}),
        create: (round) => {
          const s = new FakeService(round, log);
          o.tweak?.(s);
          services.push(s);
          return s;
        },
        onStarted: (s) => log.push(`started ${s.round.round}`),
        // stop() 已经开始了（关口已经是 quiesced）、还没关完
        onInterrupted: (s, r, signal) => log.push(`interrupted ${r.round} ${signal} stopped=${s.stopped}`),
        onStartFailed: (_s, e) => log.push(`failed ${String(e)}`),
      });
      return { log, services, done };
    }

    it("第 6 步做到一半：stop() 要它在检查点停下，等它停下、服务关完再返回；不调 onStarted", async () => {
      const shutdown = deferred<string>();
      const { log, done } = loop({ shutdown: shutdown.promise, tweak: (s) => (s.hangUnlock = true) });
      await until(() => log.includes("unlock 0"));
      shutdown.resolve("tray");
      expect(await done).toEqual({ kind: "shutdown", signal: "tray" });
      expect(log).toEqual(["start 0", "unlock 0", "stop 0", "interrupted 0 tray stopped=1", "unlock stopped 0"]);
    });

    it("第 1～4 步做到一半：不打断（不在半截调 stop()），做完再关，不做第 6 步", async () => {
      const shutdown = deferred<string>();
      const locked = deferred<void>();
      const { log, done } = loop({ shutdown: shutdown.promise, tweak: (s) => (s.lockedStage = locked.promise) });
      await until(() => log.includes("start 0"));
      shutdown.resolve("eof");
      for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
      expect(log).toEqual(["start 0"]);
      locked.resolve();
      expect(await done).toEqual({ kind: "shutdown", signal: "eof" });
      expect(log).toEqual(["start 0", "stop 0", "interrupted 0 eof stopped=1"]);
    });

    it("建服务之前就要关了（shutdownRequested 同步可查，shutdown 已经 resolve、then 还没轮到）：不建，直接返回", async () => {
      const { log, services, done } = loop({ shutdown: Promise.resolve("tray"), shutdownRequested: () => "tray" });
      expect(await done).toEqual({ kind: "shutdown", signal: "tray" });
      expect(services).toEqual([]);
      expect(log).toEqual([]);
    });

    it("不给 shutdownRequested 时：第一轮照样建，第 1～4 步做完就看到了，不做第 6 步", async () => {
      const { log, done } = loop({ shutdown: Promise.resolve("SIGHUP") });
      expect(await done).toEqual({ kind: "shutdown", signal: "SIGHUP" });
      expect(log).toEqual(["start 0", "stop 0", "interrupted 0 SIGHUP stopped=1"]);
    });

    it("口令模式下锁着：不做第 6 步，照样 onStarted；之后来的关闭信号照常关", async () => {
      const shutdown = deferred<string>();
      const { log, done } = loop({ shutdown: shutdown.promise, tweak: (s) => (s.held = true) });
      await until(() => log.includes("started 0"));
      shutdown.resolve("tray");
      expect(await done).toEqual({ kind: "shutdown", signal: "tray" });
      expect(log).toEqual(["start 0", "started 0", "stop 0"]);
    });

    it("同进程重启以后的那一轮也一样：第 6 步做到一半来了关闭信号，打断，onInterrupted 拿到这一轮", async () => {
      const shutdown = deferred<string>();
      const { log, services, done } = loop({ shutdown: shutdown.promise, tweak: (s) => (s.hangUnlock = s.round.round === 1) });
      await until(() => log.includes("started 0"));
      services[0]!.resolveRestart({ dataDir: "/b", masterKeyFile: null, unlockedKey: null, reason: "data_dir_move" });
      await until(() => log.includes("unlock 1"));
      shutdown.resolve("tray");
      expect(await done).toEqual({ kind: "shutdown", signal: "tray" });
      expect(log).toEqual(["start 0", "unlock 0", "started 0", "stop 0", "start 1", "unlock 1", "stop 1", "interrupted 1 tray stopped=1", "unlock stopped 1"]);
    });
  });
});
