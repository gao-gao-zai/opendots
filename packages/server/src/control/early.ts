// SPDX-License-Identifier: GPL-3.0-or-later
// 控制通道最先建好的那一段（m6-spec 4.5）：main.ts 第一个 import 它，在 main.ts 的模块顶层定数据目录（会打 console）之前跑。
// 带 --control-stdio 时：先把 console 改走 stderr、建好协议的写出（stdout 只走协议，一行一个 JSON），立刻发服务的 hello，
// 然后 main.ts 才往下定数据目录；不带时什么都不做，终端里的行为和现在完全一样（不变量 12）。
//
// 这个文件只能引用 ../version.ts（运行时）：它要比其他模块（含 zod、contracts）的顶层代码先跑。
// 协议的类型可以 `import type`（类型擦除后不留引用），比如 contracts 的 ServiceMessage。
// 所以这里不用 contracts 的 encodeControlLine（它就是 JSON.stringify）、CONTROL_PROTOCOL_VERSION（写成字面量，单测核对）。
//
// 读 stdin、分发、state 在 control/channel.ts、control/state.ts（它们可以引用 contracts），main.ts 拿这里的 earlyControl 去建。
import type { ServiceMessage } from "@opendots/contracts";
import { VERSION } from "../version.ts";

/** 托盘启动服务时带的参数（m6-spec 4.5）。 */
export const CONTROL_STDIO_FLAG = "--control-stdio";

/** 协议版本（hello 的 v）。这里不能运行时引用 contracts，写成字面量；early.test.ts 核对它等于 CONTROL_PROTOCOL_VERSION。 */
export const EARLY_PROTOCOL_VERSION = 1;

/** 等 stdout 送达最多等多久（毫秒）：托盘不读了、管道满着时不至于永远退不出去（托盘 30 秒后会强杀，第 5.2 节）。 */
export const FLUSH_TIMEOUT_MS = 5_000;

/** early.ts 用到的那部分 stdout、stderr（测试换成假的）。 */
export interface EarlyStream {
  write(chunk: string, cb?: (err?: Error | null) => void): boolean;
  on(event: "error", listener: (err: Error) => void): unknown;
}

/** early.ts 改写的那部分 console（测试换成假的）。 */
export type EarlyConsole = Record<(typeof TO_STDERR)[number] | "error", (...args: unknown[]) => void>;

/** early.ts 用到的那部分 process（测试换成假的）。 */
export interface EarlyProcess {
  argv: readonly string[];
  pid: number;
  version: string;
  stdout: EarlyStream;
  stderr: EarlyStream;
}

/** 控制通道的写出这一半：main.ts、control/channel.ts 用它发消息。 */
export interface EarlyControl {
  /** 发一条（编成一行 JSON 加 "\n"）。stdout 没了以后丢掉。 */
  send(msg: ServiceMessage): void;
  /** 已经写出去的都送达了（或者 stdout 没了、等了 FLUSH_TIMEOUT_MS）才 resolve：发完 fatal、bye 等它再 process.exit。 */
  flush(): Promise<void>;
  /** stdout 没了（EPIPE 之类）：托盘已经不在了。 */
  readonly outputClosed: boolean;
  /** stdout 没了时调用一次（已经没了就马上调用）：main.ts 照 stdin 读到结束处理（正常关闭）。 */
  onOutputClosed(fn: () => void): void;
}

/** 改走 stderr 的 console 方法：照 claude-runner 的 main.ts:11-14（log、info、debug、warn），加上别的往 stdout 写的几个。 */
const TO_STDERR = ["log", "info", "debug", "warn", "dir", "dirxml", "table", "count", "timeLog", "timeEnd", "group", "groupCollapsed"] as const;

/**
 * 看参数里有没有 --control-stdio：没有就返回 null，什么都不动；有就把 console 改走 stderr、吞掉 stderr 的写错误
 * （托盘没了时 stderr 也写不进去，不能因此崩掉），建好写出（吞掉 EPIPE，照 EOF 关闭），立刻发 hello。
 */
export function setupEarlyControl(proc: EarlyProcess, con: EarlyConsole): EarlyControl | null {
  if (!proc.argv.includes(CONTROL_STDIO_FLAG)) return null;
  // console.error 本来就写 stderr，格式和 console.log 一样（util.format）；全局 console 的方法已经绑好了 this
  const toStderr = con.error.bind(con);
  for (const k of TO_STDERR) con[k] = toStderr;
  proc.stderr.on("error", () => {});

  let closed = false;
  const closedFns: (() => void)[] = [];
  const markClosed = (): void => {
    if (closed) return;
    closed = true;
    for (const fn of closedFns.splice(0)) {
      try {
        fn();
      } catch {
        // 收尾的回调出错不影响别的
      }
    }
  };
  proc.stdout.on("error", markClosed);

  const control: EarlyControl = {
    send(msg) {
      if (closed) return;
      try {
        proc.stdout.write(`${JSON.stringify(msg)}\n`, (err) => {
          if (err) markClosed();
        });
      } catch {
        markClosed();
      }
    },
    flush() {
      return new Promise<void>((resolve) => {
        if (closed) return resolve();
        const timer = setTimeout(resolve, FLUSH_TIMEOUT_MS);
        (timer as { unref?: () => void }).unref?.();
        const done = (): void => {
          clearTimeout(timer);
          resolve();
        };
        // 写一个空串：回调在它前面的都写出去（或者出错）以后才调
        try {
          proc.stdout.write("", done);
        } catch {
          done();
        }
        closedFns.push(done);
      });
    },
    get outputClosed() {
      return closed;
    },
    onOutputClosed(fn) {
      if (closed) fn();
      else closedFns.push(fn);
    },
  };
  control.send({ t: "hello", v: EARLY_PROTOCOL_VERSION, version: VERSION, pid: proc.pid, node: proc.version });
  return control;
}

/** 控制通道的写出（带 --control-stdio 时）；不带时为 null，照终端的做法走。 */
export const earlyControl: EarlyControl | null = setupEarlyControl(process, console as unknown as EarlyConsole);
