// SPDX-License-Identifier: GPL-3.0-or-later
// 数据目录（m5-spec 第 10 节）：第一次记下、搬家之后、旧目录删了（data_dir.record）。平台内部的命令，不进 HTTP 的命令路由。
//
// 搬家之后（10.5）：
// - 产生 data_dir.moved {moveId, from, to}（投影把读模型里在旧目录下的绝对路径换成新的，字段是 contracts 的 ABS_PATH_REWRITE）
//   和 data_dir.updated（旧目录记进 previous）。事件本身不改（D-129）。
// - 这条命令里还会被别的处理（schedule 启动排着的 Agent、合并）读写的实体，先按同一份规则换好路径放进草稿：草稿读的是还没改写的
//   读模型，不先放进去的话，后面写出的快照带着旧路径，排在 data_dir.moved 后面，又把新路径盖回去。
// - Agent（10.5 第 5 点）：Codex 照常恢复（cwd 每次都重发，D-162）；Claude、dsh、其他 ACP 的会话按工作目录存，换了目录恢复不了，
//   清掉 nativeThreadId，下一轮按"不能恢复会话"开新会话、带接续说明（D-265）。下一条发给它们的消息开头加一段平台说明
//   （relocationNote，lifecycle.ts 的 beginTurn 调）。
// - 平台在提交之前做完的善后带进来：worktree repair 没修好的工作区标"有问题"（init_failed）并通知；用 uv 装的条目标"要重新安装"并通知。
// 路径改写的纯函数在 ../path-rewrite.ts。
import type { AgentRuntime, DataDirState } from "@opendots/contracts";
import type { HandlerMap } from "../decide.ts";
import type { Draft } from "../draft.ts";
import { isRemoteEntity, joinUnder, relativeUnder, relocatePath, remoteProjectIdsOf, rewriteEntityPaths } from "../path-rewrite.ts";
import type { Collection, Entities } from "../state.ts";
import { notify, reject } from "./helpers.ts";
import { stateDirName } from "./runtime-records.ts";

type H = Pick<HandlerMap, "data_dir.record">;

// ---------- 搬家之后发给 Agent 的说明（m5-spec 10.5 第 4、5 点） ----------

/**
 * 下一条发给这个 Agent 的消息开头要加的平台说明：它的工作区随数据目录搬过家、它还没被告知过的那几次（10.5 第 5 点
 * "工作区已从 <旧路径> 搬到 <新路径>"，第 4 点"旧路径已经停用，不要在那里用 git"）。告知过没有看它的轮次里有没有这段原文，
 * 不另存状态。搬家之后才建的 Agent、工作区不在数据目录里的不加。
 */
export function relocationNote(d: Draft, a: Entities["agents"]): string | null {
  const st = d.platformState("data_dir");
  if (!st || st.previous.length === 0) return null;
  // 服务器上的 Agent、工作区（m7-spec 12.5）：工作目录不在本机的数据目录里，搬家和它们无关。
  if (isRemoteEntity(a)) return null;
  const ws = (a.workspaceId ? d.get("workspaces", a.workspaceId) : null);
  if (ws && isRemoteEntity(ws)) return null;
  if (!ws && a.executionKind !== "host") return null;
  const rel = ws ? relativeUnder(ws.path, st.path) : `host-work/${stateDirName(a.id)}/env-${a.hostEnvironment?.generation ?? 1}/work`;
  if (rel === null) return null;
  const notes: string[] = [];
  let turns: readonly Entities["agentTurns"][] | null = null;
  st.previous.forEach((m, i) => {
    if (a.createdAt > m.movedAt) return;
    const to = st.previous[i + 1]?.path ?? st.path;
    const oldPath = joinUnder(m.path, rel);
    const newPath = joinUnder(to, rel);
    const text = a.executionKind === "host"
      ? `【平台说明】电脑任务工作目录已从 ${oldPath} 搬到 ${newPath}，旧路径已经停用，之前提到的路径请换成新的；已发出的系统操作请先核实结果。`
      : `【平台说明】工作区已从 ${oldPath} 搬到 ${newPath}，之前提到的路径请换成新的。旧路径 ${oldPath} 已经停用，不要在那里用 git。`;
    turns ??= d.find("agentTurns", { agentId: a.id });
    if (turns.some((t) => t.input.includes(text))) return;
    notes.push(text);
  });
  return notes.length > 0 ? notes.join("\n") : null;
}

// ---------- 决策函数 ----------

/** 平台内部的命令：只认平台自己提交的。 */
const PLATFORM_ACTORS = new Set(["runtime", "startup", "executor"]);

/** 搬家后这条命令里可能被别的处理读写的实体：先换好路径放进草稿（见文件头）。 */
function prePutMoved(d: Draft, from: string, to: string): void {
  const ctx = { remoteProjectIds: remoteProjectIdsOf(d.find("projects", {})) };
  const put = <C extends Collection>(c: C, list: readonly Entities[C][]) => {
    for (const e of list) {
      const next = rewriteEntityPaths(c, e, from, to, ctx);
      if (next) d.put(c, next);
    }
  };
  put("agents", d.find("agents", {}).filter((a) => a.status !== "archived"));
  put("workspaces", d.find("workspaces", {}).filter((w) => w.status !== "removed"));
  put("merges", d.find("merges", {}));
  put("infoTasks", d.find("infoTasks", { status: ["awaiting_approval", "queued", "running"] }));
  put("agentRuntimes", d.find("agentRuntimes", {}));
}

