// SPDX-License-Identifier: GPL-3.0-or-later
// 助手进程本身（从源码跑 main.ts）：被 SIGKILL 后下次连上清掉留下的（4.4）；老助手还在时新助手拿锁、老助手收尾（4.4 第 1 步、4.3）。
// 隔离方式按这台机器自动探测（root 上是系统 systemd 的 scope，否则多半是进程组）。只在 Linux 上跑。
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { instanceLayout } from "../src/proc/layout.ts";
import { helperHelloSchema, RpcClient } from "../src/protocol/index.ts";
import { localHello, NONCE } from "./fixtures.ts";
import { connectLocal } from "./local-end.ts";
import { alive, isLinux, PATH_ENV, procId, randHex, Reaper, spawnRemote, waitFor } from "./proc-fixtures.ts";

const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));
// 起真进程、机器很忙时慢
vi.setConfig({ testTimeout: 90_000 });
const reaper = new Reaper();
const helpers: ChildProcess[] = [];
afterEach(() => {
  for (const h of helpers.splice(0)) if (h.exitCode === null && h.signalCode === null) h.kill("SIGKILL");
  reaper.cleanup();
});

async function startHelper(root: string, instanceId: string) {
  const child = spawn(process.execPath, [MAIN, instanceId, NONCE, root], { stdio: ["pipe", "pipe", "pipe"] });
  helpers.push(child);
  let stderr = "";
  child.stderr.on("data", (b: Buffer) => (stderr += b.toString()));
  const local = connectLocal(child.stdout, child.stdin);
  const got = once(local.mux, "hello");
  local.mux.sendHello(localHello({ instanceId }));
  const hello = helperHelloSchema.parse((await got)[0]);
  return { child, local, hello, rpc: new RpcClient(local.mux), stderr: () => stderr };
}

const escScript = "setsid sleep 300 </dev/null >/dev/null 2>&1 & echo $!; exec sleep 300";

describe.runIf(isLinux)("助手进程", () => {
  it("助手被 SIGKILL：进程留着；下次连上的助手杀掉它们（连逃出进程组的），报没了", async () => {
    const root = reaper.tmp("odr-e2e-");
    const instanceId = randHex();
    const h1 = await startHelper(root, instanceId);
    const id = procId();
    const p = await spawnRemote(h1.rpc, h1.local.mux, { processId: id, kind: "agent", command: "sh", args: ["-c", escScript], env: { PATH: PATH_ENV }, cwd: "/", scratch: null });
    await waitFor(() => /^\d+\n$/.test(p.stdout()));
    const esc = reaper.add(Number(p.stdout().trim()));
    reaper.add(p.result.pid);
    h1.child.kill("SIGKILL");
    await once(h1.child, "exit");
    await new Promise((r) => setTimeout(r, 100));
    expect(alive(esc)).toBe(true);
    expect(alive(p.result.pid)).toBe(true);

    const h2 = await startHelper(root, instanceId);
    expect(h2.hello.cleanup).toEqual({ gone: [id], stuck: [], unknown: [] });
    expect(alive(esc)).toBe(false);
    expect(alive(p.result.pid)).toBe(false);
    h2.child.stdin.end();
    expect((await once(h2.child, "exit"))[0]).toBe(0);
  });

  it("老助手还在（半开的连接）：新助手发 SIGTERM，老助手收尾杀掉自己的进程、放锁，新助手拿到锁并报没了", async () => {
    const root = reaper.tmp("odr-e2e-");
    const instanceId = randHex();
    const h1 = await startHelper(root, instanceId);
    const id = procId();
    const p = await spawnRemote(h1.rpc, h1.local.mux, { processId: id, kind: "agent", command: "sh", args: ["-c", escScript], env: { PATH: PATH_ENV }, cwd: "/", scratch: null });
    await waitFor(() => /^\d+\n$/.test(p.stdout()));
    const esc = reaper.add(Number(p.stdout().trim()));
    const h1exit = once(h1.child, "exit");

    const h2 = await startHelper(root, instanceId);
    expect((await h1exit)[0]).toBe(0);
    expect(h1.stderr()).toMatch(/结束：signal/);
    expect(h2.hello.cleanup).toEqual({ gone: [id], stuck: [], unknown: [] });
    expect(alive(esc)).toBe(false);
    expect(existsSync(instanceLayout(root, instanceId).lockFile)).toBe(true);
    h2.child.stdin.end();
    await once(h2.child, "exit");
    expect(existsSync(instanceLayout(root, instanceId).lockFile)).toBe(false);
    expect(existsSync(join(root, "clients", instanceId, "instance.json"))).toBe(true);
  });
});
