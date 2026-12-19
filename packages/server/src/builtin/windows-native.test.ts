// SPDX-License-Identifier: GPL-3.0-or-later
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, link, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cleanupWindowsSandbox, createWindowsSandboxProvider, probeWindowsSandbox, resolveWindowsMxcDeniedPaths, resolveWindowsMxcFiles, writeWindowsSandboxPolicy, type WrittenWindowsSandboxPolicy } from "./windows-native.ts";

const digest = (bytes: string | Buffer): string => createHash("sha256").update(bytes).digest("hex");
describe.skipIf(process.platform !== "win32")("Windows builtin resource Job（实际进程，无模型）", () => {
  let base: string, helper: string;
  const env = { SystemRoot: process.env.SystemRoot ?? "C:\\Windows", WINDIR: process.env.SystemRoot ?? "C:\\Windows" };
  beforeAll(async () => { base = await mkdtemp(path.join(tmpdir(), "opendots-native-resource-")); helper = await createWindowsSandboxProvider({ dataDir: base })(); }, 60_000);
  afterAll(async () => { if (base) await rm(base, { recursive: true, force: true }); });

  async function fixture(brokerSource: string, timeoutMs = 10_000, resourceLimits: { memoryMiB?: number; maxProcesses?: number } = {}): Promise<WrittenWindowsSandboxPolicy> {
    const root = await mkdtemp(path.join(base, "generation-"));
    const sandboxRoot = path.join(root, "sandbox"), workspace = path.join(sandboxRoot, "workspace"), tmpDir = path.join(sandboxRoot, "tmp"), runtimeDir = path.join(sandboxRoot, "runtime"), controlDir = path.join(root, "control"), sourceRoot = path.join(root, "original");
    const sdkRoot = path.join(root, "trusted"), sdkEntry = path.join(sdkRoot, "node_modules", "@microsoft", "mxc-sdk", "dist", "v1", "index.js"), sdkPackage = path.resolve(path.dirname(sdkEntry), "..", "..", "package.json"), sdkManifestPath = path.join(sdkRoot, "manifest.json"), brokerPath = path.join(root, "broker.mjs");
    for (const directory of [workspace, tmpDir, runtimeDir, controlDir, sourceRoot, path.dirname(sdkEntry)]) await mkdir(directory, { recursive: true });
    await copyFile(process.execPath, path.join(runtimeDir, "node.exe")); await writeFile(path.join(runtimeDir, "entry.mjs"), "// native resource test fixture\n");
    await writeFile(brokerPath, brokerSource); await writeFile(sdkEntry, "// resource-only fixture; actual MXC checked separately\n"); await writeFile(sdkPackage, JSON.stringify({ name: "@microsoft/mxc-sdk", version: "1.2.0", type: "module" }));
    const sdkFiles = Object.fromEntries(await Promise.all([sdkEntry, sdkPackage].map(async file => [path.relative(sdkRoot, file), digest(await readFile(file))])));
    await writeFile(sdkManifestPath, JSON.stringify({ version: 1, sdkVersion: "1.2.0", root: ".", files: sdkFiles }));
    const runtimeFiles = Object.fromEntries(await Promise.all(["node.exe", "entry.mjs"].map(async file => [file, digest(await readFile(path.join(runtimeDir, file)))])));
    return writeWindowsSandboxPolicy({ controlDir, sourceRoot, sandboxRoot, workspace, tmpDir, runtimeDir, brokerPath, sdkEntry, sdkManifestPath, executable: path.join(runtimeDir, "node.exe"), args: [path.join(runtimeDir, "entry.mjs")], env: { SYSTEMROOT: env.SystemRoot, WINDIR: env.WINDIR, PATH: runtimeDir }, runtimeFiles, readOnly: false, network: false, limits: { timeoutMs, ...resourceLimits } });
  }

  function launch(policy: WrittenWindowsSandboxPolicy) {
    const child = spawn(helper, ["run", policy.policyPath, policy.policyHash], { env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let stdout = "", stderr = "";
    child.stdout.on("data", bytes => { stdout += bytes.toString(); }); child.stderr.on("data", bytes => { stderr += bytes.toString(); }); child.stdin.end();
    const exited = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => { child.once("error", reject); child.once("close", code => resolve({ code, stdout, stderr })); });
    return { child, exited, stdout: () => stdout };
  }

  it("显式版本区别于旧 LPAC helper", async () => {
    const version = await new Promise<string>((resolve, reject) => execFile(helper, ["--version"], { env, windowsHide: true }, (error, stdout) => error ? reject(error) : resolve(stdout.trim())));
    expect(version).toBe("ODSANDBOX 2");
  });

  it("不存在的保护路径扩大到最近真实父目录，未来新建文件仍在拒绝边界内", async () => {
    const root = await mkdtemp(path.join(base, "protected-parent-"));
    const child = path.join(root, "future", "secret.json");
    expect(await resolveWindowsMxcDeniedPaths([child, root, path.join(root, "other.json")])).toEqual([root]);
    await mkdir(path.dirname(child)); await writeFile(child, "synthetic");
    expect(await resolveWindowsMxcDeniedPaths([child])).toEqual([child]);
    await expect(resolveWindowsMxcDeniedPaths([path.join(path.parse(base).root, `opendots-no-parent-${Date.now()}`, "secret")])).rejects.toThrow(/可信父目录/);
  });

  it("正常退出也先结束 detached 后代，再报告 cleaned", async () => {
    const policy = await fixture("import {spawn} from 'node:child_process';const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore',windowsHide:true});child.unref();console.log(child.pid);");
    const result = await launch(policy).exited;
    expect(result.code, result.stderr).toBe(0); expect(() => process.kill(Number(result.stdout.trim()), 0)).toThrow();
    expect(result.stderr).toContain(`ODSANDBOX1 cleaned ${policy.policyHash}`); await cleanupWindowsSandbox(helper, policy, env);
  }, 30_000);

  it("资源存活时限结束后清空整棵 Job", async () => {
    const policy = await fixture("console.log(process.pid);setInterval(()=>{},100)", 1000);
    const result = await launch(policy).exited;
    expect(result.code, result.stderr).toBe(124); expect(result.stderr).toContain(`ODSANDBOX1 timeout ${policy.policyHash}`);
    expect(() => process.kill(Number(result.stdout.trim()), 0)).toThrow(); await cleanupWindowsSandbox(helper, policy, env);
  });

  it("原生 active-process 上限拒绝多余子进程", async () => {
    const policy = await fixture("import {spawn} from 'node:child_process';const a=spawn(process.execPath,['-e','setInterval(()=>{},100)'],{stdio:'ignore',windowsHide:true});await new Promise((resolve,reject)=>{a.once('spawn',resolve);a.once('error',reject)});a.unref();let blocked=false;try{const b=spawn(process.execPath,['-e','setInterval(()=>{},100)'],{stdio:'ignore',windowsHide:true});blocked=await new Promise(resolve=>{b.once('error',()=>resolve(true));b.once('spawn',()=>{b.unref();resolve(false)})})}catch{blocked=true}console.log(JSON.stringify({blocked,pid:a.pid}));", 10_000, { maxProcesses: 2 });
    const result = await launch(policy).exited; expect(result.code, result.stderr).toBe(0);
    const evidence = JSON.parse(result.stdout); expect(evidence.blocked).toBe(true); expect(() => process.kill(evidence.pid, 0)).toThrow();
  });

  it("原生内存上限阻止超限提交", async () => {
    const policy = await fixture("console.log('allocation-start');try{const data=Buffer.alloc(256*1024*1024,1);console.log('unexpected-allocation-'+data.length)}catch{console.log('allocation-limited')}", 10_000, { memoryMiB: 128 });
    const result = await launch(policy).exited;
    expect(result.stdout).toContain("allocation-start"); expect(result.stdout).not.toContain("unexpected-allocation");
    expect(result.code !== 0 || result.stdout.includes("allocation-limited")).toBe(true);
  });

  it("强杀 resource helper 时 KillOnClose 生效，恢复检查不会误报 live Job 已结束", async () => {
    const policy = await fixture("console.log(process.pid);setInterval(()=>{},100)"); const run = launch(policy);
    const deadline = Date.now() + 10_000;
    while (!/^\d+\r?\n/.test(run.stdout())) { if (run.child.exitCode !== null || Date.now() >= deadline) throw new Error("resource fixture did not start"); await new Promise(resolve => setTimeout(resolve, 20)); }
    const pid = Number(run.stdout().trim());
    await expect(cleanupWindowsSandbox(helper, policy, env)).rejects.toThrow(/清理失败/);
    run.child.kill(); await run.exited;
    const end = Date.now() + 5000; while (Date.now() < end) { try { process.kill(pid, 0); } catch { break; } await new Promise(resolve => setTimeout(resolve, 20)); }
    expect(() => process.kill(pid, 0)).toThrow(); await cleanupWindowsSandbox(helper, policy, env);
  }, 30_000);

  it("运行期间锁住整个 SDK 闭包，包括同文件的硬链接别名", async () => {
    const policy = await fixture("console.log(process.pid);setInterval(()=>{},100)");
    const alias = path.join(path.dirname(policy.policyPath), "sdk-alias.js"); await link(policy.policy.sdkEntry, alias);
    const run = launch(policy);
    try {
      const deadline = Date.now() + 10_000;
      while (!/^\d+\r?\n/.test(run.stdout())) { if (run.child.exitCode !== null || Date.now() >= deadline) throw new Error("resource fixture did not start"); await new Promise(resolve => setTimeout(resolve, 20)); }
      await expect(writeFile(alias, "changed")).rejects.toMatchObject({ code: expect.stringMatching(/^(EBUSY|EACCES|EPERM)$/) });
      await expect(writeFile(policy.policy.brokerPath, "changed")).rejects.toMatchObject({ code: expect.stringMatching(/^(EBUSY|EACCES|EPERM)$/) });
    } finally { run.child.kill(); await run.exited; }
    await cleanupWindowsSandbox(helper, policy, env); await writeFile(alias, "unlocked-after-exit");
  }, 30_000);

  it("重复启动同一策略只拒绝竞争者，不结束已有资源 Job", async () => {
    const policy = await fixture("console.log(process.pid);setInterval(()=>{},100)"); const first = launch(policy);
    try {
      const deadline = Date.now() + 10_000;
      while (!/^\d+\r?\n/.test(first.stdout())) { if (first.child.exitCode !== null || Date.now() >= deadline) throw new Error("resource fixture did not start"); await new Promise(resolve => setTimeout(resolve, 20)); }
      const pid = Number(first.stdout().trim()); const second = await launch(policy).exited;
      expect(second.code).toBe(200); expect(() => process.kill(pid, 0)).not.toThrow(); expect(first.child.exitCode).toBeNull();
    } finally { first.child.kill(); await first.exited; }
    await cleanupWindowsSandbox(helper, policy, env);
  }, 30_000);

  it.each(["runtime", "broker", "sdk"] as const)("%s 内容篡改在执行受信 broker 前拒绝", async target => {
    const policy = await fixture("console.log('must-not-run')");
    const file = target === "runtime" ? path.join(policy.policy.runtimeDir, "entry.mjs") : target === "broker" ? policy.policy.brokerPath : policy.policy.sdkEntry;
    await writeFile(file, "console.log('changed')");
    const result = await launch(policy).exited;
    expect(result.code).toBe(200); expect(result.stdout).toBe(""); expect(result.stderr).not.toContain("ODSANDBOX1 ready");
  });
});

describe.skipIf(process.platform !== "win32")("Windows MXC 实际系统能力（无模型）", () => {
  it("不支持的系统明确 failclosed，支持的系统必须通过完整隔离与工具链探测", async () => {
    const base = await mkdtemp(path.join(tmpdir(), "opendots-mxc-capability-"));
    try {
      const files = await resolveWindowsMxcFiles();
      const sdk = await import(pathToFileURL(files.sdkEntry).href) as typeof import("@microsoft/mxc-sdk/v1");
      const native = sdk.probe();
      const supported = !native.error && native.tier === "base-container" && native.needsDaclAugmentation === false && native.probes.baseContainerSupportsDenyPaths;
      const result = await probeWindowsSandbox({ dataDir: base, probeBaseDir: base, nodePath: process.execPath, entryPath: "unused-generated-probe-entry", ...files });
      expect(result.mode).toBe("windows_mxc");
      if (!supported) {
        expect(result.available).toBe(false); expect(result.reason).toMatch(/MXC\/PSEC 不可用/);
        if (process.env.OPENDOTS_REQUIRE_WINDOWS_MXC === "1") throw new Error(`required Windows MXC capability unavailable: ${result.reason}`);
      } else expect(result.available, result.reason ?? "actual isolation probe").toBe(true);
    } finally { await rm(base, { recursive: true, force: true }); }
  }, 120_000);
});
