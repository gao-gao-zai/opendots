// SPDX-License-Identifier: GPL-3.0-or-later
// `--version`（m6-spec 3.2 第 7 步）：真跑 main.ts --version：stdout 只有版本号一行、退出码 0、stderr 没东西，
// 带 --control-stdio 时不认（照常启动，见 testkit 的场景 162）；
// 数据目录、配置目录、主目录里什么都没建（不起服务）。万一没认出来、照常起了服务：端口给 0、数据目录在临时目录里，超时就结束它。
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { VERSION } from "../version.ts";
import { VERSION_FLAG, wantsVersion } from "./version-flag.ts";

const MAIN = fileURLToPath(new URL("../main.ts", import.meta.url));

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("--version（m6-spec 3.2 第 7 步）", () => {
  it("只看服务自己的参数", () => {
    expect(VERSION_FLAG).toBe("--version");
    expect(wantsVersion(["node", "server.mjs", "--version"])).toBe(true);
    expect(wantsVersion(["node", "server.mjs"])).toBe(false);
    expect(wantsVersion(["node", "--version"])).toBe(false);
    expect(wantsVersion(["node", "server.mjs", "--control-stdio"])).toBe(false);
    // 控制模式下不认 --version（stdout 只走协议，版本在 hello 里），照常启动：testkit 的场景 162 钉住整个行为
    expect(wantsVersion(["node", "server.mjs", "--control-stdio", "--version"])).toBe(false);
    expect(wantsVersion(["node", "server.mjs", "--version", "--control-stdio"])).toBe(false);
  });

  it("main.ts --version：打印版本号、以 0 退出，不起服务、不建数据目录和配置目录", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "od-version-")));
    dirs.push(root);
    const home = join(root, "home");
    mkdirSync(home);
    const data = join(root, "data");
    const r = spawnSync(process.execPath, [MAIN, "--version"], {
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: home,
        XDG_CONFIG_HOME: join(root, "config"),
        TMPDIR: root,
        OPENDOTS_DATA_DIR: data,
        OPENDOTS_PORT: "0",
        OPENDOTS_MASTER_KEY_FILE: join(root, "keys", "master.key"),
      },
      encoding: "utf8",
      timeout: 60_000,
      windowsHide: true,
    });
    expect(r.error).toBeUndefined();
    expect({ status: r.status, stdout: r.stdout, stderr: r.stderr }).toEqual({ status: 0, stdout: `${VERSION}\n`, stderr: "" });
    expect(existsSync(data)).toBe(false);
    expect(existsSync(join(root, "config"))).toBe(false);
    expect(existsSync(join(root, "keys"))).toBe(false);
    expect(readdirSync(home)).toEqual([]);
  }, 90_000);
});
