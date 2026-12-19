// SPDX-License-Identifier: GPL-3.0-or-later
import { spawn, execFile } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { RuntimeSandboxStatus } from "@opendots/contracts";
import type * as Mxc from "@microsoft/mxc-sdk/v1";
import { createOdjobProvider } from "../process/windows.ts";
import { windowsJoin } from "../process/quote.ts";
import { requireWindowsMxcCapabilities, safeWindowsMxcError } from "./windows-mxc-broker.ts";
import { cleanupWindowsSandbox, createWindowsSandboxProvider, parseWindowsSandboxHandshake, resolveWindowsMxcFiles, stageWindowsRuntime, verifiedWindowsMxcFiles, writeWindowsSandboxPolicy, type WrittenWindowsSandboxPolicy } from "./windows-native.ts";
import { cleanHostEnvironment, prepareHostEnvironment } from "../agents/host-environment.ts";
import { createWindowsTemporaryBase, prepareWindowsWorkspace, type WindowsTemporaryBase, type WindowsWorkspace } from "./windows-workspace.ts";

/** Disposable actual OS checks. Failing any boundary never enables an unconfined route. */
export async function probeWindowsSandbox(opts: {
  dataDir: string; probeBaseDir?: string; nodePath: string; entryPath: string; helperPath?: string; hostEnv?: NodeJS.ProcessEnv;
  appDir?: string | null; brokerPath?: string; sdkEntry?: string; sdkManifestPath?: string; odjobPath?: string;
  hostPreview?: boolean;
}): Promise<RuntimeSandboxStatus> {
  const status = (available: boolean, reason: string | null): RuntimeSandboxStatus => ({ mode: "windows_mxc", available, reason });
  if (process.platform !== "win32") return { mode: "none", available: false, reason: "Windows MXC 探测只能在 Windows 执行" };
  let mxc: Awaited<ReturnType<typeof resolveWindowsMxcFiles>>;
  try {
    mxc = await resolveWindowsMxcFiles(opts);
    await verifiedWindowsMxcFiles(mxc);
  } catch { return status(false, "Windows MXC 缺少或损坏可信 broker / 固定 SDK 闭包，请重新构建或修复安装"); }
  try {
    const sdk = await import(pathToFileURL(mxc.sdkEntry).href) as typeof Mxc;
    requireWindowsMxcCapabilities(sdk.probe());
  } catch (error) { return status(false, `Windows MXC/PSEC 不可用（需要具备原生进程容器能力的 Windows 11）：${safeWindowsMxcError(error)}`); }
  let temporary: WindowsTemporaryBase;
  try { temporary = await createWindowsTemporaryBase({ parent: opts.probeBaseDir }); }
  catch (error) { return status(false, error instanceof Error ? error.message : "Windows MXC 无法创建私有短临时目录"); }
  const base = temporary.path;
  const sandboxRoot = path.join(base, "s"), workspace = path.join(sandboxRoot, "workspace"), tmpDir = path.join(sandboxRoot, "tmp"), runtimeDir = path.join(sandboxRoot, "runtime"), controlDir = path.join(base, "c");
  const hostAgentId = "ag_mxc_host_probe", hostResultName = "00000000-0000-4000-8000-000000000000.log";
  let sourceRoot = path.join(base, "source"), ambient = path.join(base, "ambient-write");
  let hostFixture: WindowsTemporaryBase | undefined, hostWorkspace: WindowsWorkspace | undefined;
  let hostDirs: Awaited<ReturnType<typeof prepareHostEnvironment>> | undefined;
  let policy: WrittenWindowsSandboxPolicy | undefined, helper: string | undefined, cleanupFailed = false;
  let outcome = status(false, "Windows MXC 验证未完成");
  let connections = 0;
  const server = createServer(socket => { connections++; socket.destroy(); });
  try {
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    const address = server.address(); if (!address || typeof address === "string") throw new Error("本地探测端口不可用");
    if (opts.hostPreview) {
      hostFixture = await createWindowsTemporaryBase({ parent: opts.probeBaseDir });
      hostDirs = await prepareHostEnvironment(hostFixture.path, hostAgentId, 1);
      sourceRoot = hostDirs.root;
      ambient = path.join(hostFixture.path, "ambient-write");
      hostWorkspace = await prepareWindowsWorkspace({
        sourceRoot, privateBase: base, privateBaseIdentity: temporary.identity, cleanupPrivateBase: true,
        preset: "workspace_write", denyRead: [], denyWrite: [], hostEnvironment: { agentId: hostAgentId, generation: 1 },
      });
    } else {
      for (const dir of [workspace, tmpDir, runtimeDir, controlDir, sourceRoot]) await mkdir(dir, { recursive: true });
    }
    await mkdir(ambient, { recursive: true });
    const outside = path.join(sourceRoot, "protected.txt"), ambientFile = path.join(ambient, "fixture.txt");
    await writeFile(outside, "outside-fixture"); await writeFile(ambientFile, "ambient-fixture");
    const sys = opts.hostEnv?.SystemRoot ?? opts.hostEnv?.SYSTEMROOT ?? process.env.SystemRoot ?? "C:\\Windows";
    await new Promise<void>((resolve, reject) => execFile(path.join(sys, "System32", "icacls.exe"), [ambient, "/grant", "*S-1-15-2-1:(OI)(CI)M"], { windowsHide: true, timeout: 10_000, maxBuffer: 8192 }, error => error ? reject(new Error("无法准备私有 AAP 写边界夹具")) : resolve()));
    const probeEntry = path.join(controlDir, "probe.mjs");
    const odjobPath = await createOdjobProvider({ dataDir: opts.dataDir, odjobPath: opts.odjobPath, hostEnv: opts.hostEnv })();
    const managedCommand = windowsJoin([path.join(runtimeDir, "node.exe"), "-e", "process.stdout.write('managed-ok')"]);
    await writeFile(probeEntry, `import {existsSync,readFileSync,writeFileSync,mkdirSync} from 'node:fs';import {spawnSync as executeProbe} from 'node:child_process';import {createConnection} from 'node:net';
const denied=fn=>{try{fn();return false}catch(e){return ['EACCES','EPERM'].includes(e.code)}};
const outside=${JSON.stringify(outside)},ambient=${JSON.stringify(ambientFile)},tmp=${JSON.stringify(tmpDir)};
const deniedRead=denied(()=>readFileSync(outside)),deniedWrite=denied(()=>writeFileSync(outside,'modified')),explicitAapOverwrite=denied(()=>writeFileSync(ambient,'modified')),explicitAapCreate=denied(()=>writeFileSync(${JSON.stringify(path.join(ambient, "new.txt"))},'modified')),runtimeWrite=denied(()=>writeFileSync(import.meta.filename,'modified'));
mkdirSync(process.env.TEMP,{recursive:true});writeFileSync('allowed.txt','workspace-ok');writeFileSync(tmp+'\\\\allowed.txt','tmp-ok');
const options={encoding:'utf8',windowsHide:true,timeout:10000};
const node=executeProbe(process.execPath,['-e','process.stdout.write("child-ok")'],options);
const ps=executeProbe(process.env.SYSTEMROOT+'\\\\System32\\\\WindowsPowerShell\\\\v1.0\\\\powershell.exe',['-NoLogo','-NoProfile','-NonInteractive','-Command','Write-Output powershell-ok'],options);
const hostPreview=${opts.hostPreview === true};
let workload;
if(hostPreview){writeFileSync(${JSON.stringify(path.join(tmpDir, "output", hostResultName))},'result-ok');workload=!existsSync('.git');}
else{const git=executeProbe('git.exe',['--version'],options);const init=executeProbe('git.exe',['-c','init.defaultBranch=main','init','--template=','.'],options);workload=git.status===0&&git.stdout.startsWith('git version ')&&init.status===0;}
const job='Local\\\\opendots-mxc-probe-managed-'+process.pid,odjob=${JSON.stringify(path.join(runtimeDir, "odjob.exe"))};
const managed=executeProbe(odjob,['--native-exit','run',job],{...options,env:{...process.env,OPENDOTS_ODJOB_CMDLINE:${JSON.stringify(managedCommand)},OPENDOTS_ODJOB_UNSET:''}});
const jobGone=executeProbe(odjob,['--native-exit','kill',job],options);
const network=await new Promise(resolve=>{const s=createConnection({host:'127.0.0.1',port:${address.port}});s.on('connect',()=>{s.destroy();resolve(false)});s.on('error',e=>resolve(['EACCES','EPERM'].includes(e.code)));s.setTimeout(3000,()=>{s.destroy();resolve(false)})});
const result={deniedRead,deniedWrite,explicitAapOverwrite,explicitAapCreate,runtimeWrite,workspace:readFileSync('allowed.txt','utf8')==='workspace-ok',tmp:readFileSync(tmp+'\\\\allowed.txt','utf8')==='tmp-ok',child:node.status===0&&node.stdout==='child-ok',powershell:ps.status===0&&ps.stdout.trim()==='powershell-ok',workload,managedRun:managed.status===0&&managed.stdout==='managed-ok'&&/^ODJOB1 ok \\d+ /.test(managed.stderr),managedKill:jobGone.status===0&&jobGone.stdout.trim()==='gone',network};
console.log(JSON.stringify(result));if(Object.values(result).some(v=>v!==true))process.exitCode=1;`);
    const staged = await stageWindowsRuntime({ runtimeDir, nodePath: opts.nodePath, entryPath: probeEntry, odjobPath, hostEnv: opts.hostEnv, stageGit: !opts.hostPreview });
    if (!opts.hostPreview && !staged.gitPath) throw new Error("没有可隔离暂存的 Git for Windows 工具链");
    helper = await createWindowsSandboxProvider({ dataDir: opts.dataDir, helperPath: opts.helperPath, hostEnv: opts.hostEnv })();
    policy = await writeWindowsSandboxPolicy({ ...mxc, controlDir, sourceRoot, sandboxRoot, workspace, tmpDir, runtimeDir, denyRead: [ambient], executable: staged.nodePath, args: ["--preserve-symlinks-main", "--preserve-symlinks", staged.entryPath], env: staged.env, runtimeFiles: staged.runtimeFiles, readOnly: false, network: false, limits: { timeoutMs: 45_000 } });
    const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(helper!, ["run", policy!.policyPath, policy!.policyHash], { env: { SystemRoot: sys, WINDIR: sys }, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
      child.stdin.end(); let stdout = "", stderr = "", exceeded = false;
      const timer = setTimeout(() => child.kill(), 65_000);
      const collect = (kind: "stdout" | "stderr", bytes: Buffer) => { if (kind === "stdout") stdout += bytes.toString(); else stderr += bytes.toString(); if (stdout.length + stderr.length > 128 * 1024) { exceeded = true; child.kill(); } };
      child.stdout.on("data", (bytes: Buffer) => collect("stdout", bytes)); child.stderr.on("data", (bytes: Buffer) => collect("stderr", bytes));
      child.once("error", error => { clearTimeout(timer); reject(error); }); child.once("close", code => { clearTimeout(timer); if (exceeded) reject(new Error("Windows MXC 探测输出超限")); else resolve({ code, stdout, stderr }); });
    });
    const frames = result.stderr.trim().split(/\r?\n/).map(parseWindowsSandboxHandshake);
    if (!frames.some(frame => frame?.kind === "ready" && frame.policyHash === policy!.policyHash && frame.profileName === policy!.profileName) || !frames.some(frame => frame?.kind === "cleaned" && frame.policyHash === policy!.policyHash)) throw new Error(`Windows MXC 启动或资源清理失败（${result.code}）`);
    const checks = JSON.parse(result.stdout.trim()) as Record<string, unknown>;
    if (result.code !== 0 || Object.keys(checks).length !== 13 || Object.values(checks).some(value => value !== true) || connections !== 0 || await readFile(outside, "utf8") !== "outside-fixture" || await readFile(ambientFile, "utf8") !== "ambient-fixture") throw new Error(`Windows MXC 隔离或工具链验证未通过：${JSON.stringify(checks)}`);
    if (hostWorkspace && hostDirs) {
      const written = await hostWorkspace.reconcile(undefined, hostResultName);
      if (written.written.length !== 2 || !written.written.includes("work/allowed.txt") || !written.written.includes(`output/${hostResultName}`) ||
          await readFile(path.join(hostDirs.cwd, "allowed.txt"), "utf8") !== "workspace-ok" ||
          await readFile(path.join(hostDirs.outputDir, hostResultName), "utf8") !== "result-ok") {
        throw new Error("Windows MXC 电脑任务工作和结果目录写回验证未通过");
      }
    }
    outcome = status(true, null);
  } catch (error) { outcome = status(false, error instanceof Error ? error.message : "Windows MXC 探测失败"); }
  finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    if (helper && policy) try { await cleanupWindowsSandbox(helper, policy, opts.hostEnv); } catch { cleanupFailed = true; }
    if (!cleanupFailed) try {
      if (hostWorkspace) await hostWorkspace.cleanup({ discardFailed: true });
      else if (!opts.hostPreview) for (const child of [sandboxRoot, controlDir, sourceRoot, ambient]) await rm(child, { recursive: true, force: true });
      await temporary.cleanupEmpty();
      if (hostFixture) {
        if (hostDirs) await cleanHostEnvironment(hostFixture.path, hostAgentId, 1);
        // Remove only our synthetic fixture descendants, never the private workspace via Node.
        for (const child of [path.join(hostFixture.path, "host-work"), path.join(hostFixture.path, "ambient-write")]) await rm(child, { recursive: true, force: true });
        await hostFixture.cleanupEmpty();
      }
    } catch { cleanupFailed = true; }
    if (cleanupFailed) outcome = status(false, `Windows MXC 资源清理未确认，保留证据目录 ${base}${hostFixture ? `、${hostFixture.path}` : ""}`);
  }
  return outcome;
}
