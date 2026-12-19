// SPDX-License-Identifier: GPL-3.0-or-later
import { access, chmod, copyFile, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { requiresApproval, type ToolHostConfig } from "../src/protocol.ts";
import { buildSandboxLaunch, probeSandboxLaunch, revalidateSandboxLaunch, spawnSandboxLaunch, type SandboxLaunch } from "../src/sandbox.ts";
import { parseToolHostConfig } from "../src/config.ts";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });
async function fixture() {
  const base = await mkdtemp(path.join(tmpdir(), "od-builtin-sandbox-")); roots.push(base);
  const root = path.join(base, "work"), tmpDir = path.join(base, "tmp"), outputDir = path.join(tmpDir, "output");
  const install = path.join(base, "install"), home = path.join(base, "home"), data = path.join(base, "data");
  await Promise.all([mkdir(root), mkdir(outputDir, { recursive: true }), mkdir(install), mkdir(home), mkdir(data)]);
  const entryPath = path.join(install, "host.cjs"), bwrapPath = path.join(install, "bwrap.cjs"), secret = path.join(data, "secret");
  await Promise.all([
    writeFile(entryPath, "process.stdout.write('host ready')"), writeFile(secret, "synthetic secret"),
    writeFile(bwrapPath, `#!${process.execPath}\nprocess.stderr.write('synthetic namespace failure');process.exit(1);\n`, { mode: 0o700 }),
  ]);
  const config: ToolHostConfig = {
    root, tmpDir, outputDir, preset: "workspace_write", sandboxed: true, network: false,
    denyRead: [secret], denyWrite: [data], env: { PATH: "/usr/bin:/bin", HOME: home }, commandTimeoutMs: 120_000, maxOutputBytes: 1024 * 1024,
  };
  return { base, root, tmpDir, outputDir, install, home, data, secret, config, input: { nodePath: process.execPath, entryPath, bwrapPath, platform: "linux" as const } };
}
function hasMount(launch: SandboxLaunch, flag: string, source: string, destination = source): boolean {
  return launch.args.some((arg, i, all) => arg === flag && all[i + 1] === source && all[i + 2] === destination);
}

