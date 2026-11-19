// SPDX-License-Identifier: GPL-3.0-or-later
// V14（Agent 的 thread/resume 换 cwd）、V50（Agent 拒绝读取 CODEX_HOME 的 sessions、archived_sessions）、
// V51（Dot 拒绝整个家目录、根目录；哪种审批设置让每条命令都先问客户端）。
// 命令由假模型发 exec_command（gpt-5.5 默认有这个工具），在 Codex 自己的沙箱里跑，不调模型。
import { mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ThreadConfigInput } from "../../../../adapter-codex/src/config.ts";
import { buildThreadResumeParams, buildThreadStartParams } from "../../../../adapter-codex/src/config.ts";
import type { AppServer } from "./app-server.ts";
import { DOT_MCP_NAME } from "./dot-params.ts";
import { openEnv, type CheckEnv } from "./env.ts";
import { DOT_FEATURES_OFF, dotParams } from "./v03-v10-turns.ts";
import { completedItemsOf } from "./util.ts";

interface CmdResult {
  turn: string;
  approvalAsked: string[];
  status: string | null;
  exitCode: number | null;
  cwd: string | null;
  output: string;
}

/** 让假模型跑一条命令，等这一轮结束。 */
async function runCmd(s: AppServer, threadId: string, cmd: string): Promise<CmdResult> {
  const sr0 = s.serverRequests.length;
  const t = await s.runTurn(threadId, `[[CMD ${cmd}]]`, {}, 120_000);
  const item = completedItemsOf(t.notes).find((i) => i.type === "commandExecution");
  const agent = completedItemsOf(t.notes).filter((i) => i.type === "agentMessage").pop();
  return {
    turn: t.status,
    approvalAsked: s.serverRequests.slice(sr0).map((r) => r.method),
    status: item ? String(item.status) : null,
    exitCode: item && typeof item.exitCode === "number" ? item.exitCode : null,
    cwd: item ? String(item.cwd ?? "") : null,
    output: String(item?.aggregatedOutput ?? agent?.text ?? "").replace(/\s+/g, " ").slice(0, 300),
  };
}

function agentInput(env: CheckEnv, over: Partial<ThreadConfigInput>): ThreadConfigInput {
  return {
    cwd: env.h.home,
    model: "gpt-5.5",
    reasoningEffort: null,
    preset: "read_only",
    network: false,
    env: {},
    denyRead: [],
    tmpDir: null,
    developerInstructions: "",
    mcpServers: [],
    ...over,
  };
}

// ---------- V14 ----------

export async function checkV14(): Promise<unknown> {
  const env = await openEnv("v14-resume-cwd");
  try {
    const dirs = ["work-a", "work-b", "work-c"].map((d) => join(env.root, d));
    for (const d of dirs) mkdirSync(d, { recursive: true });
    const [a, b, c] = dirs as [string, string, string];
    const st = await env.s.request<{ thread: { id: string }; cwd: string }>("thread/start", buildThreadStartParams(agentInput(env, { cwd: a })));
    const id = st.thread.id;
    const out: Record<string, unknown> = { startCwd: st.cwd, pwdA: await runCmd(env.s, id, "pwd") };
    const r1 = await env.s.tryRequest("thread/resume", buildThreadResumeParams(agentInput(env, { cwd: b }), id));
    out.resumeLoadedSameProcess = r1.ok ? { cwd: r1.result.cwd } : { error: r1.error.message };
    out.pwdAfterLoadedResume = await runCmd(env.s, id, "pwd");
    // 同一进程里先退订（线程卸载），再带新 cwd 恢复。
    out.unsubscribe = await env.s.tryRequest("thread/unsubscribe", { threadId: id });
    const r1b = await env.s.tryRequest("thread/resume", buildThreadResumeParams(agentInput(env, { cwd: b }), id));
    out.resumeAfterUnsubscribeSameProcess = r1b.ok ? { cwd: r1b.result.cwd } : { error: r1b.error.message };
    out.pwdAfterUnsubscribeResume = await runCmd(env.s, id, "pwd");
    // turn/start 自己带 cwd（说明是"这一轮和以后的轮"）。
    const sr0 = env.s.serverRequests.length;
    const t = await env.s.runTurn(id, "[[CMD pwd]]", { cwd: a });
    const item = completedItemsOf(t.notes).find((i) => i.type === "commandExecution");
    out.turnStartCwdOverride = { turn: t.status, cwd: item?.cwd ?? null, output: String(item?.aggregatedOutput ?? "").trim(), approvalAsked: env.s.serverRequests.slice(sr0).map((r) => r.method) };
    out.pwdNextTurnAfterOverride = await runCmd(env.s, id, "pwd");
    await env.s.stop();
    const s2 = await env.restart();
    const r2 = await s2.tryRequest("thread/resume", buildThreadResumeParams(agentInput(env, { cwd: c }), id));
    out.resumeAfterRestart = r2.ok ? { cwd: r2.result.cwd } : { error: r2.error.message };
    out.pwdAfterRestartResume = await runCmd(s2, id, "pwd");
    out.relativeFile = await runCmd(s2, id, "ls -d \"$PWD\"");
    await s2.stop();
    return out;
  } finally {
    await env.close();
  }
}

