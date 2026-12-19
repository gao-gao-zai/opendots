// SPDX-License-Identifier: GPL-3.0-or-later
// vitest 的全局准备（根目录 vitest.config.ts 的 globalSetup）：开跑前打一次助手单文件 remote-helper.mjs
// （m7-spec 3.5、15.1"testkit 全局准备时打一次包"；H1 留给 B1 的事）。
//
// - 打到 fake-remote.ts 的 ensureHelperBundle 用的缓存里（<仓库>/node_modules/.cache/opendots-testkit/remote-helper/）：
//   来源没变就直接命中缓存（只算一遍来源文件的哈希），变了才重打。各测试进程之后再调 ensureHelperBundle 都命中缓存，
//   不会几个进程同时打同一份。
// - 这里在 vitest 主进程里跑，HOME 没换过（setupFiles 的 vitest-isolate-home.ts 只管测试进程）：tsdown 用一个临时主目录跑，
//   去掉指到真主目录的 XDG_*、CODEX_HOME、git 全局配置这些（test-home.ts 的 HOME_LIKE_ENV），打完删掉。
// - 打不出来（扫描有发现、tsdown 失败）不让整次测试失败：只打一行警告，用到助手的测试自己再打一次，失败时报出原因。
//   和助手无关的测试照常跑。
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureHelperBundle } from "./fake-remote.ts";
import { HOME_LIKE_ENV } from "./test-home.ts";
import { buildToolHost } from "../../builtin-toolhost/scripts/build-lib.ts";
import { buildWindowsMxcBroker } from "../../../scripts/package/lib/windows-mxc-broker-build.ts";

/** 跑 tsdown 的环境：HOME 换成 home，指到主目录、配置目录的变量都去掉，git 不读系统配置。 */
export function isolatedBuildEnv(base: NodeJS.ProcessEnv, home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const k of HOME_LIKE_ENV) delete env[k];
  env.HOME = home;
  if (process.platform === "win32") env.USERPROFILE = home;
  env.GIT_CONFIG_NOSYSTEM = "1";
  return env;
}

export default async function setup(): Promise<void> {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "opendots-helper-build-home-")));
  try {
    // Windows 的真实沙箱只能装入经产物审计的独立入口，不能装入服务器源码。
    if (process.platform === "win32") {
      await buildToolHost();
      await buildWindowsMxcBroker();
    }
    try {
      await ensureHelperBundle({ env: isolatedBuildEnv(process.env, home) });
    } catch (err) {
      console.warn(`[testkit 全局准备] 没打出助手单文件 remote-helper.mjs，用到它的测试会自己再打一次：${(err as Error).message.split("\n")[0] ?? ""}`);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}
