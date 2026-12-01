// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 157（m5-spec 2.13、3.1、12.4，D-309、D-312）：Agent 读不到 Dot 的对话记录。用临时的 CODEX_HOME（设置里的 codex.codexHome），
// 不碰真的 ~/.codex。
// - 假 Codex 的只读 Agent：平台交给它的 denyRead 里有 `<数据目录>/dots/`、`<CODEX_HOME>/sessions/`、`archived_sessions/`
//   和 `<CODEX_HOME>` 顶层现有的 sqlite 库文件（按后缀列：.sqlite、-wal、-shm、-journal）；`config.toml`、别的后缀、
//   子目录里的库不列。线程配置（adapter-codex 的 buildThreadStartParams，真的 app-server 收到的就是它）把这些都写成 deny。
//   库文件每次算清单时现列：删掉 -wal 以后新派的 Agent 就不列它。
// - Claude Agent：runner 的 canUseTool（claude-runner 的 decideToolUse，用平台交给 runner 的会话参数）拒绝 Read 读 Claude Dot 的
//   会话记录（`<数据目录>/dots/<dotId>/claude/config/projects/…/<会话>.jsonl`）、Codex Dot 的 rollout（`<CODEX_HOME>/sessions/…`）、
//   sqlite 的 -wal，也拒绝 Grep 整个 `dots/`；`config.toml` 和工作区里的文件照常能读。
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildThreadStartParams } from "@opendots/adapter-codex";
import { afterEach, expect, test, vi } from "vitest";
import { DENY_READ_MESSAGE, decideToolUse, type PermissionContext } from "../../claude-runner/src/permissions.ts";
import { ensureDotBrainDirs } from "../../server/src/dot/external.ts";
import type { ClaudeTurnScript, FakeClaudeSession, Scenario, TurnScript } from "../src/index.ts";
import { claudeScenario, enableClaude, settleAll, spawnClaude, untilAll, type SpawnResult } from "./m4-claude-helpers.ts";

vi.setConfig({ testTimeout: 60_000 });

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

const codexScript: TurnScript = async (sess) => {
  await sess.submitReport({ status: "done", summary: "看完了" });
  sess.endTurn("completed");
};
const claudeScript: ClaudeTurnScript = async (sess) => {
  await sess.submitReport({ summary: "看完了" });
  sess.endTurn("completed");
};

/** 真的 runner 的 canUseTool 怎么拼上下文（claude-runner/src/session.ts），这里照拼，用平台交给 runner 的会话参数。 */
function canUseTool(sess: FakeClaudeSession, toolName: string, input: Record<string, unknown>) {
  const p = sess.params;
  const ctx: PermissionContext = { agentId: p.agentId, generation: p.generation, preset: p.preset, cwd: p.cwd, denyRead: p.denyRead, tmpDir: p.tmpDir, stateDir: p.stateDir ?? null };
  return decideToolUse(ctx, "toolu_1", toolName, input, { signal: new AbortController().signal, toolUseID: "toolu_1" });
}

