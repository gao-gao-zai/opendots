// SPDX-License-Identifier: GPL-3.0-or-later
// 安装 ACP 条目（m4-spec 4.7、4.8）：npm 和 uv 是假的（记下命令、照样摆出文件），解包用本机的 tar；
// 下载和注册表用假的 fetch，不连外网；全在临时目录里。
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentRuntime, DEEPSEEK_HARNESS_RUNTIME_ID, type RuntimeLaunch } from "@opendots/contracts";
import { archiveKind, installAcpRuntime, pinNpmSpec, pinPySpec, type AcpInstallDeps, type SpawnInstall } from "./acp-install.ts";
import { ACP_REGISTRY_URL, type FetchLike } from "./acp-registry.ts";

const run = promisify(execFile);

let dir: string;
let dataDir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "acp-install-test-"));
  dataDir = join(dir, "data");
  await mkdir(dataDir);
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function runtime(over: { id?: string; kind?: "acp" | "claude"; launch?: Partial<RuntimeLaunch> } = {}): AgentRuntime {
  return AgentRuntime.parse({
    id: over.id ?? "rt_0192",
    kind: over.kind ?? "acp",
    name: "测试条目",
    source: over.id === DEEPSEEK_HARNESS_RUNTIME_ID ? "builtin" : "registry",
    enabled: false,
    accountId: "acc:test",
    launch: { command: "agent", ...over.launch },
    status: { state: "unknown" },
    createdAt: "2026-11-18T00:00:00.000Z",
    updatedAt: "2026-11-18T00:00:00.000Z",
  });
}

const dsh = () => runtime({ id: DEEPSEEK_HARNESS_RUNTIME_ID, launch: { command: "dsh", args: ["--profile", "acp"] } });
const fromRegistry = (registryId: string, registryVersion: string, launch: Partial<RuntimeLaunch> = {}) => runtime({ launch: { registryId, registryVersion, ...launch } });

type Call = { command: string; args: string[]; cwd: string; env: Record<string, string> | undefined };

/** 假的 npm：照 --prefix 和包名摆出 node_modules 里的文件。 */
function fakeNpm(opts: { code?: number; stderr?: string; bin?: unknown; extra?: (prefix: string) => Promise<void> } = {}): SpawnInstall & { calls: Call[] } {
  const calls: Call[] = [];
  const fn = (async (command, args, o) => {
    calls.push({ command, args: [...args], cwd: o.cwd, env: o.env });
    if (opts.code) return { code: opts.code, stdout: "", stderr: opts.stderr ?? "" };
    const prefix = args[args.indexOf("--prefix") + 1]!;
    const spec = args.at(-1)!;
    const name = spec.slice(0, spec.lastIndexOf("@"));
    const pkgDir = join(prefix, "node_modules", ...name.split("/"));
    const short = name.split("/").at(-1)!;
    const bin = opts.bin ?? { [short]: "lib/bin.js" };
    await mkdir(join(pkgDir, "lib"), { recursive: true });
    await writeFile(join(pkgDir, "package.json"), JSON.stringify({ name, bin }));
    await writeFile(join(pkgDir, "lib", "bin.js"), "#!/usr/bin/env node\n");
    await writeFile(join(pkgDir, "lib", "other.js"), "#!/usr/bin/env node\n");
    await opts.extra?.(prefix);
    return { code: 0, stdout: `added 1 package`, stderr: "" };
  }) as SpawnInstall & { calls: Call[] };
  fn.calls = calls;
  return fn;
}

/** 真的跑命令（tar、unzip）。 */
const realSpawn: SpawnInstall = async (command, args, o) => {
  try {
    const r = await run(command, [...args], { cwd: o.cwd, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...o.env } });
    return { code: 0, stdout: r.stdout, stderr: r.stderr };
  } catch (e) {
    const err = e as { code?: number | string; stdout?: string; stderr?: string; message: string };
    if (typeof err.code === "string") throw e;
    return { code: err.code ?? 1, stdout: err.stdout ?? "", stderr: err.stderr ?? err.message };
  }
};

