// SPDX-License-Identifier: GPL-3.0-or-later
// 小程序 opendots-mcp 在哪（m5-spec 5.9，审查 F-TK-1）：GET /api-tokens 的附加字段 mcpShim 用它，
// 网页照它拼出能直接复制运行的命令，和 pair 打印的一字不差（mcp-shim.ts 的 nextStepCommands）。
//
// - Node：服务自己的 process.execPath。开发时是你装的 Node；安装包里服务和小程序都用附带的那个 Node 跑。
//   pair 打印的也是跑它的那个 Node 的 process.execPath（已经是解析过链接的真实路径），所以照这个路径跑 pair，两边一样。
// - 脚本：安装包里，小程序单独打成 opendots-mcp.mjs，和服务的代码放在同一个目录（这个模块打进服务的代码以后，
//   import.meta.url 就是服务的代码文件）；开发时没有 .mjs，用源码 cli/mcp-shim.ts（Node 直接跑 .ts）。
//   pair 打印的脚本路径是 fileURLToPath(import.meta.url)：Node 跑主模块时解析了链接，这里也取真实路径。两个都找不到时为 null。
// - 令牌文件的目录：<配置目录>/clients（http/api-tokens.ts 的 clientTokenDirOf，和小程序的 clientTokenDir 一样，单测核对）。
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import type { McpShimInfo } from "@opendots/contracts";
import { clientTokenDirOf } from "../http/api-tokens.ts";

/** 安装包里小程序的文件名（m5-spec 5.9）。 */
export const SHIM_BUNDLE_NAME = "opendots-mcp.mjs";

export interface McpShimLocationInput {
  env?: Readonly<Record<string, string | undefined>>;
  platform?: NodeJS.Platform;
  home?: string;
  nodePath?: string;
  /** 依次找的脚本位置（测试注入）；默认先找和服务的代码同目录的 opendots-mcp.mjs，再找源码 mcp-shim.ts。 */
  candidates?: readonly string[];
  exists?: (path: string) => boolean;
  realpath?: (path: string) => string;
}

/** 默认找的脚本位置：安装包里的 opendots-mcp.mjs、开发时的源码。 */
export function defaultShimCandidates(): string[] {
  return [fileURLToPath(new URL(`./${SHIM_BUNDLE_NAME}`, import.meta.url)), fileURLToPath(new URL("./mcp-shim.ts", import.meta.url))];
}

export function mcpShimInfo(input: McpShimLocationInput = {}): McpShimInfo {
  const platform = input.platform ?? process.platform;
  const exists = input.exists ?? existsSync;
  const realpath =
    input.realpath ??
    ((p: string) => {
      try {
        return realpathSync(p);
      } catch {
        return p;
      }
    });
  const found = (input.candidates ?? defaultShimCandidates()).find((p) => exists(p));
  return {
    nodePath: input.nodePath ?? process.execPath,
    scriptPath: found === undefined ? null : realpath(found),
    clientsDir: clientTokenDirOf({ env: input.env ?? process.env, platform, home: input.home ?? homedir() }),
    platform,
  };
}
