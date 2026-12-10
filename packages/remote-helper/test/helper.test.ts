// SPDX-License-Identifier: GPL-3.0-or-later
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { hashMachineId, Helper, type HelperFacts, MACHINE_ID_FILES, parseBootId, readMachineIdHash, type ShutdownReason } from "../src/index.ts";
import { type CloseReason, helperHelloSchema, LIMITS, type Mux, RpcClient } from "../src/protocol/index.ts";
import { INSTANCE, localHello, NONCE, tick } from "./fixtures.ts";
import { connectLocal } from "./local-end.ts";

const FACTS: HelperFacts = { helperVersion: "d".repeat(64), bootId: "e".repeat(32), identity: { machineIdHash: "f".repeat(64), uid: 1000 } };

function start(over: Partial<ConstructorParameters<typeof Helper>[0]> = {}) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const logs: string[] = [];
  const shutdowns: ShutdownReason[] = [];
  const helper = new Helper({
    instanceId: INSTANCE,
    nonce: NONCE,
    input: stdin,
    output: stdout,
    log: (l) => logs.push(l),
    facts: async () => FACTS,
    heartbeat: null,
    shutdown: async (r) => {
      shutdowns.push(r);
    },
    ...over,
  });
  const local = connectLocal(stdout, stdin);
  return { helper, local, stdin, stdout, logs, shutdowns };
}

const closeOf = (m: Mux): Promise<CloseReason> => once(m, "close").then(([r]) => r as CloseReason);

describe("助手的运行框架", () => {
  it("先输出握手行，再回 HELLO：身份事实、默认的隔离方式和清理结果", async () => {
    const t = start();
    const got = once(t.local.mux, "hello");
    t.local.mux.sendHello(localHello());
    const [hello] = await got;
    expect(await t.local.discarded).toBe("");
    expect(helperHelloSchema.parse(hello)).toEqual({
      protocol: 1,
      helperVersion: FACTS.helperVersion,
      bootId: FACTS.bootId,
      identity: FACTS.identity,
      isolation: "pgroup",
      forwardPort: null,
      cleanup: { gone: [], stuck: [], unknown: [] },
    });
  });

  it("prepare 的结果放进 HELLO；处理函数能发事件", async () => {
    const t = start({
      prepare: async () => ({ isolation: "systemd-system", forwardPort: 40123, cleanup: { gone: ["prc_1"], stuck: [], unknown: ["prc_2"] } }),
      handlers: ({ emit }) => ({
        "proc.list": async () => {
          emit({ event: "proc.exited", processId: "prc_3" });
          return { processes: [] };
        },
      }),
    });
    const got = once(t.local.mux, "hello");
    t.local.mux.sendHello(localHello());
    const [hello] = await got;
    expect(hello).toMatchObject({ isolation: "systemd-system", forwardPort: 40123, cleanup: { gone: ["prc_1"], unknown: ["prc_2"] } });
    const evt = once(t.local.mux, "evt");
    const rpc = new RpcClient(t.local.mux);
    await expect(rpc.request("proc.list", {})).resolves.toEqual({ processes: [] });
    expect((await evt)[0]).toEqual({ event: "proc.exited", processId: "prc_3" });
    await expect(rpc.request("facts.refresh", {})).rejects.toMatchObject({ code: "unsupported_op" });
  });

  it("HELLO 里的实例编号和启动参数不一样：断开，调 shutdown", async () => {
    const t = start();
    const c = closeOf(t.helper.mux);
    t.local.mux.sendHello(localHello({ instanceId: "1".repeat(32) }));
    expect(await c).toMatchObject({ kind: "protocol" });
    expect(await t.helper.done).toMatchObject({ kind: "protocol" });
    expect(t.shutdowns).toHaveLength(1);
  });

  it("HELLO 里的限额和内置的不一样：断开", async () => {
    const t = start();
    const c = closeOf(t.helper.mux);
    t.local.mux.sendHello(localHello({ limits: { ...LIMITS, initialWindow: 1 } }));
    expect(await c).toMatchObject({ kind: "protocol", message: expect.stringMatching(/限额/) });
  });

  it("读身份事实失败：握手失败，断开", async () => {
    const t = start({
      facts: async () => {
        throw new Error("读不到 /etc/machine-id");
      },
    });
    t.local.mux.sendHello(localHello());
    await t.helper.done;
    expect(t.logs.join("\n")).toMatch(/握手失败：读不到/);
  });

  it("stdin EOF：断开，shutdown 收到 eof", async () => {
    const t = start();
    const got = once(t.local.mux, "hello");
    t.local.mux.sendHello(localHello());
    await got;
    t.stdin.end();
    expect(await t.helper.done).toEqual({ kind: "eof" });
    expect(t.shutdowns).toEqual([{ kind: "eof" }]);
  });

  it("收到信号：shutdown 收到 signal", async () => {
    const t = start();
    t.helper.stop("SIGTERM");
    expect(await t.helper.done).toEqual({ kind: "signal", signal: "SIGTERM" });
  });

  it("实例编号、随机数不合格：构造时就拒绝", () => {
    expect(() => start({ instanceId: "../x" })).toThrow(/实例编号/);
    expect(() => start({ nonce: "x y" })).toThrow(/随机数/);
  });
});

