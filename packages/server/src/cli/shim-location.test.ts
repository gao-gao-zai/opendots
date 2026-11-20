// SPDX-License-Identifier: GPL-3.0-or-later
// 小程序的位置（审查 F-TK-1）：GET /api-tokens 带上 Node、脚本和令牌文件目录，网页拼出来的命令和 pair 打印的一字不差。
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { Harness } from "../http/test-helpers.ts";
import { API, tokenHarness } from "../http/m5-d-harness.ts";
import { clientTokenDir, nextStepCommands } from "./mcp-shim.ts";
import { mcpShimInfo, SHIM_BUNDLE_NAME } from "./shim-location.ts";

const SOURCE = realpathSync(fileURLToPath(new URL("./mcp-shim-main.ts", import.meta.url)));

describe("小程序的位置", () => {
  it("开发时：Node 是服务自己的，脚本是只做入口的源码 mcp-shim-main.ts（真实路径，layout 给的），令牌目录和小程序算的一样", () => {
    const env = { XDG_CONFIG_HOME: "/cfg" };
    const info = mcpShimInfo({ env, platform: "linux", home: "/home/u" });
    expect(info).toEqual({ nodePath: process.execPath, scriptPath: SOURCE, clientsDir: "/cfg/opendots/clients", platform: "linux" });
    expect(info.clientsDir).toBe(clientTokenDir(env, "linux", "/home/u"));
    expect(mcpShimInfo({ env: {}, platform: "win32", home: "C:\\Users\\u" }).clientsDir).toBe(clientTokenDir({}, "win32", "C:\\Users\\u"));
  });

  it("给了候选位置时找第一个在的（安装包里是 app/opendots-mcp.mjs）；都找不到时脚本为 null", () => {
    const exists = (p: string) => p.endsWith(SHIM_BUNDLE_NAME);
    const bundled = mcpShimInfo({ candidates: ["/opt/OpenDots/app/opendots-mcp.mjs", "/opt/OpenDots/app/mcp-shim.ts"], exists, realpath: (p) => p, nodePath: "/opt/OpenDots/node/bin/node" });
    expect(bundled.scriptPath).toBe("/opt/OpenDots/app/opendots-mcp.mjs");
    expect(bundled.nodePath).toBe("/opt/OpenDots/node/bin/node");
    expect(mcpShimInfo({ candidates: ["/nope.mjs"], exists: () => false }).scriptPath).toBeNull();
  });

  it("GET /api-tokens 带上 mcpShim；没接上时为 null", async () => {
    const info = { nodePath: "/usr/bin/node", scriptPath: "/opt/opendots-mcp.mjs", clientsDir: "/home/u/.config/opendots/clients", platform: "linux" };
    const h: Harness = await tokenHarness({ mcpShim: () => info });
    const v = (await (await h.request("GET", `${API}/api-tokens`)).json()) as { items: unknown[]; mcpShim: unknown };
    expect(v.mcpShim).toEqual(info);
    const h2: Harness = await tokenHarness();
    expect(((await (await h2.request("GET", `${API}/api-tokens`)).json()) as { mcpShim: unknown }).mcpShim).toBeNull();
    // pair 打印的命令按同一组路径拼：网页那边照这个格式（web 的 tokens.test.ts 核对一字不差）
    expect(nextStepCommands(info.nodePath, info.scriptPath, `${info.clientsDir}/tok_1.json`)[1]).toBe(
      'claude mcp add --scope user opendots -- "/usr/bin/node" "/opt/opendots-mcp.mjs" --token-file "/home/u/.config/opendots/clients/tok_1.json"',
    );
  });
});
