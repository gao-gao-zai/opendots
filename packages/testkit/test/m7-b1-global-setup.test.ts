// SPDX-License-Identifier: GPL-3.0-or-later
// B1（m7-spec 15.1"testkit 全局准备时打一次包"）：vitest 的全局准备在主进程里打助手单文件，跑 tsdown 的环境不指到真主目录；
// 打好以后各测试进程调 ensureHelperBundle 直接命中缓存。
import { basename, dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { HOME_LIKE_ENV } from "../src/test-home.ts";
import { isolatedBuildEnv } from "../src/vitest-global-setup.ts";
import { ensureHelperBundle } from "../src/index.ts";

describe("testkit 全局准备打助手（B1）", () => {
  it("跑 tsdown 的环境：HOME 换成给的临时目录，指到主目录、配置目录的变量都去掉，别的照留", () => {
    const base: NodeJS.ProcessEnv = { PATH: "/usr/bin", LANG: "C.UTF-8" };
    for (const k of HOME_LIKE_ENV) base[k] = `/home/someone/${k}`;
    const env = isolatedBuildEnv(base, "/tmp/opendots-helper-build-home-x");
    expect(env.HOME).toBe("/tmp/opendots-helper-build-home-x");
    for (const k of HOME_LIKE_ENV.filter((k) => k !== "HOME" && k !== "USERPROFILE")) expect(env[k]).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin");
    expect(env.LANG).toBe("C.UTF-8");
    expect(env.GIT_CONFIG_NOSYSTEM).toBe("1");
    // 不改传进来的那份
    expect(base.HOME).toBe("/home/someone/HOME");
  });

  it("全局准备打好以后，测试进程里拿到的就是缓存里的那份（文件名就是内容的 sha256 所在的目录）", async () => {
    const b = await ensureHelperBundle();
    expect(b.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(basename(b.file)).toBe("remote-helper.mjs");
    expect(dirname(b.file).endsWith(join("opendots-testkit", "remote-helper", b.sha256))).toBe(true);
  }, 120_000);
});