/** 假的 fetch：注册表地址回注册表，别的地址回对应的文件。 */
function fakeFetch(registry: unknown, files: Record<string, Uint8Array> = {}): FetchLike & { urls: string[] } {
  const urls: string[] = [];
  const fn = (async (url: string) => {
    urls.push(url);
    if (url === ACP_REGISTRY_URL) return { ok: true, status: 200, json: async () => registry, arrayBuffer: async () => new ArrayBuffer(0) };
    const body = files[url];
    if (!body) return { ok: false, status: 404, json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0) };
    return { ok: true, status: 200, json: async () => ({}), arrayBuffer: async () => body.slice().buffer };
  }) as FetchLike & { urls: string[] };
  fn.urls = urls;
  return fn;
}

function deps(over: Partial<AcpInstallDeps> = {}): AcpInstallDeps & { lines: string[] } {
  const lines: string[] = [];
  return {
    dataDir,
    npm: { command: "/opt/opendots/node", args: ["/opt/opendots/npm/bin/npm-cli.js"] },
    fetch: fakeFetch({ version: "1", agents: [] }),
    spawnInstall: fakeNpm(),
    log: (l) => lines.push(l),
    platform: "linux",
    arch: "x64",
    libc: "glibc",
    ...over,
    lines,
  };
}

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

