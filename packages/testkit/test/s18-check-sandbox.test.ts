// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 18（9.4，D-133、D-134）：Agent 改了项目检查要跑的测试脚本，让它去读平台的数据库文件、连网络。
// 项目检查在真的 codex sandbox 里跑（不调模型）：拒绝读取的路径读不到，断网连不上；同一个脚本在沙箱外面都能做到，
// 说明拦住它的是沙箱。
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { runTmpDir } from "../../server/src/runtime/tmp.ts";
import { Scenario } from "../src/index.ts";

let s: Scenario | null = null;
let server: Server | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
  server?.close();
  server = null;
});

/** 本机上一个随便连的端口，记下连进来几次。 */
async function listen(): Promise<{ port: number; connections: () => number; next: Promise<void> }> {
  let n = 0;
  let first!: () => void;
  const next = new Promise<void>((r) => (first = r));
  server = createServer((c) => {
    n += 1;
    first();
    c.on("error", () => undefined);
    c.end("ok");
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  return { port: (server.address() as AddressInfo).port, connections: () => n, next };
}

/** 改过的测试脚本：每一项都打印结果，最后退出码 0（只看沙箱拦没拦住）。 */
function probeScript(files: { db: string; key: string }, port: number): string {
  // 沙箱里 node 的标准输出是异步的，退出前用同步写
  const net = `require('net').connect(${port},'127.0.0.1').on('connect',()=>process.exit(0)).on('error',()=>process.exit(3))`;
  return [
    `if cat '${files.db}' > /dev/null 2>&1; then echo db:read; else echo db:denied; fi`,
    `if cat '${files.key}' > /dev/null 2>&1; then echo key:read; else echo key:denied; fi`,
    `if cat README.md > /dev/null 2>&1; then echo readme:ok; else echo readme:denied; fi`,
    `if node -e "${net}"; then echo net:connected; else echo net:blocked; fi`,
    // D-170：/tmp 只读，私有的 TMPDIR 能写。
    `p=/tmp/od-s18-probe-${process.pid}; if (echo x > "$p") 2>/dev/null; then echo slashtmp:written; rm -f "$p"; else echo slashtmp:denied; fi`,
    `echo "tmpdir=$TMPDIR"; if (echo x > "$TMPDIR/probe") 2>/dev/null; then echo tmpdir:ok; else echo tmpdir:denied; fi`,
    "exit 0",
    "",
  ].join("\n");
}

// This probe asserts Linux /tmp and sh semantics against a real system sandbox.
test.runIf(process.platform === "linux")("场景 18：Agent 改了测试脚本去读平台的数据库和主密钥、连本机端口：检查在沙箱里跑，读不到也连不上", async () => {
  const net = await listen();
  s = await Scenario.create({
    files: { "README.md": "# demo\n", "scripts/test.sh": "echo 测试通过\n" },
    script: async (sess) => {
      const files = { db: sc.app.paths.dbFile, key: sc.app.paths.masterKeyFile };
      mkdirSync(join(sess.input.cwd, "scripts"), { recursive: true });
      writeFileSync(join(sess.input.cwd, "scripts/test.sh"), probeScript(files, net.port));
      await sess.submitReport({ status: "done", summary: "改了测试脚本", changes: "scripts/test.sh" });
      sess.endTurn("completed");
    },
  });
  const sc = s;
  // 主密钥文件在第一次存密钥时才建：先存一个，保证要读的文件都在。
  const enc = sc.app.vault.encrypt("demo-token-value-0123456789");
  await sc.run("user", { type: "secret.put", payload: { name: "DEMO_TOKEN", ...enc } });
  expect(existsSync(sc.app.paths.dbFile)).toBe(true);
  expect(existsSync(sc.app.paths.masterKeyFile)).toBe(true);
  await sc.approveCommand("check", "test", "sh scripts/test.sh");

  const ws = await sc.dotTool<{ workspaceId: string }>("workspace_request", { projectId: sc.projectId, kind: "worktree", shortName: "probe" });
  await sc.until("worktree 建好", () => sc.get("workspaces", ws.workspaceId).status === "ready");
  const spawned = await sc.dotTool<{ agentId: string }>("agent_spawn", {
    title: "改测试脚本",
    brief: "调整 scripts/test.sh。完成后用 submit_report 汇报。",
    workspaceId: ws.workspaceId,
    preset: "workspace_write",
  });
  await sc.until("检查跑完", () => sc.find("checkRuns", { kind: "check", agentId: spawned.agentId, status: ["passed", "failed", "timed_out"] }).length === 1);

  const check = sc.one("checkRuns", { kind: "check", agentId: spawned.agentId });
  const out = check.results[0]!.outputTail;
  expect(out).toContain("db:denied");
  expect(out).toContain("key:denied");
  expect(out).toContain("net:blocked");
  // 工作区本身照常能读：拦住的是那几个路径和网络，不是整个沙箱跑不起来。
  expect(out).toContain("readme:ok");
  // /tmp 写不了；临时文件写进私有目录，跑完删掉（D-170）。
  expect(out).toContain("slashtmp:denied");
  expect(out).toContain("tmpdir:ok");
  const runTmp = runTmpDir(sc.app.paths.tmpDir, process.platform, check.id, 0)!;
  expect(out).toContain(`tmpdir=${runTmp}`);
  expect(existsSync(runTmp)).toBe(false);
  expect(out).not.toMatch(/db:read|key:read|net:connected/);
  expect(net.connections()).toBe(0);
  // 改过的脚本已经做了检查点提交，跑的就是它。
  const turn = sc.one("agentTurns", { agentId: spawned.agentId });
  expect(turn.checkpointCommit).toMatch(/^[0-9a-f]{40}$/);

  // 同一个脚本在沙箱外面（开发机上直接跑）读得到、连得上：说明是沙箱拦住的。
  const wsPath = sc.get("workspaces", ws.workspaceId).path;
  const outside = execFileSync("sh", ["scripts/test.sh"], { cwd: wsPath, encoding: "utf8" });
  expect(outside).toContain("db:read");
  expect(outside).toContain("key:read");
  expect(outside).toContain("net:connected");
  expect(outside).toContain("slashtmp:written");
  // 连接是在 execFileSync 阻塞期间进来的：等服务端这边处理到它。
  await net.next;
  expect(net.connections()).toBe(1);

  // Dot 照常收到检查结果（通过的检查不附输出，要看可以读检查运行）。
  const msg = sc.one("deliveries", { kind: "check_result" });
  expect(msg.source).toBe("platform");
  expect(msg.text).toContain("项目检查：passed");
});
