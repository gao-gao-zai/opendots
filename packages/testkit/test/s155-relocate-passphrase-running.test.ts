// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 155（m5-spec 10.3 第 2、5、8 步，9.5；12.4）：
// - 口令模式下网页搬家：复制过去的是包装后的主密钥文件，已经解开的密钥交给新服务（同一个进程），新位置直接是解锁状态，
//   不用再输口令；密钥照常解得开；
// - 搬家时有 Agent 正在跑：静默时停下（进程结束），新位置启动时按重启对账记为被打断、在新位置的 worktree 里提交检查点，
//   Dot 收到"被中断"的说明；Dot 让它接着做：恢复原来的线程，cwd 是新的，第一条消息带搬家说明，在新位置做完。
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { TEST_KDF, TEST_KDF_LIMITS, readKeyFile } from "@opendots/server";
import { afterEach, expect, test, vi } from "vitest";
import { readMovedTo } from "../../server/src/runtime/data-dir/location.ts";
import { readRecord } from "../../server/src/runtime/data-dir/records.ts";
import { Scenario, git, scenarioProcessesAlive, type TurnScript } from "../src/index.ts";
import { moveEnv, startAt, worktree, type MoveEnv } from "./m5-e2-move-helpers.ts";
import { PASS } from "./m5-vault-helpers.ts";

vi.setConfig({ testTimeout: 90_000 });

const scenarios: Scenario[] = [];
let env: MoveEnv | null = null;
afterEach(async () => {
  for (const x of scenarios.splice(0).reverse()) await x.close();
  env?.cleanup();
  env = null;
});

const VAULT = { kdf: { params: TEST_KDF, limits: TEST_KDF_LIMITS } };

/** 「长任务」第一轮写一半、跑一条一直不结束的命令（这一轮一直在跑）；接着做的那一轮写完、交汇报。 */
const script: TurnScript = async (sess, turn) => {
  if (turn.text.includes("长任务")) {
    writeFileSync(join(sess.input.cwd, "half.txt"), "写了一半\n");
    sess.command("make long", "in_progress");
    return;
  }
  writeFileSync(join(sess.input.cwd, "rest.txt"), "写完了\n");
  await sess.submitReport({ status: "done", summary: "接着做完了" });
  sess.endTurn("completed");
};