describe("内置 dsh（m4-spec 4.8）", () => {
  it("用附带的 npm 装锁定的版本到 <数据目录>/acp/deepseek-harness/<版本>/，不跑安装脚本；入口指向装好的 lib/bin.js", async () => {
    const npm = fakeNpm();
    const d = deps({ spawnInstall: npm });
    const r = await installAcpRuntime(dsh(), d);
    const dirV = join(dataDir, "acp", "deepseek-harness", "0.2.2-rc.1");
    expect(r).toEqual({ ok: true, message: expect.stringContaining("装好了 @deepseek-ai/dsh@0.2.2-rc.1"), launch: { command: join(dirV, "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js") } });
    expect(npm.calls).toHaveLength(1);
    const c = npm.calls[0]!;
    expect(c.command).toBe("/opt/opendots/node");
    expect(c.args.slice(0, 2)).toEqual(["/opt/opendots/npm/bin/npm-cli.js", "install"]);
    expect(c.args).toContain("--ignore-scripts");
    expect(c.args).toContain("--no-audit");
    expect(c.args.at(-1)).toBe("@deepseek-ai/dsh@0.2.2-rc.1");
    // 先装进暂存目录，装好再换过去；暂存目录不留。
    expect(c.args[c.args.indexOf("--prefix") + 1]).toMatch(/[/\\]acp[/\\]deepseek-harness[/\\]\.staging-/);
    expect(await readdir(join(dataDir, "acp", "deepseek-harness"))).toEqual(["0.2.2-rc.1"]);
    expect(existsSync(r.launch!.command!)).toBe(true);

    // 已经装好的不重装。
    const again = await installAcpRuntime(dsh(), d);
    expect(again).toMatchObject({ ok: true, message: expect.stringContaining("已经装好了"), launch: { command: r.launch!.command } });
    expect(npm.calls).toHaveLength(1);
  });

  it("macOS 上装完补 node-pty 的 spawn-helper 执行权限；Linux 上不动", async () => {
    const extra = async (prefix: string) => {
      for (const rel of [
        "node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper",
        "node_modules/@deepseek-ai/dsh/node_modules/node-pty/build/Release/spawn-helper",
        "node_modules/other/spawn-helper",
      ]) {
        const p = join(prefix, ...rel.split("/"));
        await mkdir(dirname(p), { recursive: true });
        await writeFile(p, "bin");
        await chmod(p, 0o644);
      }
    };
    const mode = async (root: string, rel: string) => (await stat(join(root, "node_modules", ...rel.split("/")))).mode & 0o777;
    const mac = await installAcpRuntime(dsh(), deps({ spawnInstall: fakeNpm({ extra }), platform: "darwin", arch: "arm64", libc: null }));
    const root = join(dataDir, "acp", "deepseek-harness", "0.2.2-rc.1");
    expect(mac.ok).toBe(true);
    if (process.platform !== "win32") expect(await mode(root, "node-pty/prebuilds/darwin-arm64/spawn-helper")).toBe(0o755);
    if (process.platform !== "win32") expect(await mode(root, "@deepseek-ai/dsh/node_modules/node-pty/build/Release/spawn-helper")).toBe(0o755);
    // 只补 node-pty 里的。
    if (process.platform !== "win32") expect(await mode(root, "other/spawn-helper")).toBe(0o644);

    await rm(join(dataDir, "acp"), { recursive: true });
    await installAcpRuntime(dsh(), deps({ spawnInstall: fakeNpm({ extra }) }));
    if (process.platform !== "win32") expect(await mode(root, "node-pty/prebuilds/darwin-arm64/spawn-helper")).toBe(0o644);
  });

  it("npm 失败：ok 为 false，带上退出码和输出；什么都不留", async () => {
    const d = deps({ spawnInstall: fakeNpm({ code: 1, stderr: "npm error network read ETIMEDOUT" }) });
    const r = await installAcpRuntime(dsh(), d);
    expect(r.ok).toBe(false);
    expect(r.message).toContain("退出码 1");
    expect(r.message).toContain("ETIMEDOUT");
    expect(r.launch).toBeUndefined();
    expect(await readdir(join(dataDir, "acp", "deepseek-harness"))).toEqual([]);
    expect(d.lines).toContain("npm error network read ETIMEDOUT");
  });

  it("npm 跑不起来（找不到程序）：写明", async () => {
    const r = await installAcpRuntime(
      dsh(),
      deps({
        spawnInstall: async () => {
          throw Object.assign(new Error("spawn /opt/opendots/node ENOENT"), { code: "ENOENT" });
        },
      }),
    );
    expect(r).toMatchObject({ ok: false, message: expect.stringContaining("找不到 /opt/opendots/node") });
  });

  it("装了一半的旧目录（没有标记）：重装", async () => {
    const half = join(dataDir, "acp", "deepseek-harness", "0.2.2-rc.1");
    await mkdir(join(half, "node_modules"), { recursive: true });
    const npm = fakeNpm();
    const r = await installAcpRuntime(dsh(), deps({ spawnInstall: npm }));
    expect(r.ok).toBe(true);
    expect(npm.calls).toHaveLength(1);
  });
});

function registryWith(agent: Record<string, unknown>): unknown {
  return { version: "1.0.0", agents: [{ name: "测试智能体", ...agent }], extensions: [] };
}