describe("bwrap 启动计划", () => {
  it("电脑任务用受管 work/output/tmp，保护整个 host-work，并拒绝无沙箱降级", async () => {
    const f = await fixture();
    const hostWorkRoot = path.join(f.base, "host-work");
    const env = path.join(hostWorkRoot, "123456abcdef", "env-1");
    const root = path.join(env, "work"), tmpDir = path.join(env, "tmp"), outputDir = path.join(env, "output");
    await Promise.all([root, tmpDir, outputDir].map((dir) => mkdir(dir, { recursive: true })));
    const cfg = { ...f.config, root, tmpDir, outputDir, hostWorkRoot, preset: "full_access" as const };
    const plan = await buildSandboxLaunch(cfg, f.input);
    expect(hasMount(plan, "--ro-bind", hostWorkRoot)).toBe(true);
    expect(plan.args.indexOf(hostWorkRoot)).toBeLessThan(plan.args.lastIndexOf(outputDir));
    for (const dir of [root, tmpDir, outputDir]) expect(hasMount(plan, "--bind", dir)).toBe(true);
    expect(plan.args).toContain("--unshare-net");
    await expect(buildSandboxLaunch({ ...cfg, outputDir: f.outputDir }, f.input)).rejects.toThrow("不属于当前");
    await expect(buildSandboxLaunch(cfg, { ...f.input, bwrapPath: undefined })).rejects.toThrow("不能降级");
    if (process.platform === "linux") {
      await expect(parseToolHostConfig({ protocolVersion: 1, config: cfg })).resolves.toMatchObject({ hostWorkRoot, outputDir });
      await expect(parseToolHostConfig({ protocolVersion: 1, config: { ...cfg, sandboxed: false } })).rejects.toThrow("需要已验证");
    }
  });
  it("已有 sandboxed 字段不能替代实际探测，候选和环境不可被调用方改写", async () => {
    const f = await fixture(); const plan = await buildSandboxLaunch(f.config, f.input);
    expect(plan).toMatchObject({ mode: "bwrap", sandboxed: false, effectiveNetwork: true, requiresProbe: true });
    expect(requiresApproval({ preset: f.config.preset, sandboxed: plan.sandboxed }, "run")).toBe(true);
    expect(Object.isFrozen(plan)).toBe(true); expect(Object.isFrozen(plan.args)).toBe(true); expect(Object.isFrozen(plan.env)).toBe(true);
    f.config.network = true; f.config.env.PATH = "/changed"; f.config.denyRead.length = 0;
    expect(plan.args).toContain("--unshare-net"); expect(plan.env.PATH).toBe("/usr/bin:/bin");
  });
  it("受限可写档只恢复明确的工作区、私有临时目录、Node和入口", async () => {
    const f = await fixture(); const plan = await buildSandboxLaunch(f.config, f.input);
    expect(hasMount(plan, "--ro-bind", "/")).toBe(true);
    expect(hasMount(plan, "--bind", f.root)).toBe(true); expect(hasMount(plan, "--bind", f.tmpDir)).toBe(true);
    expect(hasMount(plan, "--ro-bind", f.input.entryPath)).toBe(true);
    expect(plan.args).toEqual(expect.arrayContaining(["--unshare-pid", "--new-session", "--die-with-parent", "--unshare-net", "--clearenv"]));
    expect(plan.env.TMPDIR).toBe(f.tmpDir); expect(hasMount(plan, "--bind", "/tmp")).toBe(false);
    expect(plan.args.slice(-2)).toEqual([f.input.nodePath, f.input.entryPath]);
  });
  it("只读档不恢复可写工作区，完整输出仍可写私有临时目录", async () => {
    const f = await fixture(); f.config.preset = "read_only";
    const plan = await buildSandboxLaunch(f.config, f.input);
    expect(hasMount(plan, "--bind", f.root)).toBe(false); expect(hasMount(plan, "--ro-bind", f.root)).toBe(true);
    expect(hasMount(plan, "--bind", f.tmpDir)).toBe(true);
  });
  it("完全访问仍只读保护平台目录，并在其后遮盖秘密", async () => {
    const f = await fixture(); f.config.preset = "full_access"; f.config.network = true;
    const plan = await buildSandboxLaunch(f.config, f.input);
    expect(hasMount(plan, "--bind", "/")).toBe(true); expect(hasMount(plan, "--ro-bind", f.data)).toBe(true);
    expect(plan.args).not.toContain("--unshare-net");
    expect(plan.args.indexOf(f.data)).toBeLessThan(plan.args.indexOf("--ro-bind-data"));
    expect(plan.args.slice(plan.args.indexOf("--ro-bind-data") - 2, plan.args.indexOf("--ro-bind-data") + 3)).toEqual(["--perms", "000", "--ro-bind-data", "3", f.secret]);
    expect(plan.extraStdio).toEqual(["pipe"]);
  });
  it("目录拒读先遮盖父项，不重新挂出它下面的文件", async () => {
    const f = await fixture(); f.config.denyRead = [f.secret, f.data];
    const plan = await buildSandboxLaunch(f.config, f.input);
    expect(plan.args).not.toContain("--ro-bind-data"); expect(plan.extraStdio).toEqual([]);
    const mask = plan.args.lastIndexOf("--tmpfs");
    expect(plan.args.slice(mask - 2, mask + 4)).toEqual(["--perms", "000", "--tmpfs", f.data, "--remount-ro", f.data]);
  });
  it.skipIf(process.platform === "win32")("/tmp 内的 Node、入口和 HOME 在遮盖后按明确路径恢复", async () => {
    const f = await fixture(); const nodePath = path.join(f.install, "node"); await copyFile(process.execPath, nodePath); await chmod(nodePath, 0o700);
    const plan = await buildSandboxLaunch(f.config, { ...f.input, nodePath });
    expect(hasMount(plan, "--ro-bind", nodePath)).toBe(true);
    expect(hasMount(plan, "--ro-bind", f.home)).toBe(true);
    expect(plan.args.indexOf("--tmpfs")).toBeLessThan(plan.args.indexOf(nodePath));
  });
  it("不继承平台凭据，拒绝调用方夹带非白名单变量或大小写重复", async () => {
    const f = await fixture(); const plan = await buildSandboxLaunch(f.config, f.input);
    expect(Object.keys(plan.env).sort()).toEqual(["HOME", "PATH", "TMPDIR"]);
    await expect(buildSandboxLaunch({ ...f.config, env: { OPENAI_API_KEY: "synthetic-value" } }, f.input)).rejects.toMatchObject({ code: "invalid_config" });
    await expect(buildSandboxLaunch({ ...f.config, env: { PATH: "/bin", Path: "/other" } }, f.input)).rejects.toMatchObject({ code: "invalid_config" });
    await expect(buildSandboxLaunch({ ...f.config, env: { NODE_OPTIONS: "--inspect" } }, f.input)).rejects.toMatchObject({ code: "invalid_config" });
  });
});

