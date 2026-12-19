// SPDX-License-Identifier: GPL-3.0-or-later
// runtime/layout.ts（m6-spec 4.1、11.1）：开发版每一项都和原来各处的写法算出来的一样、文件都在；打包版按 2.1 的目录逐项给，
// 缺了任何一项抛 InstallIncompleteError（名字、missing、消息都固定，控制通道按 name 认它）；Windows 和 POSIX 的路径。
// 打包版用临时目录搭一个假的安装目录；Windows 的路径用假的文件系统。
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { defaultMigrationsDir } from "../db/migrate.ts";
import { defaultShimCandidates } from "../cli/shim-location.ts";
import { fatalExitCode, startupFailure } from "../control/fatal.ts";
import { InstallIncompleteError, installInfo, layout, layoutLogFields, resolveLayout, type BuildInfo, type LayoutFs } from "./layout.ts";

const BUILD: BuildInfo = { version: "0.1.0", commit: "abc1234", builtAt: "2026-11-21T00:00:00.000Z", node: "26.13.1", platform: process.platform, arch: "x64", channel: "tar" };

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** 照 m6-spec 2.1 搭一个假的安装目录；omit 里的不建。返回安装目录。 */
function fakeInstall(opts: { omit?: string[]; build?: unknown; odjob?: boolean } = {}): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "od-layout-")));
  dirs.push(root);
  const install = join(root, "OpenDots");
  const app = join(install, "app");
  mkdirSync(app, { recursive: true });
  const omit = new Set(opts.omit ?? []);
  const file = (rel: string, text = "") => {
    if (omit.has(rel)) return;
    mkdirSync(join(install, rel, ".."), { recursive: true });
    writeFileSync(join(install, rel), text);
  };
  file("app/build.json", typeof opts.build === "string" ? opts.build : JSON.stringify(opts.build ?? BUILD));
  if (!omit.has("app/web")) {
    mkdirSync(join(app, "web"), { recursive: true });
    file("app/web/index.html", "<!doctype html>");
  }
  if (!omit.has("app/migrations")) file("app/migrations/001_init.sql", "-- x");
  file("app/info-worker.mjs");
  file("app/claude-runner.mjs");
  file("app/opendots-mcp.mjs");
  file("app/remote-helper.mjs");
  file("app/builtin-toolhost.mjs");
  if (process.platform === "win32") {
    file("app/windows-mxc-broker.mjs");
    file("app/windows-mxc-sdk/manifest.json");
    for (const asset of ["@microsoft/mxc-sdk/dist/v1/index.js", "@microsoft/mxc-sdk/bin/x64/mxc_ffi.dll", "@microsoft/mxc-sdk/bin/x64/wxc-exec.exe", "@koromix/koffi-win32-x64/win32_x64/koffi.node", "node-pty/prebuilds/win32-x64/conpty.node"]) file(`app/windows-mxc-sdk/node_modules/${asset}`);
  }
  file("app/server.mjs");
  if (opts.odjob ?? process.platform === "win32") file("odjob.exe");
  if (process.platform === "win32") file("od-sandbox.exe");
  return install;
}