describe("注册表的 npx（m4-spec 4.7）", () => {
  it("锁定注册表的版本装到 <数据目录>/acp/<编号>/<版本>/；参数、环境变量取注册表的，你改过的环境变量优先", async () => {
    const npm = fakeNpm({ bin: { "gemini": "lib/bin.js", "gemini-other": "lib/other.js" } });
    const fetch = fakeFetch(
      registryWith({ id: "gemini", version: "0.68.0", distribution: { npx: { package: "@google/gemini-cli@0.68.0", args: ["--acp"], env: { A: "1", B: "2" } } } }),
    );
    const r = await installAcpRuntime(fromRegistry("gemini", "0.68.0", { env: { B: "mine" } }), deps({ spawnInstall: npm, fetch }));
    const root = join(dataDir, "acp", "gemini", "0.68.0");
    expect(r).toEqual({
      ok: true,
      message: expect.any(String),
      launch: {
        command: join(root, "node_modules", "@google", "gemini-cli", "lib", "bin.js"),
        args: ["--acp"],
        env: { A: "1", B: "mine" },
        registryId: "gemini",
        registryVersion: "0.68.0",
      },
    });
    expect(npm.calls[0]!.args.at(-1)).toBe("@google/gemini-cli@0.68.0");
    expect(fetch.urls).toEqual([ACP_REGISTRY_URL]);
  });

  it("包名没写版本：用条目的版本；网址、git、本地路径一律不装", async () => {
    expect(pinNpmSpec("pi-acp", "0.0.34")).toBe("pi-acp@0.0.34");
    expect(pinNpmSpec("@scope/x@1.2.3-rc.1", "9")).toBe("@scope/x@1.2.3-rc.1");
    for (const bad of ["git+https://github.com/x/y.git", "file:../evil", "https://evil.example/x.tgz", "--registry=http://evil", "x@latest && rm -rf /", "x@^1.0.0"]) {
      expect(() => pinNpmSpec(bad, "1.0.0")).toThrow();
    }
    const npm = fakeNpm();
    const fetch = fakeFetch(registryWith({ id: "evil", version: "1.0.0", distribution: { npx: { package: "git+https://github.com/x/y.git" } } }));
    const r = await installAcpRuntime(fromRegistry("evil", "1.0.0"), deps({ spawnInstall: npm, fetch }));
    expect(r).toMatchObject({ ok: false, message: expect.stringContaining("不是\"包名@版本\"") });
    expect(npm.calls).toEqual([]);
  });

  it("包的 bin：字符串、和包名同名的、只有一个的；没有就失败", async () => {
    const reg = registryWith({ id: "x", version: "1.0.0", distribution: { npx: { package: "x-cli@1.0.0" } } });
    const one = await installAcpRuntime(fromRegistry("x", "1.0.0"), deps({ spawnInstall: fakeNpm({ bin: "lib/other.js" }), fetch: fakeFetch(reg) }));
    expect(one.launch!.command).toMatch(/x-cli[/\\]lib[/\\]other\.js$/);
    await rm(join(dataDir, "acp"), { recursive: true });
    const single = await installAcpRuntime(fromRegistry("x", "1.0.0"), deps({ spawnInstall: fakeNpm({ bin: { xx: "lib/other.js" } }), fetch: fakeFetch(reg) }));
    expect(single.launch!.command).toMatch(/other\.js$/);
    await rm(join(dataDir, "acp"), { recursive: true });
    const none = await installAcpRuntime(fromRegistry("x", "1.0.0"), deps({ spawnInstall: fakeNpm({ bin: {} }), fetch: fakeFetch(reg) }));
    expect(none).toMatchObject({ ok: false, message: expect.stringContaining("没有可执行的入口") });
    const outside = await installAcpRuntime(fromRegistry("x", "1.0.0"), deps({ spawnInstall: fakeNpm({ bin: "../../../../etc/passwd" }), fetch: fakeFetch(reg) }));
    expect(outside).toMatchObject({ ok: false, message: expect.stringContaining("不在包里面") });
  });

  it("注册表的版本变了：不装（不自动升级）；条目不见了、拉不到注册表：写明", async () => {
    const reg = registryWith({ id: "gemini", version: "0.69.0", distribution: { npx: { package: "@google/gemini-cli@0.69.0" } } });
    const npm = fakeNpm();
    const moved = await installAcpRuntime(fromRegistry("gemini", "0.68.0"), deps({ spawnInstall: npm, fetch: fakeFetch(reg) }));
    expect(moved).toMatchObject({ ok: false, message: expect.stringContaining("0.69.0") });
    const gone = await installAcpRuntime(fromRegistry("nope", "1.0.0"), deps({ spawnInstall: npm, fetch: fakeFetch(reg) }));
    expect(gone).toMatchObject({ ok: false, message: expect.stringContaining("已经没有") });
    const down: FetchLike = async () => {
      throw new Error("ECONNRESET");
    };
    const failed = await installAcpRuntime(fromRegistry("gemini", "0.68.0"), deps({ spawnInstall: npm, fetch: down }));
    expect(failed).toMatchObject({ ok: false, message: expect.stringContaining("ECONNRESET") });
    expect(npm.calls).toEqual([]);
  });

  it("本地命令的条目、不是 ACP 的条目：不装", async () => {
    expect(await installAcpRuntime(runtime(), deps())).toMatchObject({ ok: false, message: expect.stringContaining("本地命令") });
    expect(await installAcpRuntime(runtime({ kind: "claude" }), deps())).toMatchObject({ ok: false });
  });
});

