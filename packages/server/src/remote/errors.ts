// SPDX-License-Identifier: GPL-3.0-or-later
// 远端的错误（m7-spec 3.2、4.8）。这里不碰本机的 fs、child_process、path（12.4 第 5 条）。

export const MACHINE_UNAVAILABLE_ERROR_NAME = "MachineUnavailableError";

/** 机器连不上时重排的动作多久以后再试（4.8：远一点，10 分钟）；机器连上时 wakeMachine 提前。 */
export const MACHINE_UNAVAILABLE_RETRY_MS = 10 * 60_000;

/**
 * 机器现在连不上（断线、还在连、等你确认指纹或身份），或者这个动作要等的东西在机器连上前确认不了
 * （比如 4.6 第 5 条：工作区还有没确认清掉的进程记录时推迟的检查点）。
 * 不是失败：执行器不记尝试次数，把动作挪到 10 分钟后，机器连上时提到现在（4.8）。
 */
export class MachineUnavailableError extends Error {
  readonly machineId: string;
  constructor(machineId: string, message?: string) {
    super(message ?? `机器 ${machineId} 现在连不上，等它连上再做`);
    if (!machineId) throw new Error("MachineUnavailableError 要带机器编号");
    this.name = MACHINE_UNAVAILABLE_ERROR_NAME;
    this.machineId = machineId;
  }
}

/** 认 MachineUnavailableError；也认别的模块副本抛的同名错误（照 EffectFatalError 的认法）。 */
export function isMachineUnavailableError(e: unknown): e is MachineUnavailableError {
  if (e instanceof MachineUnavailableError) return true;
  if (!(e instanceof Error) || e.name !== MACHINE_UNAVAILABLE_ERROR_NAME) return false;
  const id = (e as { machineId?: unknown }).machineId;
  return typeof id === "string" && id.length > 0;
}

/**
 * ManagedChild.exited 带 lost（m7-spec 4.6 第 6 条）：远端进程随连接断了，进程树**没有**确认结束（P1 复核第 2 条）。
 * 等 exited 拿结果、并且按"进程树已经确认结束"往下做的调用方（记检查结果、删临时目录……）见到 lost 不能当成退出：
 * 调这个抛 MachineUnavailableError（执行器重排、不算尝试次数，连上再做，4.8）。本机进程不会带 lost，带了就是接错了，抛普通错误。
 * W1、G2 把远端的检查、初始化接进来时照这个做。
 */
export function throwIfLost(exit: { lost?: true }, machine: { kind: "local" } | { kind: "remote"; machineId: string }): void {
  if (exit.lost !== true) return;
  if (machine.kind === "remote") throw new MachineUnavailableError(machine.machineId, `和服务器 ${machine.machineId} 的连接断了，进程没确认结束，等重新连上再做`);
  throw new Error("本机进程的退出带了 lost（只有服务器上的进程会随连接断了）");
}
