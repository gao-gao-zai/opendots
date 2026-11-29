// SPDX-License-Identifier: GPL-3.0-or-later
// 假 ssh 程序（m7-spec 15.1）：收和真 ssh 一样的参数，连上测试进程的控制通道，把参数、环境变量名报过去；
// 测试那边（FakeRemote）核对完回"跑"或"失败"。跑的话就像 sshd 那样：在临时 home 里用 `sh -c <远端命令>` 起一个
// 新会话（setsid），stdin/stdout 经两条 Lane（relay.ts）接到自己的 stdin/stdout，stderr 原样转。
//
// 退出：远端命令结束（stdout、stderr 都关了）后照它的退出码退出（被信号杀的算 255）。本机关掉 stdin 时远端的 stdin
// 也关（sshd 照样转 EOF）。控制通道收到 disconnect：远端的 stdin 关掉、stdout 不再读，打一行
// "Connection to <别名> closed by remote host." 退出 255，远端进程不管（X3：sshd 会话没了，子进程不会自己死）。
// 本机把假 ssh 杀了也一样：管道一关，远端读到 EOF。
//
// 入口由 FakeRemote 写的小脚本调：main(<config.json 的路径>)。
import { spawn } from "node:child_process";
import { createWriteStream, readFileSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { createInterface } from "node:readline";
import { decodeFrame } from "./frame-util.ts";
import type { FaultCommand, FromFakeSsh, RunDecision, ToFakeSsh } from "./control.ts";
import { Lane, win32Mangled } from "./relay.ts";

interface FakeSshConfig {
  ctlSocket: string;
}

export async function main(configPath: string): Promise<void> {
  const cfg = JSON.parse(readFileSync(configPath, "utf8")) as FakeSshConfig;
  const argv = process.argv.slice(2);
  let sock: Socket;
  try {
    sock = await new Promise<Socket>((resolve, reject) => {
      const s = createConnection(cfg.ctlSocket, () => resolve(s));
      s.once("error", reject);
    });
  } catch (err) {
    process.stderr.write(`fake ssh: 连不上测试进程的控制通道（${err instanceof Error ? err.message : String(err)}）\n`);
    process.exit(255);
  }
  const send = (m: FromFakeSsh): void => {
    if (!sock.destroyed) sock.write(`${JSON.stringify(m)}\n`);
  };
  const lines = createInterface({ input: sock });
  const queue: ToFakeSsh[] = [];
  let waiter: ((m: ToFakeSsh) => void) | null = null;
  let onMessage: ((m: ToFakeSsh) => void) | null = null;
  lines.on("line", (l) => {
    const m = JSON.parse(l) as ToFakeSsh;
    if (onMessage !== null) onMessage(m);
    else if (waiter !== null) {
      const w = waiter;
      waiter = null;
      w(m);
    } else queue.push(m);
  });
  sock.on("error", () => {});

  send({ t: "hello", pid: process.pid, argv, envNames: Object.keys(process.env).sort() });
  const decision = await new Promise<ToFakeSsh>((resolve) => {
    const q = queue.shift();
    if (q !== undefined) resolve(q);
    else waiter = resolve;
  });
  if (decision.t !== "decision") {
    process.stderr.write("fake ssh: 控制通道的第一条不是 decision\n");
    process.exit(255);
  }
  if (decision.action === "fail") {
    process.stderr.write(decision.stderr);
    send({ t: "exit", code: decision.code });
    await flushAndExit(sock, decision.code);
    return;
  }
  run(decision, send, sock, (h) => {
    onMessage = h;
    for (const m of queue.splice(0)) h(m);
  });
}

function run(d: RunDecision, send: (m: FromFakeSsh) => void, sock: Socket, listen: (h: (m: ToFakeSsh) => void) => void): void {
  const child = spawn(d.shell, ["-c", d.command], { cwd: d.cwd, env: d.env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
  child.stdin.on("error", () => {});
  child.stdout.on("error", () => {});
  child.on("error", (err) => {
    process.stderr.write(`fake ssh: 起不了远端的 shell：${err.message}\n`);
  });
  if (child.pid !== undefined) send({ t: "started", childPid: child.pid });

  const out = createWriteStream("", { fd: 1, autoClose: true });
  out.on("error", () => {});
  let exiting = false;

  const inspect = d.framed
    ? (dir: "up" | "down") => (f: { type: number; bytes: Buffer }) => {
        if (dir !== "up") return;
        const json = decodeFrame(f.bytes);
        if (json === undefined) return;
        for (const v of win32Mangled(json, d.home)) send({ t: "violation", text: v });
      }
    : () => undefined;

  const up = new Lane({
    dir: "up",
    source: process.stdin,
    sink: child.stdin,
    framed: d.framed,
    onIntercept: (id, f) => send({ t: "intercepted", id, data: f.bytes.toString("base64") }),
    inspect: inspect("up"),
  });
  // 远端输出之前先打 shell 启动文件的那些东西
  if (d.preamble !== "") out.write(d.preamble);
  const down = new Lane({
    dir: "down",
    source: child.stdout,
    sink: out,
    framed: d.framed,
    onIntercept: (id, f) => send({ t: "intercepted", id, data: f.bytes.toString("base64") }),
    inspect: inspect("down"),
  });
  child.stderr.on("data", (b: Buffer) => process.stderr.write(b));

  const lanes = { up, down };
  const applyFault = (c: FaultCommand): void => lanes[c.dir].apply(c.fault);
  for (const f of d.faults) applyFault(f);

  const finish = (code: number): void => {
    if (exiting) return;
    exiting = true;
    send({ t: "exit", code });
    void flushAndExit(sock, code, out);
  };

  listen((m) => {
    switch (m.t) {
      case "fault":
        applyFault(m.cmd);
        send({ t: "ack", seq: m.seq });
        break;
      case "release":
        up.release(m.id, m.data);
        down.release(m.id, m.data);
        break;
      case "disconnect":
        send({ t: "ack", seq: m.seq });
        up.close();
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
        process.stderr.write(`Connection to ${aliasOf(process.argv)} closed by remote host.\n`);
        finish(255);
        break;
      default:
        break;
    }
  });

  child.on("close", (code, signal) => {
    // stdout 的 Lane 可能还有没写完的
    const done = (): void => finish(signal !== null ? 255 : (code ?? 255));
    if (down.isClosed) done();
    else out.once("close", done);
  });
}

function aliasOf(argv: string[]): string {
  const i = argv.indexOf("--");
  return i >= 0 ? (argv[i + 1] ?? "") : "";
}

async function flushAndExit(sock: Socket, code: number, out?: NodeJS.WritableStream & { closed?: boolean }): Promise<void> {
  const timer = setTimeout(() => process.exit(code), 2000);
  timer.unref();
  await new Promise<void>((r) => sock.end(r));
  if (out !== undefined && out.closed !== true) await new Promise<void>((r) => out.end(r));
  process.stderr.write("", () => process.exit(code));
}