test("场景 155：口令模式下搬家，新位置不用再输口令；搬家时正在跑的 Agent 停下，新位置接着做", async () => {
  env = moveEnv({ perDirKey: true });
  const s = await Scenario.create({ script, app: { dataDirContext: env.ctx(), masterKeyFile: env.keyFor("data"), vault: VAULT } });
  scenarios.push(s);
  const oldDir = s.dataDir;
  await s.putSecret("K", "s3cret");
  await s.app.vault.enablePassphrase(PASS);
  expect(s.app.vault.mode()).toBe("passphrase");
  expect(readKeyFile(env.keyFor(oldDir), TEST_KDF_LIMITS)?.kind).toBe("passphrase");

  // 正在跑的 Agent
  const ws = await worktree(s, "long");
  const a = await s.dotTool<{ agentId: string }>("agent_spawn", { title: "长任务", brief: "长任务。完成后用 submit_report 汇报。", workspaceId: ws.id, preset: "workspace_write" });
  await s.until("Agent 在跑", () => s.get("agents", a.agentId).status === "running" && s.codex.session(a.agentId)?.activeTurnId != null);
  const turn0 = s.get("agents", a.agentId).currentTurnId!;
  const thread = s.get("agents", a.agentId).nativeThreadId!;
  const proc = s.one("processes", { agentId: a.agentId, status: "running" });
  const running = s.spawnedProcesses().find((p) => p.processId === proc.id)!;
  expect(await scenarioProcessesAlive([running])).toEqual([true]);
  expect(s.app.dataDirService.view()).toMatchObject({ relocation: null });

  // ---- 网页搬家 ----
  const target = join(s.root, "moved");
  // 目标是临时 HOME 的兄弟目录，Windows 只会提示继承用户目录外的 ACL。
  const expectedWarnings = process.platform === "win32" ? ["outside_profile"] : [];
  expect(s.app.dataDirService.check(target).warnings.map((w) => w.code)).toEqual(expectedWarnings);
  const { moveId } = s.app.dataDirService.startRelocation({ target, acceptWarnings: expectedWarnings });
  await s.app.dataDirService.relocationSettled();
  const req = await s.app.restartRequested;
  expect(req.dataDir).toBe(target);
  // 静默时 Agent 的进程结束了
  expect(await scenarioProcessesAlive([running])).toEqual([false]);
  // 已经解开的密钥交给新服务
  expect(req.unlockedKey).not.toBeNull();
  await s.app.stop();
  await req.afterStop?.();
  // 复制过去的是包装后的主密钥文件（不是明文的）
  expect(readKeyFile(env.keyFor(target), TEST_KDF_LIMITS)?.kind).toBe("passphrase");
  expect(readFileSync(env.keyFor(target))).toEqual(readFileSync(env.keyFor(oldDir)));

  const s2 = await startAt(s, req.dataDir, { dataDirContext: env.ctx({ source: "pointer" }), masterKeyFile: env.keyFor(target), unlockedKey: req.unlockedKey, vault: VAULT }, { script });
  scenarios.push(s2);
  // 新位置不用再输口令：直接是解锁状态
  expect(s2.app.gate()).toBe("open");
  expect(s2.app.vault.mode()).toBe("passphrase");
  expect(s2.app.vault.isLocked()).toBe(false);
  expect(s2.app.vault.reveal("K")).toBe("s3cret");
  await s2.until("搬家善后做完", () => readRecord(env!.configDir, moveId)?.state === "done");
  expect(readMovedTo(oldDir)?.moveId).toBe(moveId);
  const newPath = join(target, relative(oldDir, ws.path));
  expect(s2.get("workspaces", ws.id).path).toBe(newPath);

  // ---- 搬家时在跑的 Agent：停下了（这一轮记为被打断），检查点提交在新位置的 worktree 里，Dot 收到说明 ----
  await s2.until("被打断的这一轮收尾", () => s2.get("agentTurns", turn0).status === "interrupted" && s2.get("agentTurns", turn0).checkpointCommit !== null);
  expect(s2.get("agents", a.agentId).status).toBe("interrupted");
  expect(git(newPath, "log", "-1", "--format=%B")).toContain(turn0);
  expect(git(newPath, "show", "--name-only", "--format=", "HEAD")).toContain("half.txt");
  expect(s2.get("agentTurns", turn0).checkpointCommit).toBe(git(newPath, "rev-parse", "HEAD"));
  const told = s2.deliveries().filter((d) => d.text.includes(a.agentId) && d.text.includes("中断"));
  expect(told.length).toBeGreaterThan(0);

  // ---- Dot 让它接着做：恢复原来的线程，cwd 是新的，第一条消息带搬家说明 ----
  await s2.dotTool("agent_send", { agentId: a.agentId, text: "接着做完" });
  await s2.until("在新位置做完", () => s2.get("agents", a.agentId).status === "completed");
  const sess = s2.codex.session(a.agentId)!;
  expect(sess.input.cwd).toBe(newPath);
  expect(sess.input.resume).toEqual({ nativeThreadId: thread });
  expect(sess.input.denyRead).toContain(oldDir);
  expect(sess.turns).toHaveLength(1);
  expect(sess.turns[0]!.text).toContain(`工作区已从 ${ws.path} 搬到 ${newPath}`);
  expect(sess.turns[0]!.text).toContain("接着做完");
  expect(readFileSync(join(newPath, "rest.txt"), "utf8")).toBe("写完了\n");
  // 旧副本里没有新写的文件（旧目录停在搬家那一刻）
  expect(existsSync(join(ws.path, "rest.txt"))).toBe(false);
  // 密钥照常：再存一个、读出来
  await s2.putSecret("K2", "another");
  expect(s2.app.vault.reveal("K2")).toBe("another");
});