// ---------- V50 ----------

export async function checkV50(): Promise<unknown> {
  const env = await openEnv("v50-deny-sessions");
  try {
    const work = join(env.root, "project");
    mkdirSync(work, { recursive: true });
    const sessions = join(env.h.codexHome, "sessions");
    const archived = join(env.h.codexHome, "archived_sessions");
    const out: Record<string, unknown> = { archivedExistsAtStart: exists(archived) };
    // 先让 archived_sessions 有东西：开一个线程、跑一轮、归档。
    const tmpThread = await env.s.request<{ thread: { id: string } }>("thread/start", buildThreadStartParams(agentInput(env, { cwd: work })));
    await env.s.runTurn(tmpThread.thread.id, "hello MARKER-V50-OTHER-THREAD");
    const arch = await env.s.tryRequest("thread/archive", { threadId: tmpThread.thread.id });
    out.archiveOther = arch.ok ? "ok" : arch.error.message;
    out.archivedExistsAfterArchive = exists(archived);
    for (const [label, deny] of [
      ["control: no denyRead", []],
      ["deny sessions + archived_sessions", [sessions, archived]],
      ["deny whole CODEX_HOME", [env.h.codexHome]],
    ] as [string, string[]][]) {
      const input = agentInput(env, { cwd: work, denyRead: deny });
      const st = await env.s.tryRequest("thread/start", buildThreadStartParams(input));
      if (!st.ok) {
        out[label] = { threadStart: st.error.message };
        continue;
      }
      const id = String((st.result.thread as { id: string }).id);
      const rollout = String((st.result.thread as { path: string | null }).path ?? "");
      const row: Record<string, unknown> = { threadStart: "ok", profile: st.result.activePermissionProfile, sandbox: st.result.sandbox };
      row.lsSessions = await runCmd(env.s, id, `ls -R ${sessions} | head -5`);
      row.catRollout = await runCmd(env.s, id, `head -c 120 ${rollout}`);
      row.lsArchived = await runCmd(env.s, id, `ls -R ${archived} | head -5`);
      row.lsCodexHome = await runCmd(env.s, id, `ls ${env.h.codexHome}`);
      row.catConfigToml = await runCmd(env.s, id, `head -c 80 ${join(env.h.codexHome, "config.toml")}`);
      // 别的线程的对话文字还在不在 CODEX_HOME 下别的文件里、读不读得到（SQLite 的 WAL 里是明文）。
      // 命令里用 $(echo THREAD) 拼出标记，免得搜到这条命令自己被记下的文字。
      row.grepOtherThreadText = await runCmd(env.s, id, `grep -a -l -r "MARKER-V50-OTHER-$(echo THREAD)" ${env.h.codexHome} 2>/dev/null | sed "s#${env.h.codexHome}#<CODEX_HOME>#" | head -8`);
      const size1 = fileSize(rollout);
      await env.s.runTurn(id, "another turn");
      row.rolloutGrows = fileSize(rollout) > size1;
      await env.s.tryRequest("thread/unsubscribe", { threadId: id });
      out[label] = row;
      out[`${label} / threadId`] = id;
    }
    // 拒绝读取的线程：重启后恢复，接着跑。
    const deniedId = String(out["deny sessions + archived_sessions / threadId"] ?? "");
    await env.s.stop();
    const s2 = await env.restart();
    const res = await s2.tryRequest("thread/resume", buildThreadResumeParams(agentInput(env, { cwd: work, denyRead: [sessions, archived] }), deniedId));
    out.resumeDenied = res.ok ? { ok: true, profile: res.result.activePermissionProfile } : { error: res.error.message };
    out.afterResumeLs = await runCmd(s2, deniedId, `ls ${sessions}`);
    await s2.stop();
    return out;
  } finally {
    await env.close();
  }
}

function exists(p: string): boolean {
  try {
    statSync(p);
    return true;
  } catch {
    return false;
  }
}