describe("身份事实的解析", () => {
  it("boot id 去掉连字符、转小写", () => {
    expect(parseBootId("0123ABCD-0123-abcd-0123-abcd0123abcd\n")).toBe("0123abcd0123abcd0123abcd0123abcd");
    expect(() => parseBootId("nope")).toThrow();
  });
  it("machine-id 取 sha256，空的拒绝", () => {
    expect(hashMachineId("abc\n")).toMatch(/^[0-9a-f]{64}$/);
    expect(hashMachineId("abc\n")).toBe(hashMachineId("abc"));
    expect(() => hashMachineId("\n")).toThrow();
    // 和探测脚本一样按字节删掉空格、制表符、回车、换行、NUL
    expect(hashMachineId(" a\tb\r\nc\u0000\n")).toBe(hashMachineId("abc"));
  });
  it("machine-id：空文件、读不了的跳过，换下一个；都没有时报错", async () => {
    const files: Record<string, string> = { "/etc/machine-id": "\n", "/var/lib/dbus/machine-id": "abc\n" };
    const read = async (p: string) => {
      const v = files[p];
      if (v === undefined) throw new Error("ENOENT");
      return Buffer.from(v);
    };
    expect(await readMachineIdHash(MACHINE_ID_FILES, read)).toBe(hashMachineId("abc"));
    expect(await readMachineIdHash(["/nope", "/var/lib/dbus/machine-id"], read)).toBe(hashMachineId("abc"));
    await expect(readMachineIdHash(["/etc/machine-id", "/nope"], read)).rejects.toThrow(/machine-id/);
  });
});

describe("助手进程（从源码跑）", () => {
  it("输出握手行、回 HELLO，stdin 关掉后退出码 0", async () => {
    const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));
    const root = mkdtempSync(join(tmpdir(), "odr-helper-src-"));
    const child = spawn(process.execPath, [main, INSTANCE, NONCE, root], { stdio: ["pipe", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (b: Buffer) => (stderr += b.toString()));
    try {
      if (process.platform === "win32") {
        // The remote helper only accepts canonical POSIX roots and Linux facts.
        // Check its rejection instead of waiting for a HELLO it cannot send.
        expect((await once(child, "close"))[0]).toBe(2);
        expect(stderr).toContain("助手不在 <根>/bin/<助手版本>/ 下面，也没给根目录");
        return;
      }
      const local = connectLocal(child.stdout, child.stdin);
      const got = once(local.mux, "hello");
      local.mux.sendHello(localHello());
      const [hello] = await got;
      const h = helperHelloSchema.parse(hello);
      expect(h.identity.uid).toBe(process.getuid?.());
      local.mux.sendPing();
      await once(local.mux, "pong");
      const exited = once(child, "exit");
      child.stdin.end();
      const [code] = await exited;
      expect(code).toBe(0);
      expect(stderr).toMatch(/结束：eof/);
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
      await tick(1);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("参数不对：退出码 2", async () => {
    const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));
    const child = spawn(process.execPath, [main, "not-hex", NONCE], { stdio: ["pipe", "pipe", "pipe"] });
    const [code] = await once(child, "exit");
    expect(code).toBe(2);
  });
});