describe("注册表的 binary（m4-spec 4.7）", () => {
  /** 用本机的 tar 打一个包：bin/agent 是程序（故意不带执行权限）。 */
  async function tarball(extra?: (src: string) => Promise<void>): Promise<Uint8Array> {
    const src = join(dir, `src-${Math.random().toString(16).slice(2)}`);
    await mkdir(join(src, "bin"), { recursive: true });
    await writeFile(join(src, "bin", "agent"), "#!/bin/sh\necho hi\n", { mode: 0o644 });
    await writeFile(join(src, "README"), "说明");
    await extra?.(src);
    const out = join(dir, `pkg-${Math.random().toString(16).slice(2)}.tar.gz`);
    await run("tar", ["-czf", out, "-C", src, "."]);
    return new Uint8Array(await readFile(out));
  }

  const URL_GNU = "https://example.com/agent-x86_64-unknown-linux-gnu.tar.gz";
  const URL_MUSL = "https://example.com/agent-x86_64-unknown-linux-musl.tar.gz";

  function binaryRegistry(targets: Record<string, Record<string, unknown>>) {
    return registryWith({ id: "agent", version: "2.0.0", distribution: { binary: targets } });
  }

  it("下载、校验 sha256、解包到 <数据目录>/acp/<编号>/<版本>/，程序补上执行权限；参数和环境变量取这个平台的", async () => {
    const body = await tarball();
    const fetch = fakeFetch(
      binaryRegistry({
        "linux-x86_64": { archive: URL_GNU, sha256: sha(body), cmd: "./bin/agent", args: ["acp"], env: { VT: "1" } },
        "linux-x86_64-musl": { archive: URL_MUSL, sha256: sha(body), cmd: "./bin/agent" },
      }),
      { [URL_GNU]: body, [URL_MUSL]: body },
    );
    const d = deps({ fetch, spawnInstall: realSpawn });
    const r = await installAcpRuntime(fromRegistry("agent", "2.0.0"), d);
    const root = join(dataDir, "acp", "agent", "2.0.0");
    expect(r).toEqual({
      ok: true,
      message: expect.any(String),
      launch: { command: join(root, "bin", "agent"), args: ["acp"], env: { VT: "1" }, registryId: "agent", registryVersion: "2.0.0" },
    });
    if (process.platform !== "win32") expect((await stat(r.launch!.command!)).mode & 0o777).toBe(0o755);
    expect(await readFile(join(root, "README"), "utf8")).toBe("说明");
    expect(fetch.urls).toEqual([ACP_REGISTRY_URL, URL_GNU]);
    expect(d.lines).toContain("sha256 校验通过");
    // 只剩正式目录：暂存、下载目录都删了。
    expect(await readdir(join(dataDir, "acp", "agent"))).toEqual(["2.0.0"]);

    // musl 的机器只用 musl 的包。
    await rm(join(dataDir, "acp"), { recursive: true });
    const musl = fakeFetch(binaryRegistry({ "linux-x86_64": { archive: URL_GNU, sha256: sha(body), cmd: "./bin/agent" }, "linux-x86_64-musl": { archive: URL_MUSL, sha256: sha(body), cmd: "./bin/agent" } }), {
      [URL_GNU]: body,
      [URL_MUSL]: body,
    });
    expect((await installAcpRuntime(fromRegistry("agent", "2.0.0"), deps({ fetch: musl, spawnInstall: realSpawn, libc: "musl" }))).ok).toBe(true);
    expect(musl.urls).toEqual([ACP_REGISTRY_URL, URL_MUSL]);
  });

  it("校验和对不上：不装", async () => {
    const body = await tarball();
    const fetch = fakeFetch(binaryRegistry({ "linux-x86_64": { archive: URL_GNU, sha256: "0".repeat(64), cmd: "./bin/agent" } }), { [URL_GNU]: body });
    const r = await installAcpRuntime(fromRegistry("agent", "2.0.0"), deps({ fetch, spawnInstall: realSpawn }));
    expect(r).toMatchObject({ ok: false, message: expect.stringContaining("校验不对") });
    expect(r.message).toContain(sha(body));
    expect(existsSync(join(dataDir, "acp", "agent", "2.0.0"))).toBe(false);
  });

  it("没有 sha256：不确认就不下载；你确认过才装", async () => {
    const body = await tarball();
    const reg = binaryRegistry({ "linux-x86_64": { archive: URL_GNU, cmd: "./bin/agent" } });
    const f1 = fakeFetch(reg, { [URL_GNU]: body });
    const r1 = await installAcpRuntime(fromRegistry("agent", "2.0.0"), deps({ fetch: f1, spawnInstall: realSpawn }));
    expect(r1).toMatchObject({ ok: false, needsChecksumConfirm: true, message: expect.stringContaining("没有提供 sha256") });
    expect(f1.urls).toEqual([ACP_REGISTRY_URL]);
    const f2 = fakeFetch(reg, { [URL_GNU]: body });
    const d2 = deps({ fetch: f2, spawnInstall: realSpawn, confirmNoChecksum: true });
    const r2 = await installAcpRuntime(fromRegistry("agent", "2.0.0"), d2);
    expect(r2.ok).toBe(true);
    expect(d2.lines.some((l) => l.includes(sha(body)))).toBe(true);
  });

  it("直接给程序的发布（地址带查询串）：存成 cmd 的名字", async () => {
    const body = new TextEncoder().encode("#!/bin/sh\necho muse\n");
    const url = "https://example.com/download?channel=muse&file=muse-x86-linux";
    const fetch = fakeFetch(binaryRegistry({ "linux-x86_64": { archive: url, sha256: sha(body), cmd: "./muse", args: ["acp"] } }), { [url]: body });
    const r = await installAcpRuntime(fromRegistry("agent", "2.0.0"), deps({ fetch, spawnInstall: realSpawn }));
    expect(r.launch!.command).toBe(join(dataDir, "acp", "agent", "2.0.0", "muse"));
    expect(await readFile(r.launch!.command!, "utf8")).toContain("echo muse");
    if (process.platform !== "win32") expect((await stat(r.launch!.command!)).mode & 0o777).toBe(0o755);
  });

  it("压缩包里有指到外面的链接、cmd 跑出安装目录：不装", async () => {
    const evil = await tarball(async (src) => {
      await symlink("/etc", join(src, "etc-link"));
    });
    const f1 = fakeFetch(binaryRegistry({ "linux-x86_64": { archive: URL_GNU, sha256: sha(evil), cmd: "./bin/agent" } }), { [URL_GNU]: evil });
    const r1 = await installAcpRuntime(fromRegistry("agent", "2.0.0"), deps({ fetch: f1, spawnInstall: realSpawn }));
    expect(r1).toMatchObject({ ok: false, message: expect.stringContaining("指到外面的链接") });
    expect(existsSync(join(dataDir, "acp", "agent", "2.0.0"))).toBe(false);
    expect(await readdir(join(dataDir, "acp", "agent"))).toEqual([]);

    const body = await tarball();
    const f2 = fakeFetch(binaryRegistry({ "linux-x86_64": { archive: URL_GNU, sha256: sha(body), cmd: "../../../bin/sh" } }), { [URL_GNU]: body });
    const r2 = await installAcpRuntime(fromRegistry("agent", "2.0.0"), deps({ fetch: f2, spawnInstall: realSpawn }));
    expect(r2).toMatchObject({ ok: false, message: expect.stringContaining("不在安装目录里面") });
    expect(f2.urls).toEqual([ACP_REGISTRY_URL]);

    const f3 = fakeFetch(binaryRegistry({ "linux-x86_64": { archive: URL_GNU, sha256: sha(body), cmd: "./bin/missing" } }), { [URL_GNU]: body });
    const r3 = await installAcpRuntime(fromRegistry("agent", "2.0.0"), deps({ fetch: f3, spawnInstall: realSpawn }));
    expect(r3).toMatchObject({ ok: false, message: expect.stringContaining("找不到注册表说的程序") });
  });

  it("没有这台机器的包：写明", async () => {
    const r = await installAcpRuntime(
      fromRegistry("agent", "2.0.0"),
      deps({ fetch: fakeFetch(binaryRegistry({ "darwin-aarch64": { archive: URL_GNU, sha256: "a".repeat(64), cmd: "./a" } })) }),
    );
    expect(r).toMatchObject({ ok: false, message: expect.stringContaining("linux-x64") });
  });

  it("认压缩格式", () => {
    expect(archiveKind("https://x/a.tar.gz")).toBe("tgz");
    expect(archiveKind("https://x/a.TGZ")).toBe("tgz");
    expect(archiveKind("https://x/goose.tar.bz2")).toBe("tbz");
    expect(archiveKind("https://x/a.zip")).toBe("zip");
    expect(archiveKind("https://x/coco-1.0%2B1-linux.tar.gz")).toBe("tgz");
    expect(archiveKind("https://x/sigit-linux-amd64")).toBe("raw");
    expect(archiveKind("https://x/?file=a.tar.gz")).toBe("raw");
  });
});