/**
 * Claude、dsh、其他 ACP 的会话按工作目录存（10.5 第 5 点）：工作目录跟着搬了的（worktree 在数据目录里），清掉 nativeThreadId。
 * 工作区是项目根目录的，工作目录没变；它们的状态目录（`<数据目录>/agents/<名字>/`，Agent.stateDir 只存名字）整个复制到了新位置，
 * 会话文件还在、键也没变，照常恢复。
 */
function resetUnresumableSessions(d: Draft, from: string): number {
  let n = 0;
  for (const a of d.find("agents", {})) {
    if (a.status === "archived" || a.driver === "codex" || a.nativeThreadId === null) continue;
    // 服务器上的 Agent（m7-spec 12.5）：工作目录在服务器上，没跟着搬，会话照常恢复。
    if (isRemoteEntity(a)) continue;
    // 草稿里已经是新路径：看搬家前的路径是不是在旧目录下
    const base = (a.workspaceId ? d.base.get("workspaces", a.workspaceId) : null);
    if (base && isRemoteEntity(base)) continue;
    if (a.executionKind !== "host" && (!base || relocatePath(base.path, from, "/") === null)) continue;
    d.put("agents", { ...a, nativeThreadId: null, nativeThreadEnvironmentGeneration: null, nativeThreadPending: false, updatedAt: d.now });
    n += 1;
  }
  return n;
}

function markRepairFailures(d: Draft, failures: readonly { workspaceId: string; message: string }[]): void {
  for (const f of failures) {
    const ws = d.get("workspaces", f.workspaceId);
    if (!ws || ws.status === "removed" || ws.status === "removing") continue;
    const reason = `数据目录搬家后，git worktree repair 没有修好这个工作区：${f.message}`;
    d.put("workspaces", { ...ws, status: "init_failed", initFailReason: reason, updatedAt: d.now });
    const agent = d.find("agents", { workspaceId: ws.id }).find((a) => a.status !== "archived") ?? null;
    notify(d, "workspace_repair_failed", "搬家后有工作区出了问题", `${ws.path}\n${reason}\n\n这个工作区先停用（标成初始化失败）。可以重新初始化，或者删掉它另开一个。`, {
      agentId: agent?.id ?? null,
      dotId: agent?.dotId ?? null,
      workOrderId: ws.workOrderId,
    });
  }
}

const REINSTALL_MESSAGE = "数据目录搬了家：这个条目是用 uv 装在数据目录里的，Python 虚拟环境里写死了旧路径，要重新安装（点“安装”，要联网）。";

function markReinstall(d: Draft, ids: readonly string[]): void {
  for (const id of ids) {
    const rt = d.get("agentRuntimes", id);
    if (!rt) continue;
    const status: AgentRuntime["status"] = { ...rt.status, state: "not_installed", message: REINSTALL_MESSAGE };
    d.put("agentRuntimes", { ...rt, status, updatedAt: d.now });
    notify(d, "runtime_reinstall_needed", `「${rt.name}」要重新安装`, REINSTALL_MESSAGE);
  }
}

export const dataDirHandlers: H = {
  "data_dir.record"(d, cmd) {
    if (!PLATFORM_ACTORS.has(cmd.actor)) reject("forbidden", "数据目录的记录只能由平台自己提交");
    const p = cmd.body.payload;
    const cur = d.platformState("data_dir");

    // 旧目录删了（10.7）
    if (p.deletedMoveId !== null) {
      if (!cur) reject("invalid_state", "还没有记下过数据目录");
      const hit = cur.previous.find((x) => x.moveId === p.deletedMoveId);
      if (!hit) reject("not_found", `没有搬家记录 ${p.deletedMoveId}`);
      // 每条命令都要产生事件：已经记过的按 conflict 拒绝，平台当作已经做完
      if (hit.deletedAt !== null) reject("conflict", `旧目录（搬家 ${p.deletedMoveId}）已经记为删除了`);
      const next: DataDirState = { ...cur, recordedAt: d.now, previous: cur.previous.map((x) => (x.moveId === p.deletedMoveId ? { ...x, deletedAt: d.now } : x)) };
      d.emit({ type: "data_dir.updated", payload: next });
      d.result = { recorded: true, deletedMoveId: p.deletedMoveId };
      return;
    }

    // 第一次记下（老数据目录第一次启动时补记，13.4）
    if (p.from === null) {
      if (cur) reject("conflict", `已经记下过数据目录 ${cur.path}`);
      d.emit({ type: "data_dir.updated", payload: { path: p.path, moveId: null, recordedAt: d.now, previous: [] } });
      d.result = { recorded: true, path: p.path };
      return;
    }

    // 搬了家（10.5 第 3 点）
    if (p.moveId === null) reject("bad_request", "搬家要带 moveId");
    if (cur && (cur.moveId === p.moveId || cur.previous.some((x) => x.moveId === p.moveId))) reject("conflict", `搬家 ${p.moveId} 已经记过了`);
    const from = p.from;
    const to = p.path;
    if (relocatePath(to, from, "/") !== null || relocatePath(from, to, "/") !== null) reject("bad_request", "新旧数据目录不能互相包含");
    d.emit({ type: "data_dir.moved", payload: { moveId: p.moveId, from, to } });
    prePutMoved(d, from, to);
    const reset = resetUnresumableSessions(d, from);
    markRepairFailures(d, p.repairFailures);
    markReinstall(d, p.reinstallRuntimeIds);
    const previous = [...(cur?.previous ?? []), { moveId: p.moveId, path: from, movedAt: d.now, deletedAt: null }];
    d.emit({ type: "data_dir.updated", payload: { path: to, moveId: p.moveId, recordedAt: d.now, previous } });
    d.result = { recorded: true, moveId: p.moveId, from, to, sessionsReset: reset, repairFailed: p.repairFailures.length, reinstall: p.reinstallRuntimeIds.length };
  },
};
