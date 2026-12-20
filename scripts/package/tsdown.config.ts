// SPDX-License-Identifier: GPL-3.0-or-later
// 打包后台服务的 tsdown 配置（m6-spec 3.2 第 3 步）。0 核对（15.1 F1）时写的，A 块的 build.ts 调它。
//
// 四个入口各自单独构建（配置写成数组）：rolldown 多入口时会切出共享块，而 codeSplitting:false 不支持多入口。
// 每个入口：依赖全部打进去（deps.alwaysBundle），Node 内置模块留外部，可选原生模块留外部（都在 try 里，缺了不报错），
// 动态 import 内联进同一个文件（codeSplitting:false），不压缩，带 .map。
// 0 核对的结果见 docs/spikes/m6-checks.md 第一部分。
//
// 用法：平时由 scripts/package/build.ts 调（输出到 release/.stage/bundle，打完扫描产物）。
// 单独跑（仓库根目录）：node_modules/.bin/tsdown -c scripts/package/tsdown.config.ts
// 输出目录取 OPENDOTS_PACKAGE_OUT，默认 release/.stage/app。
import { fileURLToPath } from "node:url";
import { defineConfig, type UserConfig } from "tsdown";
import { loadSource, matches } from "../../packages/server/src/agent-guide/source.ts";

/** 仓库根目录下的路径。tsdown 按配置文件所在目录解析相对路径，这里一律给绝对路径。 */
const at = (rel: string): string => fileURLToPath(new URL(`../../${rel}`, import.meta.url));

const outDir = process.env.OPENDOTS_PACKAGE_OUT ?? at("release/.stage/app");
const manual = loadSource(at(""), process.env.OPENDOTS_BUILD_COMMIT ?? "source");
const runningBuild = process.env.OPENDOTS_BUILD_COMMIT ?? "source";
if (!matches(manual, runningBuild)) throw new Error("Agent 手册与配置契约不匹配，请复核手册和示例后更新指纹。");

/** 可选的原生模块：ws 的 bufferutil、utf-8-validate，linkedom 的 canvas，proxy-agent-negotiate 的 kerberos。都在 try 里加载，缺了照常跑。 */
const OPTIONAL_NATIVE = ["bufferutil", "utf-8-validate", "canvas", "kerberos"];

/**
 * 产物开头的声明：rolldown 只留 @license、/*!、//! 和 JSDoc 形式的注释，源文件开头的 `// SPDX-License-Identifier` 会被去掉（F3）。
 * claude-runner.mjs 只含 runner 自己的 MIT 代码，单独写明。版权行和 packages/claude-runner/LICENSE、THIRD_PARTY_NOTICES.md 开头一致（D-338）。
 */
const GPL_BANNER = "/*! OpenDots — Copyright (C) 2026 gao-gao-zai — SPDX-License-Identifier: GPL-3.0-or-later. 第三方组件的许可证见安装目录的 licenses/。 */";
const MIT_BANNER = "/*! OpenDots claude-runner — Copyright (c) 2026 gao-gao-zai — SPDX-License-Identifier: MIT. 见同目录的 claude-runner.LICENSE。 */";

function entry(name: string, file: string, banner: string): UserConfig {
  return {
    name,
    cwd: at(""),
    entry: { [name]: at(file) },
    outDir,
    format: "esm",
    platform: "node",
    target: "node24.15",
    ...(name === "server" ? { define: { __OD_BUILD__: JSON.stringify(runningBuild), __OD_GUIDE__: JSON.stringify(JSON.stringify(manual)) } } : {}),
    fixedExtension: true, // 产物是 .mjs
    sourcemap: true,
    minify: false,
    dts: false,
    clean: false, // 四个入口共用一个输出目录，不能互相清掉
    hash: false,
    shims: false,
    banner,
    // 都不是要发布的库，不需要 tsdown 的发布检查
    publint: false,
    attw: false,
    exports: false,
    report: false,
    deps: {
      alwaysBundle: (id) => !OPTIONAL_NATIVE.includes(id),
      neverBundle: OPTIONAL_NATIVE,
      onlyBundle: false,
    },
    outputOptions: {
      codeSplitting: false,
    },
  };
}

export default defineConfig([
  entry("server", "packages/server/src/main.ts", GPL_BANNER),
  entry("info-worker", "packages/server/src/info/worker.ts", GPL_BANNER),
  entry("claude-runner", "packages/claude-runner/src/main.ts", MIT_BANNER),
  // 只做入口的文件（m6-spec 3.2 第 3 步、m6-checks F13）：无条件 runShim，不判断"是不是主模块"。
  entry("opendots-mcp", "packages/server/src/cli/mcp-shim-main.ts", GPL_BANNER),
]);
