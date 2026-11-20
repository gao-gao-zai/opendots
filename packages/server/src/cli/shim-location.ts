// SPDX-License-Identifier: GPL-3.0-or-later
// 小程序 opendots-mcp 在哪（m5-spec 5.9，审查 F-TK-1）：GET /api-tokens 的附加字段 mcpShim 用它，
// 网页照它拼出能直接复制运行的命令，和 pair 打印的一字不差（mcp-shim.ts 的 nextStepCommands）。
//
// - Node：服务自己的 process.execPath。开发时是你装的 Node；安装包里服务和小程序都用附带的那个 Node 跑。
//   pair 打印的也是跑它的那个 Node 的 process.execPath（已经是解析过链接的真实路径），所以照这个路径跑 pair，两边一样。
// - 脚本：问 layout（m6-spec 4.1），不再自己猜。安装包里是 app/opendots-mcp.mjs；开发时是只做入口的源码
//   cli/mcp-shim-main.ts（m6-checks F13：mcp-shim.ts 不再判断"是不是主模块"，直接跑它什么都不做）。
//   pair 打印的脚本路径是入口文件的 fileURLToPath(import.meta.url)：Node 跑主模块时解析了链接，这里也取真实路径。找不到时为 null。
// - 令牌文件的目录：<配置目录>/clients（http/api-tokens.ts 的 clientTokenDirOf，和小程序的 clientTokenDir 一样，单测核对）。
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import type { McpShimInfo } from "@opendots/contracts";
import { clientTokenDirOf } from "../http/api-tokens.ts";
import { layout, PACKAGED_FILES } from "../runtime/layout.ts";

/** 安装包里小程序的文件名（m5-spec 5.9、m6-spec 2.1）。 */
export const SHIM_BUNDLE_NAME = PACKAGED_FILES.mcpShim;

export interface McpShimLocationInput {
  env?: Readonly<Record<string, string | undefined>>;
  platform?: NodeJS.Platform;
  home?: string;
  nodePath?: string;
  /** 依次找的脚本位置（测试注入）；默认只有 layout 给的那一个（安装包里的 opendots-mcp.mjs，开发时的 mcp-shim-main.ts）。 */
  candidates?: readonly string[];
  exists?: (path: string) => boolean;
  realpath?: (path: string) => string;
}

/** 默认找的脚本位置：layout 的 mcpShim（安装包里的 app/opendots-mcp.mjs，开发时的 cli/mcp-shim-main.ts）。 */
export function defaultShimCandidates(): string[] {
  return [layout().mcpShim];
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
