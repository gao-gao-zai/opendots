// SPDX-License-Identifier: GPL-3.0-or-later
// 已知的启动失败（m6-spec 4.5 的表）：只打印原因、不打调用栈；控制模式下先发 fatal {code, message} 再退出（退出码 1，bad_env 是 2）。
// 原来在 main.ts 的 startupFailure()，挪到这里是为了能单测（main.ts 一加载就跑）。
// 端口被占（EADDRINUSE）是里程碑 6 加进来的：以前打出调用栈，现在终端里也只打印原因（不变量 12 唯一的例外）。
// 打包版缺文件（install_incomplete）的错误由 B 块在 runtime/layout.ts 里定义（InstallIncompleteError，带 missing），
// 这里按 name 认，不 import 它（layout.ts 归 B 块）。
import type { ControlFatalCode } from "@opendots/contracts";
import { KeyPlacementConflict } from "../runtime/data-dir/keys.ts";
import { DataDirStartupError } from "../runtime/data-dir/location.ts";
import { InstanceLockedError } from "../runtime/instance-lock.ts";
import { MasterKeyConflictError, MasterKeyMissingError } from "../runtime/master-key.ts";
import { StartupCheckError } from "../runtime/self-check.ts";
import { VaultStateError } from "../secrets/errors.ts";

export interface StartupFailure {
  code: ControlFatalCode;
  /** 给人看的原因（终端里打 "OpenDots 没有启动：<它>"，托盘弹窗用它）。不带配对码、密钥。 */
  message: string;
}

function named(e: unknown, name: string): e is Error {
  return e instanceof Error && e.name === name;
}

/** 端口被占的错误（listen 报的 EADDRINUSE；node 在错误上带 port）。 */
function addressInUse(e: unknown): e is Error & { port?: unknown } {
  return e instanceof Error && (e as { code?: unknown }).code === "EADDRINUSE";
}

/** 已知的启动失败对应的 code 和原因；不认识的（要打调用栈的）返回 null。 */
export function startupFailure(e: unknown): StartupFailure | null {
  if (e instanceof InstanceLockedError) return { code: "instance_locked", message: e.message };
  if (e instanceof StartupCheckError) return { code: "self_check", message: e.message };
  if (e instanceof MasterKeyConflictError || e instanceof MasterKeyMissingError) return { code: "master_key", message: e.message };
  if (e instanceof DataDirStartupError) return { code: "data_dir", message: e.message };
  if (e instanceof KeyPlacementConflict) return { code: "key_placement", message: e.message };
  // VaultKeyMismatchError 是 VaultStateError 的子类：先认它
  if (named(e, "VaultKeyMismatchError")) return { code: "vault_key_mismatch", message: e.message };
  if (e instanceof VaultStateError) return { code: "vault_state", message: e.message };
  if (named(e, "InstallIncompleteError")) return { code: "install_incomplete", message: e.message };
  if (addressInUse(e)) {
    const port = typeof e.port === "number" ? e.port : null;
    return {
      code: "port_in_use",
      message: `端口${port === null ? "" : ` ${port}`} 已经被别的程序占用了：可能已经有一个 OpenDots 在跑；先关掉占着它的程序，或者用 OPENDOTS_PORT 换一个端口。`,
    };
  }
  return null;
}

/** OPENDOTS_PORT 不是有效的端口（main.ts 的 portFromEnv）。原因的文字和以前终端里打的一样。 */
export function badEnvFailure(raw: string): StartupFailure {
  return { code: "bad_env", message: `OPENDOTS_PORT 不是有效的端口：${raw}` };
}

/** 退出码：bad_env 是 2，别的都是 1（第 4.5 节）。 */
export function fatalExitCode(code: ControlFatalCode): 1 | 2 {
  return code === "bad_env" ? 2 : 1;
}