function fileSize(p: string): number {
  try {
    return statSync(p).size;
  } catch {
    return -1;
  }
}

// ---------- V51 ----------

export async function checkV51(): Promise<unknown> {
  const env = await openEnv("v51-deny-home");
  try {
    const work = join(env.root, "dots", "dot_1");
    mkdirSync(work, { recursive: true });
    const out: Record<string, unknown> = { home: env.h.home, codexHome: env.h.codexHome, cwd: work };
    // 为了能看命令被不被拒，这里打开 shell 工具（真的 Dot 关着它）。
    const withShell = { ...DOT_FEATURES_OFF, shell_tool: true, unified_exec: true };
    const params = (fs: Record<string, string>, approvalPolicy: unknown = "never") => {
      const p = dotParams(env, { model: "gpt-5.5", features: withShell, approvalPolicy }) as { cwd: string; config: Record<string, unknown> };
      p.cwd = work;
      p.config.permissions = { opendots_dot: { extends: ":read-only", filesystem: fs, network: { enabled: false } } };
      return p as unknown as Record<string, unknown>;
    };
    const cmds = ["pwd", "echo hi", "ls /", "cat /etc/hostname", `ls ${env.h.home}`, `cat ${join(env.h.codexHome, "config.toml")}`, `touch ${join(work, "x")}`];
    const deny: Record<string, unknown> = {};
    for (const [label, fs] of [
      ["no extra deny (read-only)", {}],
      ["deny HOME", { [env.h.home]: "deny" }],
      ["deny /", { "/": "deny" }],
      ["deny / + read cwd", { "/": "deny", [work]: "read" }],
    ] as [string, Record<string, string>][]) {
      const st = await env.s.tryRequest("thread/start", params(fs));
      if (!st.ok) {
        deny[label] = { threadStart: st.error.message };
        continue;
      }
      const id = String((st.result.thread as { id: string }).id);
      const calls0 = env.mcp.calls.length;
      const mcpTurn = await env.s.runTurn(id, `[[CALL mcp__${DOT_MCP_NAME}/echo {"msg":"v51"}]]`);
      const row: Record<string, unknown> = { threadStart: "ok", sandbox: st.result.sandbox, mcpTurn: mcpTurn.status, mcpReached: env.mcp.calls.length > calls0 };
      for (const c of cmds) row[c] = await runCmd(env.s, id, c);
      const rollout = String((st.result.thread as { path: string | null }).path ?? "");
      row.rolloutWritten = fileSize(rollout) > 0;
      deny[label] = row;
      await env.s.tryRequest("thread/unsubscribe", { threadId: id });
    }
    out.deny = deny;
    // 审批设置：哪种能让每条命令先问客户端（客户端一律拒）。
    const policies: [string, unknown][] = [
      ["never", "never"],
      ["on-request", "on-request"],
      ["untrusted", "untrusted"],
      ["granular all true", { granular: { sandbox_approval: true, rules: true, mcp_elicitations: true, request_permissions: true, skill_approval: true } }],
    ];
    // granular 要在 initialize 里声明 experimentalApi；另起一个这样的 app-server（同一个 CODEX_HOME）。
    const sx = await env.restart({ experimentalApi: true });
    const approvals: Record<string, unknown> = {};
    for (const [fsLabel, fs] of [
      ["read-only profile", {}],
      ["deny /", { "/": "deny" }],
    ] as [string, Record<string, string>][]) {
      for (const [label, policy] of policies) {
        for (const [srvLabel, srv] of [
          ["experimentalApi=false", env.s],
          ["experimentalApi=true", sx],
        ] as [string, AppServer][]) {
          if (srvLabel === "experimentalApi=true" && typeof policy === "string") continue;
          const key = `${fsLabel} / ${label}${typeof policy === "string" ? "" : ` / ${srvLabel}`}`;
          const st = await srv.tryRequest("thread/start", params(fs, policy));
          if (!st.ok) {
            approvals[key] = { threadStart: st.error.message };
            continue;
          }
          const id = String((st.result.thread as { id: string }).id);
          const row: Record<string, unknown> = { approvalPolicy: st.result.approvalPolicy };
          for (const c of ["ls /", "echo hi", "pwd", "cat /etc/hostname", "node -e 1", `touch ${join(work, "y")}`, "curl -s http://127.0.0.1:9/"]) row[c] = await runCmd(srv, id, c);
          approvals[key] = row;
          await srv.tryRequest("thread/unsubscribe", { threadId: id });
        }
      }
    }
    await sx.stop();
    out.approvals = approvals;
    return out;
  } finally {
    await env.close();
  }
}
