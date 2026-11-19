// SPDX-License-Identifier: GPL-3.0-or-later
// 看门狗的令牌规则（m5-spec 5.11）：有效期不短于 14 天的令牌，到期前 7 天提交一次 watchdog.fire {rule: "api_token_expiring"}，
// 版本是到期时间的毫秒数（命令编号带它），每个到期时间只发一次。rules.ts 的 evaluateWatchdog 转调这里；
// core 处理时再核对一遍（令牌还有效、到期时间没变、没过期，api-token.ts 的 apiTokenExpiringFired）。
import { API_TOKEN_EXPIRING_LEAD_MS, API_TOKEN_EXPIRING_MIN_LIFETIME_MS } from "@opendots/core";
import type { WatchdogFire, WatchdogInput, WatchdogView } from "./rules.ts";

export function apiTokenFires(view: WatchdogView, input: WatchdogInput, fire: (f: WatchdogFire) => void): void {
  for (const t of view.find("apiTokens", { status: "active" })) {
    if (t.expiresAt === null) continue;
    const at = Date.parse(t.expiresAt);
    const created = Date.parse(t.createdAt);
    if (!Number.isFinite(at) || !Number.isFinite(created)) continue;
    if (at - created < API_TOKEN_EXPIRING_MIN_LIFETIME_MS) continue;
    if (input.nowMs < at - API_TOKEN_EXPIRING_LEAD_MS || input.nowMs >= at) continue;
    fire({ rule: "api_token_expiring", objectId: t.id, version: at, repeat: null });
  }
}