describe("路径冲突与计划过期", () => {
  it("缺少保护路径时严格失败，而非忽略清单", async () => {
    const f = await fixture(); const missing = path.join(f.base, "missing");
    for (const name of ["denyRead", "denyWrite"] as const) await expect(buildSandboxLaunch({ ...f.config, [name]: [missing] }, f.input)).rejects.toThrow("不能忽略");
  });
  it.skipIf(process.platform === "win32")("保护清单支持 Unix socket，写保护也遮盖而非允许向服务发消息", async (context) => {
    const f = await fixture(), server = createServer(), socket = path.join(f.base, "control.sock");
    try {
      await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socket, resolve); });
      for (const name of ["denyRead", "denyWrite"] as const) {
        const config = { ...f.config, denyRead: [], denyWrite: [], [name]: [socket] };
        const plan = await buildSandboxLaunch(config, f.input);
        expect(plan.args).toContain("--ro-bind-data"); expect(plan.args).toContain(socket);
        expect(hasMount(plan, "--ro-bind", socket)).toBe(false);
        expect((await buildSandboxLaunch(config, { ...f.input, bwrapPath: undefined })).mode).toBe("none");
      }
      await expect(buildSandboxLaunch(f.config, { ...f.input, nodePath: socket })).rejects.toMatchObject({ code: "invalid_config" });
      await expect(buildSandboxLaunch({ ...f.config, root: socket }, f.input)).rejects.toMatchObject({ code: "invalid_config" });
    } catch (error) {
      if (!server.listening && error && typeof error === "object" && "code" in error && ["EPERM", "EACCES"].includes(String(error.code))) return context.skip();
      throw error;
    } finally {
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
  it("拒绝保护项覆盖工作区，包括根目录与符号链接别名", async () => {
    const f = await fixture(); const alias = path.join(f.base, "alias"); await symlink(f.root, alias, "dir");
    for (const item of ["/", f.root, alias]) await expect(buildSandboxLaunch({ ...f.config, denyRead: [item] }, f.input)).rejects.toThrow("冲突");
  });
  it("拒绝临时目录和工作区重叠、输出逃逸或入口被遮盖", async () => {
    const f = await fixture();
    await expect(buildSandboxLaunch({ ...f.config, tmpDir: f.root }, f.input)).rejects.toThrow("重叠");
    await expect(buildSandboxLaunch({ ...f.config, outputDir: f.root }, f.input)).rejects.toThrow("outputDir");
    await expect(buildSandboxLaunch({ ...f.config, denyRead: [f.install] }, f.input)).rejects.toThrow("入口");
    await expect(buildSandboxLaunch({ ...f.config, denyWrite: [f.tmpDir] }, f.input)).rejects.toThrow("冲突");
    const entry = path.join(f.root, "host.cjs"); await writeFile(entry, "");
    await expect(buildSandboxLaunch(f.config, { ...f.input, entryPath: entry })).rejects.toThrow("入口");
  });
  it("输出目录的软链接必须仍位于私有临时目录内", async () => {
    const f = await fixture(); const alias = path.join(f.tmpDir, "outside"); await symlink(f.root, alias, "dir");
    await expect(buildSandboxLaunch({ ...f.config, outputDir: alias }, f.input)).rejects.toThrow("outputDir");
  });
  it("敏感路径或入口替换后不能复用计划，复制的计划也不能冒充证明", async () => {
    const f = await fixture(); const plan = await buildSandboxLaunch(f.config, f.input);
    await expect(revalidateSandboxLaunch(plan)).resolves.toBeUndefined();
    await expect(revalidateSandboxLaunch({ ...plan })).rejects.toThrow("不是本模块");
    await rename(f.secret, `${f.secret}.old`); await writeFile(f.secret, "replacement");
    await expect(revalidateSandboxLaunch(plan)).rejects.toThrow("身份");
    await expect(spawnSandboxLaunch(plan)).rejects.toThrow("身份");
    expect((await probeSandboxLaunch({ ...plan })).ok).toBe(false);
  });
  it("原有inode内容变更也会使入口证明失效", async () => {
    const f = await fixture(); const plan = await buildSandboxLaunch(f.config, f.input);
    await writeFile(f.input.entryPath, "changed entry contents");
    await expect(revalidateSandboxLaunch(plan)).rejects.toThrow("身份");
  });
});

