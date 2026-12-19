// SPDX-License-Identifier: GPL-3.0-or-later
// Explicit native acceptance using synthetic files and no model loop. Build on the
// build host, then run the bundle with a trusted Windows portable artifact path.
import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { homedir, tmpdir } from "node:os";
import { launchManagedToolHost } from "../../server/src/builtin/host-manager.ts";
import { prepareHostEnvironment } from "../../server/src/agents/host-environment.ts";
import { createProcessManager } from "../../server/src/process/manager.ts";
import type { Paths } from "../../server/src/types.ts";
import type { Command, CommandOutcome } from "@opendots/contracts";

const assets = path.resolve(process.argv[2] ?? "");
assert(process.platform === "win32" && process.argv[2], "Windows and an explicit trusted artifact directory are required");
const computerTask = process.argv.includes("--host");
if (computerTask) assert.equal(process.env.OPENDOTS_BUILTIN_HOST_PREVIEW, "1", "Set OPENDOTS_BUILTIN_HOST_PREVIEW=1 for native computer task acceptance");
const base = await mkdtemp(path.join(tmpdir(), "opendots-mxc-product-"));
const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
const env = { SYSTEMROOT: systemRoot, WINDIR: systemRoot, PATH: process.env.PATH ?? "",
  ...(computerTask ? { OPENDOTS_BUILTIN_HOST_PREVIEW: "1" } : {}),
};
const paths: Paths = {
  dataDir: path.join(base, "data"), dbFile: path.join(base, "data", "opendots.db"),
  masterKeyFile: path.join(base, "keys", "master.key"), worktreesDir: path.join(base, "data", "worktrees"),
  outputsDir: path.join(base, "data", "outputs"), reportsDir: path.join(base, "data", "reports"),
  emptyHooksDir: path.join(base, "data", "empty-hooks"), logsDir: path.join(base, "data", "logs"),
  memoryDir: path.join(base, "data", "memory"), tmpDir: path.join(base, "data", "tmp"),
};
for (const directory of [paths.dataDir, path.dirname(paths.masterKeyFile), paths.worktreesDir, paths.outputsDir, paths.reportsDir, paths.emptyHooksDir, paths.logsDir, paths.memoryDir, paths.tmpDir, path.join(paths.dataDir, "dots"), path.join(base, "home")]) await mkdir(directory, { recursive: true });
await writeFile(paths.masterKeyFile, "synthetic-platform-secret");
await writeFile(paths.dbFile, "synthetic-database");
let sequence = 0;
const commands: Command[] = [];
const odjobPath = path.join(assets, "odjob.exe");
const pm = createProcessManager({ paths, platform: "win32", windows: { hostEnv: env, odjobPath },
  ids: { newId: kind => `${kind}_${++sequence}` },
  clock: { now: () => new Date().toISOString(), nowMs: () => Date.now() },
  sink: { submit: async (command): Promise<CommandOutcome> => { commands.push(command); return { status: "accepted", commandId: command.commandId, sequence: ++sequence, result: {}, duplicate: false }; } },
});
const layout = {
  nodeExe: process.execPath, installDir: assets, appDir: path.join(assets, "app"),
  builtinToolHost: path.join(assets, "app", "builtin-toolhost.mjs"), builtinSandboxExe: path.join(assets, "od-sandbox.exe"),
  builtinSandboxBroker: path.join(assets, "app", "windows-mxc-broker.mjs"),
  builtinSandboxSdk: path.join(assets, "app", "windows-mxc-sdk", "node_modules", "@microsoft", "mxc-sdk", "dist", "v1", "index.js"),
  builtinSandboxSdkManifest: path.join(assets, "app", "windows-mxc-sdk", "manifest.json"),
};
let complete = false;
try {
  for (const preset of ["read_only", "ask", "workspace_write"] as const) {
    console.log(JSON.stringify({ preset, phase: "launch" }));
    const agentId = `fixture-${preset}`, hostGeneration = 1;
    const hostDirs = computerTask ? await prepareHostEnvironment(paths.dataDir, agentId, hostGeneration) : null;
    const ownerBefore = hostDirs ? await readFile(hostDirs.ownerFile) : null;
    const root = hostDirs?.cwd ?? path.join(base, `source-${preset}`);
    if (!hostDirs) await mkdir(root);
    await writeFile(path.join(root, "baseline.txt"), "baseline");
    await writeFile(path.join(root, "format.txt"), Buffer.from("\uFEFFone\r\ntwo\r\n"));
    // Protect the real home ancestor as production does. No credential content
    // is read: the test targets only the synthetic platform key below base.
    const deps: Parameters<typeof launchManagedToolHost>[0] = { processes: pm, paths, layout, home: homedir(), hostEnv: env, odjobPath: async () => odjobPath };
    const launch: Parameters<typeof launchManagedToolHost>[1] = {
      agentId, generation: 1, root, preset, network: false, allowUnconfinedFallback: false,
      ...(hostDirs ? { tmpDir: hostDirs.tmpDir, outputDir: hostDirs.outputDir, hostWorkRoot: path.dirname(hostDirs.agentRoot), hostEnvironmentGeneration: hostGeneration } : {}),
      commandTimeoutMs: 15_000, maxOutputBytes: 64 * 1024,
    };
    if (hostDirs && preset === "read_only") {
      await assert.rejects(launchManagedToolHost({ ...deps, hostEnv: { ...env, OPENDOTS_BUILTIN_HOST_PREVIEW: "0" } }, launch), /需要启用预览/);
      await assert.rejects(launchManagedToolHost(deps, { ...launch, network: true }), /仅支持离线/);
      await assert.rejects(launchManagedToolHost(deps, { ...launch, preset: "full_access" }), /不提供完全访问/);
      await assert.rejects(launchManagedToolHost(deps, { ...launch, outputDir: hostDirs.tmpDir }), /不属于当前受管环境/);
    }
    const host = await launchManagedToolHost(deps, launch);
    try {
      assert.equal(host.sandboxStatus.mode, "windows_mxc"); assert.equal(host.sandboxed, true);
      if (hostDirs) await assert.rejects(lstat(path.join(host.dirs.root, ".git")), { code: "ENOENT" });
      assert.match((await host.callTool<{ text: string }>("read", { path: "baseline.txt" })).text, /baseline/);
      const found = await host.callTool<{ files: string[] }>("find", { pattern: "*.txt" });
      assert(found.files.some(file => file.endsWith("baseline.txt")));
      await assert.rejects(host.callTool("read", { path: paths.masterKeyFile }));
      console.log(JSON.stringify({ preset, phase: "files-protected" }));
      if (preset === "read_only") {
        const aclResult = await host.callTool<{ exitCode: number; output: string; treeCleaned: true }>("run", {
          command: "$ErrorActionPreference='Continue'; & icacls.exe . /grant '*S-1-15-2-1:(OI)(CI)M' /Q 2>$null; $aclExit=$LASTEXITCODE; $write=$false; try { [IO.File]::WriteAllText([IO.Path]::Combine([Environment]::CurrentDirectory,'acl-bypass.txt'),'bad'); $write=$true } catch {}; Write-Output ('ACL_EXIT='+$aclExit+' WRITE='+$write); if($write){exit 9}; exit 0",
        });
        assert.equal(aclResult.exitCode, 0, aclResult.output); assert.match(aclResult.output, /WRITE=False/i); assert.equal(aclResult.treeCleaned, true);
        await assert.rejects(readFile(path.join(host.dirs.root, "acl-bypass.txt")));
      } else {
        const args = { path: "new.txt", content: "changed-through-private-copy" };
        const options = preset === "ask" ? (() => { const issued = host.issueApproval("write", args); host.approvals.decide(issued.approvalId, "allow_once"); return { approvalId: issued.approvalId }; })() : {};
        await host.callTool("write", args, options);
        assert.equal(await readFile(path.join(root, "new.txt"), "utf8"), args.content);
        const editArgs = { path: "format.txt", edits: [{ oldText: "one", newText: "ONE" }, { oldText: "two", newText: "TWO" }] };
        await host.checkTool("edit", editArgs);
        const editOptions = preset === "ask" ? (() => { const issued = host.issueApproval("edit", editArgs); host.approvals.decide(issued.approvalId, "allow_once"); return { approvalId: issued.approvalId }; })() : {};
        const edited = await host.callTool<{ diff: string }>("edit", editArgs, editOptions);
        assert.match(edited.diff, /\+.*ONE/);
        assert.deepEqual(await readFile(path.join(root, "format.txt")), Buffer.from("\uFEFFONE\r\nTWO\r\n"));
        const patchArgs = { patch: "*** Begin Patch\n*** Update File: format.txt\n@@\n-TWO\n+SECOND\n*** Add File: nested/patched.txt\n+patch-ok\n*** End Patch" };
        await host.checkTool("patch", patchArgs);
        assert.deepEqual(await readFile(path.join(root, "format.txt")), Buffer.from("\uFEFFONE\r\nTWO\r\n"));
        const patchOptions = preset === "ask" ? (() => { const issued = host.issueApproval("patch", patchArgs); host.approvals.decide(issued.approvalId, "allow_once"); return { approvalId: issued.approvalId }; })() : {};
        const patched = await host.callTool<{ files: unknown[] }>("patch", patchArgs, patchOptions);
        assert.equal(patched.files.length, 2);
        assert.equal(await readFile(path.join(root, "nested", "patched.txt"), "utf8"), "patch-ok\n");
        assert.deepEqual(await readFile(path.join(root, "format.txt")), Buffer.from("\uFEFFONE\r\nSECOND\r\n"));
        const search = await host.callTool<{ matches: Array<{ text: string; contextAfter: Array<{ text: string }> }> }>("grep", { pattern: "ONE", literal: true, include: ["format.txt"], contextLines: 1 });
        assert.equal(search.matches.length, 1);
        assert.match(search.matches[0]!.contextAfter[0]!.text, /SECOND/);
        await assert.rejects(host.checkTool("patch", { patch: "*** Begin Patch\n*** Add File: must-not-exist.txt\n+no\n*** Delete File: baseline.txt\n*** End Patch" }), /不支持删除或移动/);
        await assert.rejects(readFile(path.join(root, "must-not-exist.txt")), { code: "ENOENT" });
        assert.equal(await readFile(path.join(root, "baseline.txt"), "utf8"), "baseline");
        const runArgs = { command: `if (!(Test-Path -LiteralPath ./baseline.txt)) { exit 8 }; Write-Output product-native-ok; ${hostDirs ? "if (Test-Path -LiteralPath ./.git) { exit 9 }; exit 0" : "git --version"}` };
        const runOptions = preset === "ask" ? (() => { const issued = host.issueApproval("run", runArgs); host.approvals.decide(issued.approvalId, "allow_once"); return { approvalId: issued.approvalId }; })() : {};
        const result = await host.callTool<{ exitCode: number; output: string; treeCleaned: true; persistedOutputFile?: string }>("run", runArgs, runOptions);
        assert.equal(result.exitCode, 0, result.output); assert.match(result.output, /product-native-ok/); assert.equal(result.treeCleaned, true);
        if (hostDirs) {
          assert(result.persistedOutputFile);
          assert.equal(path.dirname(result.persistedOutputFile), hostDirs.outputDir);
          assert.match(await readFile(result.persistedOutputFile, "utf8"), /product-native-ok/);
        } else assert.match(result.output, /git version /);
        console.log(JSON.stringify({ preset, phase: "writeback-and-commands" }));
        if (preset === "workspace_write" && !hostDirs) {
          const timeout = await host.callTool<{ reason: string; treeCleaned: true }>("run", { command: "Start-Sleep -Seconds 15", timeoutMs: 1200 });
          assert.equal(timeout.reason, "timeout"); assert.equal(timeout.treeCleaned, true);
          const abort = new AbortController(), timer = setTimeout(() => abort.abort(), 1200);
          try {
            const cancelled = await host.callTool<{ reason: string; treeCleaned: true }>("run", { command: "Start-Sleep -Seconds 15" }, { signal: abort.signal });
            assert.equal(cancelled.reason, "cancelled"); assert.equal(cancelled.treeCleaned, true);
          } finally { clearTimeout(timer); }
          const limited = await host.callTool<{ reason: string; treeCleaned: true }>("run", {
            command: "for($i=0;$i -lt 1000;$i++){Write-Output ('x'*4096)}",
          });
          assert.equal(limited.reason, "output_limit"); assert.equal(limited.treeCleaned, true);
          const afterLimit = await host.callTool<{ exitCode: number; output: string }>("run", { command: "Write-Output after-limit-ok" });
          assert.equal(afterLimit.exitCode, 0); assert.match(afterLimit.output, /after-limit-ok/);
        }
      }
      console.log(JSON.stringify({ preset, phase: "passed", nativeMode: host.sandboxStatus.mode }));
    } finally { await host.stop("stop"); }
    await assert.rejects(lstat(path.dirname(path.dirname(host.dirs.root))), { code: "ENOENT" });
    if (hostDirs) {
      assert.deepEqual(await readFile(hostDirs.ownerFile), ownerBefore);
      await assert.rejects(lstat(path.join(hostDirs.cwd, ".git")), { code: "ENOENT" });
    }
  }
  assert.equal(await readFile(paths.masterKeyFile, "utf8"), "synthetic-platform-secret");
  const started = commands.filter(command => command.body.type === "process.started").length;
  const exited = commands.filter(command => command.body.type === "process.exited").length;
  assert.equal(started, exited);
  complete = true;
  console.log(JSON.stringify({ acceptance: "passed", target: computerTask ? "host" : "workspace", realModelsCalled: false, started, exited, base }));
} finally {
  if (complete) await rm(base, { recursive: true, force: true });
  else console.error(`Native acceptance failed; retained only synthetic fixtures: ${base}`);
}
