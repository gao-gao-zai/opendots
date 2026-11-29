// SPDX-License-Identifier: GPL-3.0-or-later
// 假 ssh 和测试进程之间的控制通道（unix socket，一行一条 JSON）。
// 假 ssh 起来先发 hello（参数、环境变量名），测试这边（FakeRemote）核对后回 decision：
// 跑（远端命令、环境、工作目录、一开始就装上的故障）或者失败（退出码、stderr）。
// 之后测试这边随时能发故障命令，假 ssh 每条回 ack。

/** 方向：up = 本机 → 服务器（ssh 的 stdin），down = 服务器 → 本机（ssh 的 stdout）。 */
export type Dir = "up" | "down";

export type FaultSpec =
  /** 丢掉接下来的 n 个字节。 */
  | { kind: "drop"; bytes: number }
  /** 卡住不动：后面的字节先扣着（扣多了就不再读，把对方拖住）。 */
  | { kind: "stall" }
  /** 放开卡住的；discard 为真时扣着的全扔掉。 */
  | { kind: "resume"; discard?: boolean }
  /** 半关：up 关掉远端的 stdin（助手读到 EOF），down 关掉 ssh 的 stdout（本机读到 EOF），进程都还活着。 */
  | { kind: "halfClose" }
  /** 插一段原始字节（在帧和帧之间插；还没到帧的阶段就直接插）。data 是 base64。 */
  | { kind: "inject"; data: string }
  /** 从现在起第 offset 个字节和 xor 异或。 */
  | { kind: "corrupt"; offset: number; xor: number }
  /** 扣下下一个（这种类型的）帧交给测试处理，测试回 release 换成别的字节或扔掉。 */
  | { kind: "intercept"; id: string; frameType: string | null };

export interface FaultCommand {
  dir: Dir;
  fault: FaultSpec;
}

export type RunDecision = {
  t: "decision";
  action: "run";
  /** 远端命令（交给 sh -c）。 */
  command: string;
  shell: string;
  cwd: string;
  env: Record<string, string>;
  /** 远端命令的输出之前先往 stdout 打的东西（shell 启动文件的输出）。 */
  preamble: string;
  /** 主连接（run.sh）：两个方向都按"第一行 + 帧"拆，能按帧扣、能查 win32 路径。别的只按字节。 */
  framed: boolean;
  /** 服务器的 home：查被本机 win32 path 处理过的服务器路径用。 */
  home: string;
  faults: FaultCommand[];
};

export type FailDecision = { t: "decision"; action: "fail"; code: number; stderr: string };

export type ToFakeSsh =
  | RunDecision
  | FailDecision
  | { t: "fault"; seq: number; cmd: FaultCommand }
  | { t: "release"; id: string; data: string | null }
  /** 链路断了：远端的 stdin 关掉、stdout 不再读，ssh 打 "closed by remote host" 退出 255，远端进程照旧活着（X3）。 */
  | { t: "disconnect"; seq: number };

export type FromFakeSsh =
  | { t: "hello"; pid: number; argv: string[]; envNames: string[] }
  | { t: "started"; childPid: number }
  | { t: "ack"; seq: number }
  | { t: "intercepted"; id: string; data: string }
  /** 发现服务器路径被本机按 win32 处理过（Windows 模拟）。 */
  | { t: "violation"; text: string }
  | { t: "log"; text: string }
  | { t: "exit"; code: number };
