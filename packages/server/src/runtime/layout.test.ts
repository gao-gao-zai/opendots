// SPDX-License-Identifier: GPL-3.0-or-later
// runtime/layout.ts 的开发版（m6-spec 4.1）：每一项都和原来各处的写法算出来的一样，文件都在。打包版由 B 块补测试。
import { existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { claudeRunnerEntry } from "@opendots/adapter-claude";
import { MIGRATIONS_DIR } from "../db/migrate.ts";
import { defaultShimCandidates } from "../cli/shim-location.ts";
import { layout, resolveLayout } from "./layout.ts";

describe("layout 的开发版（m6-spec 4.1）", () => {
  const l = resolveLayout();

  it("不是打包版：channel 是 dev，安装目录、build.json、预编译的 odjob 都没有，Node 是 process.execPath", () => {
    expect(l.packaged).toBe(false);
    expect(l.channel).toBe("dev");
    expect(l.installDir).toBeNull();
    expect(l.build).toBeNull();
    expect(l.odjobExe).toBeNull();
    expect(l.nodeExe).toBe(process.execPath);
  });

  it("网页目录和 main.ts 原来写死的 ../../web/dist 一样（还没构建时目录可以不在）", () => {
    const mainUrl = new URL("../main.ts", import.meta.url);
    expect(l.webDir).toBe(fileURLToPath(new URL("../../web/dist", mainUrl)));
  });

  it("迁移目录就是 db/migrate.ts 的 MIGRATIONS_DIR，里面有迁移文件", () => {
    expect(resolve(l.migrationsDir)).toBe(resolve(MIGRATIONS_DIR));
    expect(readdirSync(l.migrationsDir)).toContain("012_platform_state.sql");
  });

  it("信息搜集的 worker 是 info/worker.ts（info/runner.ts 原来的 ./worker.ts）", () => {
    expect(l.infoWorker).toBe(fileURLToPath(new URL("../info/worker.ts", import.meta.url)));
    expect(existsSync(l.infoWorker)).toBe(true);
  });

  it("Claude runner 的入口和 adapter-claude 的 claudeRunnerEntry() 一样（claude-runner 的 src/main.ts）", () => {
    expect(l.claudeRunnerEntry).toBe(claudeRunnerEntry());
    expect(l.claudeRunnerEntry.endsWith(join("claude-runner", "src", "main.ts"))).toBe(true);
    expect(existsSync(l.claudeRunnerEntry)).toBe(true);
  });

  it("opendots-mcp 是源码 cli/mcp-shim.ts（shim-location.ts 开发时找的那个）", () => {
    expect(l.mcpShim).toBe(defaultShimCandidates()[1]);
    expect(existsSync(l.mcpShim)).toBe(true);
  });

  it("按注入的模块目录算，Node 也能换", () => {
    const dir = join("/repo", "packages", "server", "src", "runtime");
    const x = resolveLayout({ moduleDir: dir, execPath: "/opt/node/bin/node" });
    expect(x).toEqual({
      packaged: false,
      webDir: join("/repo", "packages", "web", "dist"),
      migrationsDir: join("/repo", "packages", "server", "src", "db", "migrations"),
      infoWorker: join("/repo", "packages", "server", "src", "info", "worker.ts"),
      claudeRunnerEntry: join("/repo", "packages", "claude-runner", "src", "main.ts"),
      mcpShim: join("/repo", "packages", "server", "src", "cli", "mcp-shim.ts"),
      odjobExe: null,
      nodeExe: "/opt/node/bin/node",
      installDir: null,
      channel: "dev",
      build: null,
    });
  });

  it("layout() 只算一次，之后返回同一个对象", () => {
    expect(layout()).toBe(layout());
    expect(layout()).toEqual(l);
  });
});
