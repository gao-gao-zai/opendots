// SPDX-License-Identifier: GPL-3.0-or-later
// 进程管理器（m1-spec 4.5）：Linux 用 cgroup v2，Windows 用 odjob 建的 Job，macOS 用进程组。
export { createProcessManager, type ProcessManagerDeps } from "./manager.ts";
export {
  PlatformCommandError,
  type Logger,
  type PlatformProcessManager,
  type PlatformRunResult,
  type RunPlatformOptions,
} from "./api.ts";
export { CommandNotFoundError } from "./resolve.ts";
export type { Backend, ContainerHandle, LaunchInput, Launched } from "./backend.ts";
export type { LinuxStrategy } from "./linux.ts";