test("场景 157：Agent 的拒绝读取——Codex 线程配置拒绝 dots/、CODEX_HOME 的对话记录和 sqlite 库（config.toml 照旧可读）；Claude 的 Read 读 Dot 的记录被 canUseTool 拒绝", async () => {
  const made = await claudeScenario({ script: claudeScript, scenario: { script: codexScript } });
  s = made.sc;
  const sc = made.sc;
  const fake = made.fake;
  await enableClaude(sc, fake);
  const dataDir = sc.dataDir;

  // ---- 临时的 CODEX_HOME：对话记录、几个 sqlite 库、config.toml，还有不该列的 ----
  const rootReal = realpathSync(sc.root);
  const codexHome = join(rootReal, "codex-home");
  const rolloutDir = join(codexHome, "sessions", "2026", "11", "20");
  mkdirSync(rolloutDir, { recursive: true });
  mkdirSync(join(codexHome, "archived_sessions"), { recursive: true });
  mkdirSync(join(codexHome, "skills"), { recursive: true });
  // Codex 上的 Dot 的 rollout（整段 Dot 对话）
  const dotRollout = join(rolloutDir, "rollout-2026-11-20T09-00-00-0193a1b2-dot0-7000-8000-000000000001.jsonl");
  writeFileSync(dotRollout, '{"type":"session_meta","payload":{"instructions":"你是 Dot"}}\n');
  const sqlite = ["state_5.sqlite", "state_5.sqlite-wal", "thread_history_1.sqlite-shm", "logs_1.sqlite-journal"].map((n) => join(codexHome, n));
  for (const f of sqlite) writeFileSync(f, "SQLite format 3\0");
  const readable = [join(codexHome, "config.toml"), join(codexHome, "state_5.sqlite.bak"), join(codexHome, "history.jsonl"), join(codexHome, "skills", "cache.sqlite")];
  for (const f of readable) writeFileSync(f, "x\n");
  await sc.run("user", { type: "settings.update", payload: { patch: { codex: { codexHome } } } });
  await settleAll(sc, fake);

  // Claude 上的 Dot 的会话记录：平台建的 Dot 目录（ensureDotBrainDirs，2.13）里，API 密钥时 CLI 的配置目录是 `<stateDir>/config`，
  // 会话记录按工作目录放在 projects/ 下面。
  const dotDirs = await ensureDotBrainDirs(dataDir, sc.dotId, "claude");
  const transcriptDir = join(dotDirs.stateDir, "config", "projects", dotDirs.cwd.replace(/[^A-Za-z0-9]/g, "-"));
  mkdirSync(transcriptDir, { recursive: true });
  const dotTranscript = join(transcriptDir, "5f0c2e1a-0000-4000-8000-000000000001.jsonl");
  writeFileSync(dotTranscript, '{"type":"user","message":{"content":"用户档案……"}}\n');

  const mustDeny = [join(dataDir, "dots"), join(codexHome, "sessions"), join(codexHome, "archived_sessions"), ...sqlite];
  const root = sc.find("workspaces", { kind: "project_root" })[0]!;

  // ---- Codex 只读 Agent：denyRead 和线程配置 ----
  const cx = await sc.dotTool<SpawnResult>("agent_spawn", { title: "看代码", brief: "看看代码，完成后用 submit_report 汇报。", workspaceId: root.id, preset: "read_only" });
  await untilAll(sc, fake, "Codex Agent 做完", () => sc.get("agents", cx.agentId).status === "completed");
  const cs = sc.codex.session(cx.agentId)!;
  expect(cs.input.preset).toBe("read_only");
  for (const p of mustDeny) expect(cs.input.denyRead).toContain(p);
  for (const p of [...readable, codexHome]) expect(cs.input.denyRead).not.toContain(p);
  // 真的 app-server 收到的线程配置：只读档位的权限配置里这些都是 deny，config.toml 不在里面
  // 权限配置名每个会话现生成（m7-spec 8.4），按 default_permissions 找
  const params = buildThreadStartParams(cs.input);
  const profileName = (params.config as { default_permissions: string }).default_permissions;
  expect(profileName).toMatch(/^opendots_[0-9a-f]{32}$/);
  const profile = (params.config as { permissions: Record<string, { extends: string; filesystem: Record<string, string> }> }).permissions[profileName]!;
  expect(profile.extends).toBe(":read-only");
  for (const p of mustDeny) expect(profile.filesystem[p]).toBe("deny");
  for (const p of readable) expect(profile.filesystem[p]).toBeUndefined();

  // ---- Claude Agent：canUseTool 拒绝读 Dot 的会话记录、rollout、sqlite；config.toml、工作区照常 ----
  const cl = await spawnClaude(sc, fake, { title: "查资料", preset: "read_only", workspaceId: root.id });
  await untilAll(sc, fake, "Claude Agent 做完", () => sc.get("agents", cl.agentId).status === "completed");
  for (const p of mustDeny) expect(cl.sess.params.denyRead).toContain(p);
  expect(cl.sess.params.denyRead).not.toContain(join(codexHome, "config.toml"));
  const denied = { behavior: "deny", message: DENY_READ_MESSAGE };
  for (const file of [dotTranscript, dotRollout, join(codexHome, "state_5.sqlite-wal")]) {
    const d = canUseTool(cl.sess, "Read", { file_path: file });
    expect(d, file).toMatchObject({ action: "deny", result: denied });
  }
  expect(canUseTool(cl.sess, "Grep", { pattern: "用户档案", path: join(dataDir, "dots") })).toMatchObject({ action: "deny", result: denied });
  expect(canUseTool(cl.sess, "Glob", { pattern: "**/*.jsonl", path: join(codexHome, "archived_sessions") })).toMatchObject({ action: "deny", result: denied });
  for (const file of [join(codexHome, "config.toml"), join(root.path, "README.md")]) {
    expect(canUseTool(cl.sess, "Read", { file_path: file }), file).toMatchObject({ action: "allow" });
  }

  // ---- sqlite 库每次现列：删掉 -wal 以后新派的 Agent 不列它，其余照旧 ----
  rmSync(join(codexHome, "state_5.sqlite-wal"));
  const cx2 = await sc.dotTool<SpawnResult>("agent_spawn", { title: "再看看", brief: "再看看，完成后用 submit_report 汇报。", workspaceId: root.id, preset: "read_only" });
  await untilAll(sc, fake, "第二个 Codex Agent 做完", () => sc.get("agents", cx2.agentId).status === "completed");
  const cs2 = sc.codex.session(cx2.agentId)!;
  expect(cs2.input.denyRead).not.toContain(join(codexHome, "state_5.sqlite-wal"));
  for (const p of mustDeny.filter((p) => !p.endsWith("-wal"))) expect(cs2.input.denyRead).toContain(p);
});