describe("layout 的开发版（m6-spec 4.1）", () => {
  const l = resolveLayout();

  it("不是打包版：channel 是 dev，安装目录、app 目录、build.json、预编译的 odjob 都没有，Node 是 process.execPath", () => {
    expect(l.packaged).toBe(false);
    expect(l.channel).toBe("dev");
    expect(l.installDir).toBeNull();
    expect(l.appDir).toBeNull();
    expect(l.build).toBeNull();
    expect(l.odjobExe).toBeNull();
    expect(l.builtinSandboxExe).toBeNull();
    expect(l.nodeExe).toBe(process.execPath);
  });

  it("网页目录和 main.ts 原来写死的 ../../web/dist 一样（还没构建时目录可以不在）", () => {
    const mainUrl = new URL("../main.ts", import.meta.url);
    expect(l.webDir).toBe(fileURLToPath(new URL("../../web/dist", mainUrl)));
  });

  it("迁移目录就是 db/migrate.ts 默认用的那个，里面有迁移文件", () => {
    expect(l.migrationsDir).toBe(defaultMigrationsDir());
    expect(l.migrationsDir).toBe(fileURLToPath(new URL("../db/migrations", import.meta.url)));
    expect(readdirSync(l.migrationsDir)).toContain("012_platform_state.sql");
  });

  it("信息搜集的 worker 是 info/worker.ts（info/runner.ts 原来的 ./worker.ts）", () => {
    expect(l.infoWorker).toBe(fileURLToPath(new URL("../info/worker.ts", import.meta.url)));
    expect(existsSync(l.infoWorker)).toBe(true);
  });

  it("Claude runner 的入口是 claude-runner 的 src/main.ts（和 @opendots/claude-runner/entry 算的一样）", () => {
    expect(l.claudeRunnerEntry).toBe(fileURLToPath(new URL("../../../claude-runner/src/main.ts", import.meta.url)));
    expect(l.claudeRunnerEntry.endsWith(join("claude-runner", "src", "main.ts"))).toBe(true);
    expect(existsSync(l.claudeRunnerEntry)).toBe(true);
  });

  it("opendots-mcp 是只做入口的 cli/mcp-shim-main.ts（m6-checks F13），shim-location.ts 默认就找它", () => {
    expect(l.mcpShim).toBe(fileURLToPath(new URL("../cli/mcp-shim-main.ts", import.meta.url)));
    expect(defaultShimCandidates()).toEqual([l.mcpShim]);
    expect(existsSync(l.mcpShim)).toBe(true);
  });

  it("传到服务器上的助手是 packages/remote-helper/dist/remote-helper.mjs（app.ts 原来的 ../../remote-helper/dist/remote-helper.mjs，m7-spec 3.5）", () => {
    expect(l.remoteHelper).toBe(fileURLToPath(new URL("../../../remote-helper/dist/remote-helper.mjs", import.meta.url)));
    expect(l.remoteHelper).toBe(fileURLToPath(new URL("../../remote-helper/dist/remote-helper.mjs", new URL("../app.ts", import.meta.url))));
  });

  it("按注入的模块目录算，Node 也能换", () => {
    const dir = join("/repo", "packages", "server", "src", "runtime");
    const x = resolveLayout({ moduleDir: dir, execPath: "/opt/node/bin/node", platform: process.platform, fs: emptyFs });
    expect(x).toEqual({
      packaged: false,
      webDir: join("/repo", "packages", "web", "dist"),
      migrationsDir: join("/repo", "packages", "server", "src", "db", "migrations"),
      infoWorker: join("/repo", "packages", "server", "src", "info", "worker.ts"),
      claudeRunnerEntry: join("/repo", "packages", "claude-runner", "src", "main.ts"),
      mcpShim: join("/repo", "packages", "server", "src", "cli", "mcp-shim-main.ts"),
      remoteHelper: join("/repo", "packages", "remote-helper", "dist", "remote-helper.mjs"),
      builtinToolHost: join("/repo", "packages", "builtin-toolhost", "src", "main.ts"),
      builtinSandboxExe: null,
      builtinSandboxBroker: process.platform === "win32" ? join("/repo", "packages", "server", "dist", "windows-mxc-broker.mjs") : null,
      builtinSandboxSdk: process.platform === "win32" ? join("/repo", "node_modules", "@microsoft", "mxc-sdk", "dist", "v1", "index.js") : null,
      builtinSandboxSdkManifest: process.platform === "win32" ? join("/repo", "packages", "server", "dist", "windows-mxc-sdk-manifest.json") : null,
      odjobExe: null,
      nodeExe: "/opt/node/bin/node",
      installDir: null,
      appDir: null,
      channel: "dev",
      build: null,
    });
  });

  it("layout() 只算一次，之后返回同一个对象", () => {
    expect(layout()).toBe(layout());
    expect(layout()).toEqual(l);
  });

  it("GET /system 的 install：dev，路径和 commit 为 null，Node 是这个进程的", () => {
    expect(installInfo(l)).toEqual({
      channel: "dev",
      installDir: null,
      appDir: null,
      nodePath: process.execPath,
      nodeVersion: process.versions.node,
      arch: process.arch,
      commit: null,
      builtAt: null,
    });
    expect(layoutLogFields(l)).toEqual({ installDir: null, channel: "dev", node: process.versions.node, arch: process.arch, commit: null });
  });
});

const emptyFs: LayoutFs = { isFile: () => false, isDir: () => false, readText: () => "", list: () => [] };

