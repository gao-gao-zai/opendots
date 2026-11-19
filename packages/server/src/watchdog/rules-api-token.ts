// SPDX-License-Identifier: GPL-3.0-or-later
// 看门狗的令牌规则（m5-spec 5.11）：有效期不短于 14 天的令牌，到期前 7 天提交一次 watchdog.fire {rule: "api_token_expiring"}，
// 命令编号带到期时间，每个到期时间只发一次。D 块的文件；骨架只留入口（什么也不发），rules.ts 的 evaluateWatchdog 转调这里。
import type { WatchdogFire, WatchdogInput, WatchdogView } from "./rules.ts";

export function apiTokenFires(_view: WatchdogView, _input: WatchdogInput, _fire: (f: WatchdogFire) => void): void {
  // D 块实现。
}