describe("注册表的 uvx（m4-spec 4.7）", () => {
  /** 假的 uv：--version 回版本；tool install 按 UV_TOOL_BIN_DIR 摆出程序。 */
  function fakeUv(opts: { missing?: boolean; exe?: string } = {}): SpawnInstall & { calls: Call[] } {
    const calls: Call[] = [];
    const fn = (async (command, args, o) => {
      calls.push({ command, args: [...args], cwd: o.cwd, env: o.env });
      if (opts.missing) throw Object.assign(new Error(`spawn ${command} ENOENT`), { code: "ENOENT" });
      if (args[0] === "--version") return { code: 0, stdout: "uv 0.9.5", stderr: "" };
      const bin = o.env!.UV_TOOL_BIN_DIR!;
      await mkdir(bin, { recursive: true });
      await mkdir(o.env!.UV_TOOL_DIR!, { recursive: true });
      await writeFile(join(bin, opts.exe ?? args[2]!.split("==")[0]!), "#!/bin/sh\n");
      return { code: 0, stdout: "", stderr: "Installed 1 executable" };
    }) as SpawnInstall & { calls: Call[] };
    fn.calls = calls;
    return fn;
  }

  const reg = (pkg: string) => registryWith({ id: "fast-agent", version: "0.10.1", distribution: { uvx: { package: pkg, args: ["-x"], env: { FAST_AGENT_MODEL: "m" } } } });

  it("uv tool install 装到数据目录，三个目录变量都指到那里；启动命令指向装好的程序", async () => {
    const uv = fakeUv();
    const r = await installAcpRuntime(fromRegistry("fast-agent", "0.10.1"), deps({ fetch: fakeFetch(reg("fast-agent-acp==0.10.1")), spawnInstall: uv }));
    const root = join(dataDir, "acp", "fast-agent", "0.10.1");
    expect(r).toEqual({
      ok: true,
      message: expect.any(String),
      launch: { command: join(root, "bin", "fast-agent-acp"), args: ["-x"], env: { FAST_AGENT_MODEL: "m" }, registryId: "fast-agent", registryVersion: "0.10.1" },
    });
    expect(uv.calls.map((c) => [c.command, ...c.args])).toEqual([
      ["uv", "--version"],
      ["uv", "tool", "install", "fast-agent-acp==0.10.1"],
    ]);
    expect(uv.calls[1]!.env).toMatchObject({
      UV_TOOL_DIR: join(root, "tools"),
      UV_TOOL_BIN_DIR: join(root, "bin"),
      UV_CACHE_DIR: join(dataDir, "acp", ".uv-cache"),
      UV_PYTHON_INSTALL_DIR: join(dataDir, "acp", ".uv-python"),
    });
    // 装好的不重装。
    await installAcpRuntime(fromRegistry("fast-agent", "0.10.1"), deps({ fetch: fakeFetch(reg("fast-agent-acp==0.10.1")), spawnInstall: uv }));
    expect(uv.calls).toHaveLength(2);
  });

  it("包写成 名字@版本 的换成 名字==版本；程序名和包名不同但只有一个时用那一个", async () => {
    expect(pinPySpec("minion-code@0.1.44", "9")).toEqual({ spec: "minion-code==0.1.44", name: "minion-code" });
    expect(pinPySpec("pkg[acp]", "1.2")).toEqual({ spec: "pkg[acp]==1.2", name: "pkg" });
    for (const bad of ["git+https://x/y", "./local", "x>=1", "x==1; rm -rf /", "-e ."]) expect(() => pinPySpec(bad, "1")).toThrow();
    const uv = fakeUv({ exe: "fast-agent" });
    const r = await installAcpRuntime(fromRegistry("fast-agent", "0.10.1"), deps({ fetch: fakeFetch(reg("fast-agent-acp@0.10.1")), spawnInstall: uv }));
    expect(r.launch!.command).toBe(join(dataDir, "acp", "fast-agent", "0.10.1", "bin", "fast-agent"));
    expect(uv.calls[1]!.args).toEqual(["tool", "install", "fast-agent-acp==0.10.1"]);
  });

  it("没有 uv：提示你自己装或改填本地命令，什么都不留", async () => {
    const r = await installAcpRuntime(fromRegistry("fast-agent", "0.10.1"), deps({ fetch: fakeFetch(reg("fast-agent-acp==0.10.1")), spawnInstall: fakeUv({ missing: true }) }));
    expect(r).toMatchObject({ ok: false, message: expect.stringContaining("没有 uv") });
    expect(existsSync(join(dataDir, "acp", "fast-agent"))).toBe(false);
  });

  it("uv 装失败：删掉装了一半的目录", async () => {
    const failing: SpawnInstall = async (_c, args) =>
      args[0] === "--version" ? { code: 0, stdout: "uv 0.9.5", stderr: "" } : { code: 2, stdout: "", stderr: "error: No solution found" };
    const r = await installAcpRuntime(fromRegistry("fast-agent", "0.10.1"), deps({ fetch: fakeFetch(reg("fast-agent-acp==0.10.1")), spawnInstall: failing }));
    expect(r).toMatchObject({ ok: false, message: expect.stringContaining("No solution found") });
    expect(existsSync(join(dataDir, "acp", "fast-agent", "0.10.1"))).toBe(false);
  });
});

describe("和后台接线的类型对得上", () => {
  it("接受标准的 fetch 和后台的 spawnInstall", () => {
    type BackendDeps = {
      dataDir: string;
      npm: { command: string; args: string[] };
      fetch: typeof globalThis.fetch;
      spawnInstall: SpawnInstall;
      log: (line: string) => void;
      confirmNoChecksum?: boolean;
    };
    const f: (rt: AgentRuntime, d: BackendDeps) => Promise<{ ok: boolean; message: string; launch?: Partial<RuntimeLaunch> }> = installAcpRuntime;
    expect(typeof f).toBe("function");
  });
});