describe("layout 的打包版（m6-spec 2.1、4.1）", () => {
  it("模块目录旁边有 build.json：按 2.1 的目录给每一项，channel、commit 从 build.json 读", () => {
    const install = fakeInstall();
    const app = join(install, "app");
    const l = resolveLayout({ moduleDir: app, execPath: join(install, "node", "bin", "node"), platform: process.platform });
    expect(l).toEqual({
      packaged: true,
      webDir: join(app, "web"),
      migrationsDir: join(app, "migrations"),
      infoWorker: join(app, "info-worker.mjs"),
      claudeRunnerEntry: join(app, "claude-runner.mjs"),
      mcpShim: join(app, "opendots-mcp.mjs"),
      remoteHelper: join(app, "remote-helper.mjs"),
      builtinToolHost: join(app, "builtin-toolhost.mjs"),
      builtinSandboxExe: process.platform === "win32" ? join(install, "od-sandbox.exe") : null,
      builtinSandboxBroker: process.platform === "win32" ? join(app, "windows-mxc-broker.mjs") : null,
      builtinSandboxSdk: process.platform === "win32" ? join(app, "windows-mxc-sdk", "node_modules", "@microsoft", "mxc-sdk", "dist", "v1", "index.js") : null,
      builtinSandboxSdkManifest: process.platform === "win32" ? join(app, "windows-mxc-sdk", "manifest.json") : null,
      odjobExe: process.platform === "win32" ? join(install, "odjob.exe") : null,
      nodeExe: join(install, "node", "bin", "node"),
      installDir: install,
      appDir: app,
      channel: "tar",
      build: BUILD,
    });
    expect(installInfo(l, { nodeVersion: "26.13.1", arch: "x64" })).toEqual({
      channel: "tar",
      installDir: install,
      appDir: app,
      nodePath: join(install, "node", "bin", "node"),
      nodeVersion: "26.13.1",
      arch: "x64",
      commit: "abc1234",
      builtAt: "2026-11-21T00:00:00.000Z",
    });
    expect(layoutLogFields(l, { nodeVersion: "26.13.1", arch: "x64" })).toEqual({
      installDir: install,
      channel: "tar",
      node: "26.13.1",
      arch: "x64",
      commit: "abc1234",
      version: "0.1.0",
      builtAt: "2026-11-21T00:00:00.000Z",
    });
  });

  it.skipIf(process.platform === "win32")("odjob.exe：POSIX 上有就给、没有为 null；Windows 上没有就拒绝启动（正式包只用预编译的）", () => {
    const withOdjob = fakeInstall({ odjob: true });
    expect(resolveLayout({ moduleDir: join(withOdjob, "app"), platform: process.platform }).odjobExe).toBe(join(withOdjob, "odjob.exe"));
    const without = fakeInstall();
    expect(resolveLayout({ moduleDir: join(without, "app"), platform: process.platform }).odjobExe).toBeNull();
  });

  it.each([false, true])("Linux 布局不依赖 Windows 沙箱 helper（文件存在：%s）", (haveHelper) => {
    const install = "/opt/OpenDots";
    const app = `${install}/app`;
    const files = new Set(["build.json", "web/index.html", "info-worker.mjs", "claude-runner.mjs", "opendots-mcp.mjs", "remote-helper.mjs", "builtin-toolhost.mjs"].map(f => `${app}/${f}`));
    if (haveHelper) files.add(`${install}/od-sandbox.exe`);
    const fs: LayoutFs = {
      isFile: p => files.has(p),
      isDir: p => p === `${app}/web` || p === `${app}/migrations`,
      readText: () => JSON.stringify({ ...BUILD, platform: "linux" }),
      list: () => ["001_init.sql"],
    };
    const l = resolveLayout({ moduleDir: app, platform: "linux", fs });
    expect(l.packaged).toBe(true);
    expect(l.builtinSandboxExe).toBeNull();
    expect(l.odjobExe).toBeNull();
  });

  it.each([
    ["app/web", "app/web"],
    ["app/web/index.html", "app/web/index.html"],
    ["app/migrations", "app/migrations"],
    ["app/info-worker.mjs", "app/info-worker.mjs"],
    ["app/claude-runner.mjs", "app/claude-runner.mjs"],
    ["app/opendots-mcp.mjs", "app/opendots-mcp.mjs"],
    ["app/remote-helper.mjs", "app/remote-helper.mjs"],
    ["app/builtin-toolhost.mjs", "app/builtin-toolhost.mjs"],
  ])("缺 %s：抛 InstallIncompleteError，name 固定、missing 是相对安装目录的路径、消息照 spec", (omit, missing) => {
    const install = fakeInstall({ omit: [omit] });
    missing = join(...missing.split("/"));
    let err: unknown;
    try {
      resolveLayout({ moduleDir: join(install, "app"), platform: process.platform });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(InstallIncompleteError);
    expect((err as Error).name).toBe("InstallIncompleteError");
    expect((err as InstallIncompleteError).missing).toBe(missing);
    expect((err as Error).message).toBe(`安装不完整：缺 ${missing}，请重新安装`);
  });

  it.each([
    ["不是 JSON", "{"],
    ["少了 commit", { ...BUILD, commit: undefined }],
    ["channel 不认识", { ...BUILD, channel: "dev" }],
  ])("build.json %s：当作安装不完整", (_what, build) => {
    const install = fakeInstall({ build });
    expect(() => resolveLayout({ moduleDir: join(install, "app"), platform: process.platform })).toThrow(new InstallIncompleteError(join("app", "build.json")));
  });

  it("没有 build.json、模块是 layout.ts 源码：开发版（不看环境变量）", () => {
    const install = fakeInstall({ omit: ["app/build.json"] });
    expect(resolveLayout({ moduleDir: join(install, "app"), platform: process.platform }).packaged).toBe(false);
    expect(resolveLayout({ moduleDir: join(install, "app"), moduleFile: join(install, "app", "layout.ts"), platform: process.platform }).packaged).toBe(false);
  });

  it("没有 build.json、模块却是打包好的 server.mjs（审查 E1）：安装不完整，缺 app/build.json", () => {
    const install = fakeInstall({ omit: ["app/build.json"] });
    const app = join(install, "app");
    expect(() => resolveLayout({ moduleDir: app, moduleFile: join(app, "server.mjs"), platform: process.platform })).toThrow(new InstallIncompleteError(join("app", "build.json")));
    // 只给模块文件（目录从它推出来）、Windows 的分隔符
    expect(() => resolveLayout({ moduleFile: join(app, "server.mjs"), platform: process.platform })).toThrow(new InstallIncompleteError(join("app", "build.json")));
    const winApp = "C:\\Users\\U\\AppData\\Local\\Programs\\OpenDots\\app";
    const noFiles: LayoutFs = { isFile: () => false, isDir: () => false, readText: () => "", list: () => [] };
    expect(() => resolveLayout({ moduleFile: win32.join(winApp, "server.mjs"), platform: "win32", fs: noFiles })).toThrow(new InstallIncompleteError("app\\build.json"));
  });

  it("安装不完整的错误交给控制通道：startupFailure 认成 install_incomplete，原因就是错误自己的话，退出码 1（审查第 6 条）", () => {
    const err = new InstallIncompleteError("app/claude-runner.mjs");
    expect(startupFailure(err)).toEqual({ code: "install_incomplete", message: err.message });
    expect(err.message).toContain("app/claude-runner.mjs");
    expect(fatalExitCode("install_incomplete")).toBe(1);
  });
});

describe("layout 的 Windows 路径（m6-spec 11.1）", () => {
  const install = "C:\\Users\\张三\\AppData\\Local\\Programs\\OpenDots";
  const app = win32.join(install, "app");
  function winFs(omit: string[] = []): LayoutFs {
    const files = new Set(
      ["app\\build.json", "app\\web\\index.html", "app\\migrations\\001_init.sql", "app\\info-worker.mjs", "app\\claude-runner.mjs", "app\\opendots-mcp.mjs", "app\\remote-helper.mjs", "app\\builtin-toolhost.mjs", "odjob.exe", "od-sandbox.exe"]
        .concat(["app\\windows-mxc-broker.mjs", "app\\windows-mxc-sdk\\manifest.json"], ["@microsoft/mxc-sdk/dist/v1/index.js", "@microsoft/mxc-sdk/bin/x64/mxc_ffi.dll", "@microsoft/mxc-sdk/bin/x64/wxc-exec.exe", "@koromix/koffi-win32-x64/win32_x64/koffi.node", "node-pty/prebuilds/win32-x64/conpty.node"].map(asset => `app\\windows-mxc-sdk\\node_modules\\${asset.replaceAll("/", "\\")}`))
        .filter((f) => !omit.includes(f))
        .map((f) => win32.join(install, f)),
    );
    const isDir = (p: string) => [...files].some((f) => f.startsWith(`${p}\\`));
    return {
      isFile: (p) => files.has(p),
      isDir,
      readText: (p) => {
        if (!files.has(p)) throw new Error("ENOENT");
        return JSON.stringify({ ...BUILD, platform: "win32", channel: "installer" });
      },
      list: (p) => [...files].filter((f) => win32.dirname(f) === p).map((f) => win32.basename(f)),
    };
  }

  it("安装版：路径都用反斜杠，odjob.exe 在安装目录里", () => {
    const l = resolveLayout({ moduleDir: app, execPath: win32.join(install, "node", "node.exe"), platform: "win32", fs: winFs() });
    expect(l).toMatchObject({
      packaged: true,
      channel: "installer",
      installDir: install,
      appDir: app,
      webDir: `${app}\\web`,
      migrationsDir: `${app}\\migrations`,
      infoWorker: `${app}\\info-worker.mjs`,
      claudeRunnerEntry: `${app}\\claude-runner.mjs`,
      mcpShim: `${app}\\opendots-mcp.mjs`,
      remoteHelper: `${app}\\remote-helper.mjs`,
      builtinToolHost: `${app}\\builtin-toolhost.mjs`,
      builtinSandboxExe: `${install}\\od-sandbox.exe`,
      builtinSandboxBroker: `${app}\\windows-mxc-broker.mjs`,
      builtinSandboxSdk: `${app}\\windows-mxc-sdk\\node_modules\\@microsoft\\mxc-sdk\\dist\\v1\\index.js`,
      builtinSandboxSdkManifest: `${app}\\windows-mxc-sdk\\manifest.json`,
      odjobExe: `${install}\\odjob.exe`,
      nodeExe: `${install}\\node\\node.exe`,
    });
  });

  it("Windows 上缺 odjob.exe 拒绝启动；缺的文件按反斜杠写", () => {
    expect(() => resolveLayout({ moduleDir: app, platform: "win32", fs: winFs(["odjob.exe"]) })).toThrow(new InstallIncompleteError("odjob.exe"));
    expect(() => resolveLayout({ moduleDir: app, platform: "win32", fs: winFs(["od-sandbox.exe"]) })).toThrow(new InstallIncompleteError("od-sandbox.exe"));
    expect(() => resolveLayout({ moduleDir: app, platform: "win32", fs: winFs(["app\\claude-runner.mjs"]) })).toThrow(new InstallIncompleteError("app\\claude-runner.mjs"));
    expect(() => resolveLayout({ moduleDir: app, platform: "win32", fs: winFs(["app\\builtin-toolhost.mjs"]) })).toThrow(new InstallIncompleteError("app\\builtin-toolhost.mjs"));
    // 助手在 Linux 服务器上跑，Windows 包里也得带（m7-spec 21 B1）
    expect(() => resolveLayout({ moduleDir: app, platform: "win32", fs: winFs(["app\\remote-helper.mjs"]) })).toThrow(new InstallIncompleteError("app\\remote-helper.mjs"));
  });

  it("开发版的 Windows 路径", () => {
    const dir = "D:\\src\\opendots\\packages\\server\\src\\runtime";
    const l = resolveLayout({ moduleDir: dir, execPath: "C:\\node\\node.exe", platform: "win32", fs: emptyFs });
    expect(l.mcpShim).toBe("D:\\src\\opendots\\packages\\server\\src\\cli\\mcp-shim-main.ts");
    expect(l.claudeRunnerEntry).toBe("D:\\src\\opendots\\packages\\claude-runner\\src\\main.ts");
    expect(l.remoteHelper).toBe("D:\\src\\opendots\\packages\\remote-helper\\dist\\remote-helper.mjs");
    expect(l.webDir).toBe("D:\\src\\opendots\\packages\\web\\dist");
    expect(l.builtinSandboxExe).toBeNull();
    expect(l.builtinSandboxBroker).toBe("D:\\src\\opendots\\packages\\server\\dist\\windows-mxc-broker.mjs");
    expect(l.builtinSandboxSdk).toBe("D:\\src\\opendots\\node_modules\\@microsoft\\mxc-sdk\\dist\\v1\\index.js");
    expect(l.builtinSandboxSdkManifest).toBe("D:\\src\\opendots\\packages\\server\\dist\\windows-mxc-sdk-manifest.json");
    expect(posix.isAbsolute(l.webDir)).toBe(false);
  });

  it.each(["app\\windows-mxc-broker.mjs", "app\\windows-mxc-sdk\\manifest.json", "app\\windows-mxc-sdk\\node_modules\\@microsoft\\mxc-sdk\\dist\\v1\\index.js", "app\\windows-mxc-sdk\\node_modules\\@microsoft\\mxc-sdk\\bin\\x64\\mxc_ffi.dll", "app\\windows-mxc-sdk\\node_modules\\@koromix\\koffi-win32-x64\\win32_x64\\koffi.node"])("Windows 安装缺少 MXC 闭包资产 %s 时拒绝启动", asset => {
    expect(() => resolveLayout({ moduleDir: app, platform: "win32", fs: winFs([asset]) })).toThrow(new InstallIncompleteError(asset));
  });
});