describe("未隔离降级与实际探测", () => {
  it.each(["win32", "darwin"] as const)("%s 回退明确联网可达，config.sandboxed 无效", async (platform) => {
    const f = await fixture(); const plan = await buildSandboxLaunch(f.config, { ...f.input, platform });
    expect(plan).toMatchObject({ mode: "none", sandboxed: false, effectiveNetwork: true, requiresProbe: false });
    expect(plan.args).toEqual([f.input.entryPath]);
    for (const preset of ["read_only", "ask", "workspace_write"] as const) expect(requiresApproval({ preset, sandboxed: plan.sandboxed }, "run")).toBe(true);
    expect(requiresApproval({ preset: "full_access", sandboxed: plan.sandboxed }, "run")).toBe(false);
  });
  it("缺少 bwrap 是明确降级，仍不能跳过敏感路径冲突", async () => {
    const f = await fixture(); const plan = await buildSandboxLaunch(f.config, { ...f.input, bwrapPath: undefined });
    expect(plan).toMatchObject({ mode: "none", sandboxed: false, effectiveNetwork: true });
    await expect(buildSandboxLaunch({ ...f.config, denyRead: [f.root] }, { ...f.input, bwrapPath: undefined })).rejects.toThrow("冲突");
  });
  it.skipIf(process.platform === "win32")("额外的空文件FD确实存在，并保留stdin给JSONRPC", async () => {
    const f = await fixture();
    const secondSecret = path.join(f.data, "other"); await writeFile(secondSecret, "synthetic secret two"); f.config.denyRead.push(secondSecret);
    await writeFile(f.input.bwrapPath, `#!${process.execPath}\nconst fs=require('node:fs');const args=process.argv.slice(2);const fds=[];for(let i=0;i<args.length;i++){if(args[i]==='--ro-bind-data')fds.push(fs.readFileSync(Number(args[i+1])).length)}process.stdout.write(JSON.stringify({fds,stdin:fs.readFileSync(0,'utf8')}));\n`, { mode: 0o700 });
    const plan = await buildSandboxLaunch(f.config, f.input);
    const child = await spawnSandboxLaunch(plan);
    const output = await new Promise<string>((resolve, reject) => {
      let out = "", err = "";
      const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("额外 FD 或 JSON-RPC stdin 未在限时内完成")); }, 5000);
      child.stdout?.on("data", (data) => { out += String(data); }); child.stderr?.on("data", (data) => { err += String(data); });
      child.once("error", (error) => { clearTimeout(timer); reject(error); });
      child.once("close", (code) => { clearTimeout(timer); if (code === 0) resolve(out); else reject(new Error(err)); });
      child.stdin?.end('{"jsonrpc":"2.0"}\n');
    });
    expect(JSON.parse(output)).toEqual({ fds: [0, 0], stdin: '{"jsonrpc":"2.0"}\n' });
  });
  it("实际启动失败只报告失败，不返回偷偷放宽的启动命令", async () => {
    const f = await fixture(); const plan = await buildSandboxLaunch(f.config, f.input);
    const result = await probeSandboxLaunch(plan);
    expect(result).toMatchObject({ ok: false, reason: expect.stringContaining("bwrap 探测不可用") });
    expect(result).not.toHaveProperty("launch"); expect(plan.sandboxed).toBe(false); expect(plan.requiresProbe).toBe(true);
    expect(await readFile(f.secret, "utf8")).toBe("synthetic secret");
  });
  it.skipIf(process.platform !== "linux")("真实 bwrap 在当前机器返回能力或明确不可用原因", async (context) => {
    if (!(await access("/usr/bin/bwrap").then(() => true, () => false))) return context.skip();
    const f = await fixture(); const plan = await buildSandboxLaunch(f.config, { ...f.input, bwrapPath: "/usr/bin/bwrap" });
    const result = await probeSandboxLaunch(plan);
    if (!result.ok) {
      expect(result.reason).toMatch(/namespace|Operation not permitted|Permission denied|权限|命名空间/i);
      expect(plan.sandboxed).toBe(false); return;
    }
    expect(result.launch).toMatchObject({ sandboxed: true, requiresProbe: false, effectiveNetwork: false });
    await expect(revalidateSandboxLaunch(result.launch)).resolves.toBeUndefined();
    // 探测成功也不会替另一份（甚至内容相同的）候选出具证明。
    const other = await buildSandboxLaunch(f.config, { ...f.input, bwrapPath: "/usr/bin/bwrap" }); expect(other.sandboxed).toBe(false);
  });
});
