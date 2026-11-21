// SPDX-License-Identifier: GPL-3.0-or-later
// 设置 → API 令牌的纯逻辑（m5-spec 5.1、5.3、5.9）：有效期、状态、名字的核对、配对码的倒计时、给各个程序的命令。
// TokensSettings.tsx 用它们，测试直接调。
import type { ApiTokenScope, McpShimInfo } from "@opendots/contracts";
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

/** 服务端给的小程序位置（GET /api-tokens 的 mcpShim）；老的后台没有时为 null，命令里的路径写成尖括号。 */
export type ShimPaths = McpShimInfo | null;

/** 和小程序的 quote 一样（server/src/cli/mcp-shim.ts）：加双引号，里面的双引号前加反斜杠。 */
function quote(s: string): string {
  return `"${s.replace(/"/g, '\\"')}"`;
}

/**
 * PowerShell 的双引号字符串（m6-spec 10.2 安装版的 `& "<安装目录>\node\node.exe" "<安装目录>\app\opendots-mcp.mjs"`）：
 * 里面的 $ 会被当成变量、反引号是转义符，弯双引号“”„也会结束字符串（Windows 的文件名里能有这几个，没有直的双引号）：
 * 前面各加一个反引号。空格、中文、单引号（直的、弯的）在双引号里都照原样，不用管。
 */
function psQuote(s: string): string {
  return `"${s.replace(/[`$"“”„]/g, "`$&")}"`;
}

/** 一条能复制的命令；shell 是 Windows 上分 PowerShell、cmd 时的标注（别的平台为 null）。 */
export interface ShellCommand {
  shell: "powershell" | "cmd" | null;
  text: string;
}

function isWindows(shim: ShimPaths): boolean {
  return shim?.platform === "win32";
}

/**
 * 小程序领取令牌的命令（第 5.9 节），url 是现在打开网页用的地址。服务端给了路径时用附带的 Node 跑 opendots-mcp.mjs
 * （开发时是源码 mcp-shim.ts），复制就能运行；Windows 上 PowerShell 开头要加 &，cmd 不能加，分两条给。
 * 安装版的路径是 <安装目录>\node\node.exe 和 <安装目录>\app\opendots-mcp.mjs（m6-spec 2.1、10.2），不带版本号，升级后不用改。
 * PowerShell 那条按 PowerShell 的规矩加引号（psQuote）；cmd 的双引号里只有 % 会展开（%名字% 正好是个环境变量时），没法转义，照原样。
 */
export function pairCommands(code: string, url: string, shim: ShimPaths): ShellCommand[] {
  const args = `pair ${displayCode(code)} --url ${url}`;
  const nodePath = shim?.nodePath ?? "<node>";
  const scriptPath = shim?.scriptPath ?? "<opendots-mcp.mjs>";
  const node = quote(nodePath);
  const script = quote(scriptPath);
  if (isWindows(shim)) {
    return [
      { shell: "powershell", text: `& ${psQuote(nodePath)} ${psQuote(scriptPath)} ${args}` },
      { shell: "cmd", text: `${node} ${script} ${args}` },
    ];
  }
  return [{ shell: null, text: `${node} ${script} ${args}` }];
}

/** 令牌文件的位置（第 5.9 节）：<配置目录>/clients/<令牌编号>.json，和 pair 写的一样；不知道配置目录时写成尖括号。 */
export function tokenFileOf(tokenId: string, shim: ShimPaths = null): string {
  if (!shim) return `<配置目录>/clients/${tokenId}.json`;
  const sep = isWindows(shim) ? "\\" : "/";
  const dir = shim.clientsDir.endsWith(sep) ? shim.clientsDir.slice(0, -1) : shim.clientsDir;
  return `${dir}${sep}${tokenId}.json`;
}

/**
 * 接到 Claude Code、Codex 的命令：和小程序 pair 打印的一字不差（server/src/cli/mcp-shim.ts 的 nextStepCommands），
 * 路径用服务端给的；老的后台没给时写成尖括号。服务名固定 opendots（第 5.10 节要用）。
 */
export function clientCommands(tokenId: string, shim: ShimPaths = null): { claude: string[]; codex: string[] } {
  const tail = `-- ${quote(shim?.nodePath ?? "<node>")} ${quote(shim?.scriptPath ?? "<opendots-mcp.mjs>")} --token-file ${quote(tokenFileOf(tokenId, shim))}`;
  return {
    claude: ["claude mcp remove --scope user opendots", `claude mcp add --scope user opendots ${tail}`],
    codex: ["codex mcp remove opendots", `codex mcp add opendots ${tail}`],
  };
}

/**
 * 别的程序自己领取（POST /api/v1/api-tokens/claim，不带 Cookie、不带 Origin）。Windows 上 cmd 不认单引号，
 * PowerShell 5.1 的 curl 是 Invoke-WebRequest 的别名：PowerShell 用 Invoke-RestMethod，cmd 用 curl.exe 加转义的双引号。
 */
export function claimCommands(code: string, url: string, shim: ShimPaths): ShellCommand[] {
  const c = displayCode(code);
  const endpoint = `${url}/api/v1/api-tokens/claim`;
  if (isWindows(shim)) {
    return [
      { shell: "powershell", text: `Invoke-RestMethod -Method Post -Uri ${endpoint} -ContentType "application/json" -Body '{"code":"${c}"}'` },
      { shell: "cmd", text: `curl.exe -X POST ${endpoint} -H "Content-Type: application/json" --data-raw "{\\"code\\":\\"${c}\\"}"` },
    ];
  }
  return [{ shell: null, text: `curl -X POST ${endpoint} -H "Content-Type: application/json" -d '{"code":"${c}"}'` }];
}

export const AUTH_HEADER = "Authorization: Bearer <令牌>";

/** 操作记录里的命令种类：写成人话，认不出的原样。 */
export function commandTypeText(type: string): string {
  return tokenText.commandType[type] ?? type;
}
