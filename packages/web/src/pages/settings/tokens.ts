// SPDX-License-Identifier: GPL-3.0-or-later
// 设置 → API 令牌的纯逻辑（m5-spec 5.1、5.3、5.9）：有效期、状态、名字的核对、配对码的倒计时、给各个程序的命令。
// TokensSettings.tsx 用它们，测试直接调。
import type { ApiTokenScope } from "@opendots/contracts";
import { tokenText } from "../../i18n/zh.ts";
import type { ApiTokenView } from "../../api/tokens.ts";

export const SCOPES: readonly ApiTokenScope[] = ["read", "operate", "admin"];

export type ExpiryChoice = keyof typeof tokenText.expiryChoices;
/** 有效期的选项（第 11.2 节）：7 天、30 天、90 天（默认）、1 年、永不。 */
export const EXPIRY_DAYS: Readonly<Record<ExpiryChoice, number | null>> = { "7d": 7, "30d": 30, "90d": 90, "1y": 365, never: null };
export const EXPIRY_CHOICES = Object.keys(EXPIRY_DAYS) as ExpiryChoice[];
export const DEFAULT_EXPIRY: ExpiryChoice = "90d";

const DAY_MS = 86_400_000;

export function expiresAtFor(choice: ExpiryChoice, nowMs: number): string | null {
  const days = EXPIRY_DAYS[choice];
  return days === null ? null : new Date(nowMs + days * DAY_MS).toISOString();
}

export type TokenState = "pending" | "active" | "expired" | "revoked";

/** 列表上的状态：吊销的算吊销；没吊销但过了到期时间的算过期（过期不单独存，第 5.1 节）。 */
export function tokenState(t: Pick<ApiTokenView, "status" | "expired">): TokenState {
  if (t.status === "revoked") return "revoked";
  if (t.expired) return "expired";
  return t.status;
}

/** 状态点的颜色（components/Status.tsx 的 DotKind）。 */
export const STATE_DOT: Readonly<Record<TokenState, "wait" | "run" | "idle" | "err">> = { pending: "wait", active: "run", expired: "idle", revoked: "idle" };

// 换行和控制字符（和服务端一样不许）
// oxlint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

/** 名字的问题：没填、太长、有换行或控制字符、和没吊销的令牌重名。没问题返回 null。 */
export function tokenNameIssue(name: string, tokens: readonly Pick<ApiTokenView, "name" | "status">[]): string | null {
  const n = name.trim();
  if (!n) return tokenText.nameIssues.empty;
  if (Array.from(n).length > 60) return tokenText.nameIssues.long;
  if (CONTROL.test(n)) return tokenText.nameIssues.control;
  if (tokens.some((t) => t.status !== "revoked" && t.name === n)) return tokenText.nameIssues.duplicate;
  return null;
}

/** 配对码还剩多少毫秒（过了是 0）。 */
export function msLeft(expiresAt: string, nowMs: number): number {
  return Math.max(0, Date.parse(expiresAt) - nowMs);
}

/** 倒计时"4:59"。 */
export function countdown(ms: number): string {
  const s = Math.ceil(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** 配对码照 XXXX-XXXX-XXXX 显示（服务端已经分好组；万一没分，这里补上）。 */
export function displayCode(code: string): string {
  const raw = code.replace(/[\s-]/g, "").toUpperCase();
  return raw.length === 12 ? `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8)}` : code;
}

/** 小程序领取令牌的命令（第 5.9 节），url 是现在打开网页用的地址。 */
export function pairCommand(code: string, url: string): string {
  return `opendots-mcp pair ${displayCode(code)} --url ${url}`;
}

/** 令牌文件的位置（第 5.9 节）：配置目录网页不知道，写成尖括号。 */
export function tokenFileOf(tokenId: string): string {
  return `<配置目录>/clients/${tokenId}.json`;
}

/**
 * 接到 Claude Code、Codex 的命令：和小程序 pair 打印的一样（server/src/cli/mcp-shim.ts 的 nextStepCommands），
 * 只是 Node、opendots-mcp.mjs、令牌文件的路径网页不知道，写成尖括号。服务名固定 opendots（第 5.10 节要用）。
 */
export function clientCommands(tokenId: string): { claude: string[]; codex: string[] } {
  const tail = `-- "<node>" "<opendots-mcp.mjs>" --token-file "${tokenFileOf(tokenId)}"`;
  return {
    claude: ["claude mcp remove --scope user opendots", `claude mcp add --scope user opendots ${tail}`],
    codex: ["codex mcp remove opendots", `codex mcp add opendots ${tail}`],
  };
}

/** 别的程序自己领取（POST /api/v1/api-tokens/claim，不带 Cookie、不带 Origin）。 */
export function claimCurl(code: string, url: string): string {
  return `curl -X POST ${url}/api/v1/api-tokens/claim -H "Content-Type: application/json" -d '{"code":"${displayCode(code)}"}'`;
}

export const AUTH_HEADER = "Authorization: Bearer <令牌>";

/** 操作记录里的命令种类：写成人话，认不出的原样。 */
export function commandTypeText(type: string): string {
  return tokenText.commandType[type] ?? type;
}
