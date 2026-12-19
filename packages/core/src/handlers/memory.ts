// SPDX-License-Identifier: GPL-3.0-or-later
// 记忆和用户档案（m3-spec 第 2～6 节、8.2）：新建、修改、删除、撤销、使用次数、改写档案。归 A 块。
//
// 每次写入在同一条命令里（3.4）：校验 → 改 Memory（rev+1）或 UserProfile → 新 MemoryWrite（这个仓库的 headRev+1）
// → 改 MemoryRepo → 排 memory.commit（同一个仓库已有还没开始的就不再排）。文件和 git 随后由执行器按 MemoryWrite 写出。
// 你改了某个 Dot 的记忆：给它一条 held 的 memory_changed；档案改了：给每个 Dot 两条 held 的投递，旧的作废（6.3）。
import {
  MEMORY_REASON_MAX,
  MEMORY_USAGE_MAX_PER_TURN,
  PROFILE_SCOPE,
  emptyUserProfile,
  type Command,
  type Dot,
  type Memory,
  type MemoryAuthor,
  type MemoryContent,
  type MemoryWrite,
  type MemoryWriteOp,
  type ProfileContent,
  type UserProfile,
} from "@opendots/contracts";
import type { HandlerMap } from "../decide.ts";
import type { Draft } from "../draft.ts";
import { localMinute } from "../agent-memory/index-text.ts";
import { profileItemSource, renderProfile } from "../agent-memory/profile-text.ts";
import {
  checkBodyLength,
  checkMemoryDescription,
  checkMemoryReason,
  checkMemoryTitle,
  checkOriginRef,
  sameTitle,
} from "../agent-memory/rules.ts";
import { callerDot, deliver, must, notify, oneLine, reject, requireRole } from "./helpers.ts";

type H = Pick<
  HandlerMap,
  "memory.create" | "memory.update" | "memory.delete" | "memory.revert" | "memory.usage" | "user_profile.update"
>;

/** 你在网页上写、没填理由时平台写的理由（m3-spec 2.1）。 */
export const USER_EDIT_REASON = "用户在网页上修改";
/** "确认档案"的理由（m3-spec 5.3）。 */
export const PROFILE_CONFIRM_REASON = "用户确认档案";

// ---------- 谁在写 ----------

interface Writer {
  by: MemoryAuthor;
  /** by=dot 时是调用方。 */
  dot: Dot | null;
}

/**
 * 谁在写：`by` 由路由或工具固定，也不信负载（8.2），按 actor 认：Dot 的工具调用是 dot（调用方由 callerDot 认准），
 * 网页是 user。别的身份（运行时、执行器……）不能写记忆和档案。
 */
function writerOf(d: Draft, cmd: Command): Writer {
  if (cmd.actor === "dot") return { by: "dot", dot: callerDot(d, cmd) };
  if (cmd.actor === "user") return { by: "user", dot: null };
  reject("forbidden", "只有 Dot 和用户能写记忆");
}

/** 理由：Dot 写的必填、一行；你写的可以不填，平台补上 fallback。 */
function reasonOf(w: Writer, raw: string | undefined, fallback: string): string {
  if (w.by === "user" && (raw ?? "").trim() === "") return fallback;
  return checkMemoryReason(raw ?? "");
}

/** 你改、删时必须带打开时看到的版本；和现在的不等返回 conflict（3.6）。Dot 带了也核对。 */
function checkBaseRev(w: Writer, baseRev: number | undefined, current: number, what: "memory" | "profile"): void {
  if (baseRev === undefined) {
    if (w.by === "user") reject("bad_request", "要带 baseRev（打开时看到的版本）");
    return;
  }
  if (baseRev !== current) reject("conflict", baseRevConflict(what, current));
}

function baseRevConflict(what: "memory" | "profile", current: number): string {
  return what === "memory" ? `这条记忆已经被改过（现在是第 ${current} 版），请重新加载` : `用户档案已经被改过（现在是第 ${current} 版），请重新加载`;
}

// ---------- 读 ----------

function liveMemories(d: Draft, dotId: string): Memory[] {
  return d.find("memories", { dotId, status: "live" });
}

function currentProfile(d: Draft): UserProfile {
  return d.get("userProfile", PROFILE_SCOPE) ?? emptyUserProfile();
}

/** 记忆必须存在；Dot 只能动自己的（callerDot 认准的调用方），你能动任何 Dot 的。 */
function ownedMemory(d: Draft, w: Writer, memoryId: string): Memory {
  const m = d.get("memories", memoryId);
  if (!m) reject("not_found", `记忆 ${memoryId} 不存在`);
  if (w.dot && m.dotId !== w.dot.id) reject("forbidden", "这条记忆不是你的");
  return m;
}

function contentOf(m: Memory): MemoryContent {
  return { type: m.type, title: m.title, description: m.description, body: m.body, origin: m.origin, originRef: m.originRef };
}

function sameContent(a: MemoryContent, b: MemoryContent): boolean {
  return (
    a.type === b.type &&
    a.title === b.title &&
    a.description === b.description &&
    a.body === b.body &&
    a.origin === b.origin &&
    a.originRef === b.originRef
  );
}

/** 条数上限（maxEntriesPerDot）：新建、恢复都会多一条 live 的。 */
function checkEntryCount(d: Draft, dotId: string): void {
  const max = d.settings().memory.maxEntriesPerDot;
  const n = d.count("memories", { dotId, status: "live" });
  if (n >= max) reject("limit_exceeded", `记忆已经有 ${n} 条，到了上限（设置里的上限 ${max} 条），先删掉或合并不用的`);
}

/** 同名核对（新建、修改、撤销出来的内容都要过）：同一个 Dot 的 live 记忆里不能有同名的。 */
function checkTitleFree(d: Draft, dotId: string, title: string, exceptId: string | null, dupHint: string): void {
  const dup = sameTitle(liveMemories(d, dotId), title, exceptId);
  if (dup) reject("invalid_state", `已有同名的记忆 ${dup.id}，${dupHint}`);
}

// ---------- 写入记录和仓库 ----------

interface WriteInput {
  scope: string;
  memoryId: string | null;
  op: MemoryWriteOp;
  w: Writer;
  reason: string;
  revertOf: string | null;
  prevWriteId: string | null;
  after: MemoryContent | ProfileContent | null;
}

/**
 * 记一次写入（3.4）：MemoryWrite 的 rev 是这个仓库的 headRev+1，MemoryRepo 跟着加一，再排 memory.commit。
 * 同一个仓库已有还没开始的 memory.commit（或重建）就不再排：一次执行会把落后的版本全部提交（8.1）。
 * 正在跑的那个不算：它可能已经读过写入记录，这一次的要等下一个提交。
 */
function recordWrite(d: Draft, cmd: Command, x: WriteInput, writeId: string): MemoryWrite {
  const repo = d.get("memoryRepos", x.scope) ?? { id: x.scope, headRev: 0, committedRev: 0, headOid: null, lastError: null, updatedAt: d.now };
  const rev = repo.headRev + 1;
  const write = d.put("memoryWrites", {
    id: writeId,
    scope: x.scope,
    rev,
    memoryId: x.memoryId,
    op: x.op,
    by: x.w.by,
    byDotId: x.w.dot?.id ?? null,
    reason: x.reason,
    revertOf: x.revertOf,
    prevWriteId: x.prevWriteId,
    after: x.after,
    commandId: cmd.commandId,
    at: d.now,
  });
  d.put("memoryRepos", { ...repo, headRev: rev, updatedAt: d.now });
  const waiting = d.effects({ queueKey: `memory:${x.scope}`, type: ["memory.commit", "memory.repo.rebuild"], status: ["pending"] });
  if (waiting.length === 0) d.effect({ type: "memory.commit", payload: { scope: x.scope } });
  return write;
}

const MEMORY_VERB: Record<"create" | "update" | "delete" | "restore", string> = {
  create: "新建了",
  update: "修改了",
  delete: "删除了",
  restore: "恢复了",
};

/**
 * 写一条记忆（新建、修改、删除、恢复都走这里）：Memory 的 rev 加一，记写入，你改的给那个 Dot 投一条 held 的 memory_changed（6.3）。
 * 投递只有编号和折成一行的标题，不夹正文（D-207）；Dot 自己写的不投。
 */
function writeMemory(
  d: Draft,
  cmd: Command,
  w: Writer,
  x: { prev: Memory | null; dotId: string; op: "create" | "update" | "delete" | "restore"; content: MemoryContent; reason: string; revertOf?: string | null },
): { memory: Memory; write: MemoryWrite } {
  const writeId = d.newId("memoryWrite");
  const memoryId = x.prev?.id ?? d.newId("memory");
  const memory = d.put("memories", {
    ...x.content,
    id: memoryId,
    dotId: x.dotId,
    rev: (x.prev?.rev ?? 0) + 1,
    status: x.op === "delete" ? "deleted" : "live",
    createdAt: x.prev?.createdAt ?? d.now,
    updatedAt: d.now,
    createdBy: x.prev?.createdBy ?? w.by,
    updatedBy: w.by,
    lastWriteId: writeId,
  });
  const write = recordWrite(
    d,
    cmd,
    {
      scope: x.dotId,
      memoryId,
      op: x.op,
      w,
      reason: x.reason,
      revertOf: x.revertOf ?? null,
      prevWriteId: x.prev?.lastWriteId ?? null,
      after: x.op === "delete" ? null : x.content,
    },
    writeId,
  );
  if (w.by === "user" && !d.get("dots", x.dotId)?.archivedAt) {
    deliver(d, {
      dotId: x.dotId,
      kind: "memory_changed",
      source: "platform",
      text: `用户${MEMORY_VERB[x.op]}你的记忆 ${memoryId}「${oneLine(memory.title, 80)}」。需要时用 memory_view 查看最新内容。`,
      attrs: { memory: memoryId },
      held: true,
    });
  }
  d.result = { memoryId, rev: memory.rev, writeId: write.id, status: memory.status };
  return { memory, write };
}

/**
 * 改写用户档案（5.3）：rev 加一、记写入；内容变了的给每个 Dot 两条 held 的投递（总 Dot 自己改的不给它），
 * 那个 Dot 还没送出去的旧档案投递作废（6.3）；总 Dot 改的通知你。confirm（你确认总 Dot 改过的档案）不投递、不通知。
 */
function writeProfile(d: Draft, cmd: Command, w: Writer, x: { body: string; reason: string; confirm: boolean; revertOf?: string | null }): UserProfile {
  const prev = currentProfile(d);
  const writeId = d.newId("memoryWrite");
  const profile = d.put("userProfile", {
    id: PROFILE_SCOPE,
    rev: prev.rev + 1,
    body: x.body,
    updatedAt: d.now,
    updatedBy: w.by,
    updatedByDotId: w.dot?.id ?? null,
    lastWriteId: writeId,
  });
  recordWrite(
    d,
    cmd,
    {
      scope: PROFILE_SCOPE,
      memoryId: null,
      op: "profile",
      w,
      reason: x.reason,
      revertOf: x.revertOf ?? null,
      prevWriteId: prev.lastWriteId,
      after: { body: x.body },
    },
    writeId,
  );
  d.result = { rev: profile.rev, writeId };
  if (x.confirm) return profile;
  for (const dot of d.find("dots", {}, { orderBy: "createdAt" })) {
    if (dot.archivedAt) continue;
    // 总 Dot 自己改的不给它投新的（它刚写过，知道内容），但它手上还没送出去的旧版照样作废：
    // 否则下一批里还有"第 N-1 版取代系统提示词里那一版"，把它刚改的又盖回去（6.3 只送最新的一版）。
    if (w.dot && dot.id === w.dot.id) dropOldProfileDeliveries(d, dot.id, profile.rev);
    else deliverProfile(d, dot.id, profile);
  }
  if (w.dot) {
    notify(d, "user_profile_changed", `总 Dot 改了用户档案：${oneLine(x.reason, 200)}`, `第 ${profile.rev} 版。可以在记忆页的档案历史里查看改了什么、一键撤销。`, {
      dotId: w.dot.id,
    });
  }
  return profile;
}

/** 给一个 Dot 投新档案（6.3）：先作废它还没送出去的旧档案投递，再投"平台的一句话 + 新档案全文"两条 held 的。 */
function deliverProfile(d: Draft, dotId: string, profile: UserProfile): void {
  const rev = String(profile.rev);
  dropOldProfileDeliveries(d, dotId, profile.rev);
  deliver(d, {
    dotId,
    kind: "platform_notice",
    source: "platform",
    text: `用户档案改了（第 ${rev} 版），下一项是最新全文，取代系统提示词里那一版。`,
    attrs: { profile_rev: rev },
    held: true,
  });
  const src = profileItemSource(profile);
  deliver(d, { dotId, kind: "user_profile", source: src.source, text: renderProfile(profile), attrs: { ...src.attrs, profile_rev: rev }, held: true });
}

/** 作废一个 Dot 还没送出去的旧档案投递（带 profile_rev 的 platform_notice 和 user_profile，6.3）。 */
function dropOldProfileDeliveries(d: Draft, dotId: string, rev: number): void {
  for (const old of d.find("deliveries", { dotId, status: ["held", "pending"], kind: ["user_profile", "platform_notice"] })) {
    if (old.attrs.profile_rev === undefined) continue;
    d.put("deliveries", { ...old, status: "dropped", droppedReason: `已有更新的用户档案（第 ${rev} 版）` });
  }
}

// ---------- 撤销（3.6） ----------

/**
 * 撤销的理由（3.6）：总是"撤销 <写入编号>（<时间>）"，网页和 git 历史靠它认出撤销；你填了说明的接在后面
 * （"撤销 mwr_…（时间）：说明"），合起来超过理由的上限时把说明截短。
 */
function revertReason(target: Pick<MemoryWrite, "id" | "at">, raw: string | undefined): string {
  const head = `撤销 ${target.id}（${localMinute(target.at)}）`;
  if ((raw ?? "").trim() === "") return head;
  const note = checkMemoryReason(raw ?? "");
  const room = MEMORY_REASON_MAX - head.length - 1;
  if (room <= 1) return head;
  return `${head}：${note.length <= room ? note : `${note.slice(0, room - 1)}…`}`;
}

function revertMemory(d: Draft, cmd: Command, user: Writer, target: MemoryWrite, baseRev: number, reason: string): void {
  const m = must(d, "memories", target.memoryId!, "记忆");
  must(d, "dots", m.dotId, "Dot");
  if (baseRev !== m.rev) reject("conflict", baseRevConflict("memory", m.rev));
  const dupHint = "先改那一条的标题";
  const base = { prev: m, dotId: m.dotId, reason, revertOf: target.id };
  switch (target.op) {
    case "create":
    case "restore":
      // 撤销新建、撤销恢复：再删掉。
      if (m.status === "deleted") reject("invalid_state", "这条记忆已经删除了");
      writeMemory(d, cmd, user, { ...base, op: "delete", content: contentOf(m) });
      return;
    case "update": {
      if (m.status === "deleted") reject("invalid_state", "这条记忆已经删除了，先撤销那次删除");
      const content = previousContent(d, target);
      if (sameContent(content, contentOf(m))) reject("bad_request", "撤销后的内容和现在一样，不用撤销");
      // 不按现在的 entryMaxChars 核对：恢复的是写入时已经核对过的内容，调小上限不追溯已有的（8.6），撤销也不例外。
      checkTitleFree(d, m.dotId, content.title, m.id, dupHint);
      writeMemory(d, cmd, user, { ...base, op: "update", content });
      return;
    }
    case "delete": {
      if (m.status !== "deleted") reject("invalid_state", "这条记忆现在没有删除，不用撤销那次删除");
      // 恢复成删除前的内容：那次删除之前的写入（后来又删过一次、中间改过的，以被撤销的那次为准）。
      const content = previousContent(d, target);
      checkTitleFree(d, m.dotId, content.title, m.id, dupHint);
      checkEntryCount(d, m.dotId);
      writeMemory(d, cmd, user, { ...base, op: "restore", content });
      return;
    }
    default:
      reject("bad_request", "这次写入不能这样撤销");
  }
}

/** 被撤销的那次之前的内容：prevWriteId 那次的 after。 */
function previousContent(d: Draft, target: MemoryWrite): MemoryContent {
  const prev = target.prevWriteId ? d.get("memoryWrites", target.prevWriteId) : null;
  const after = prev?.after;
  if (!after || !("title" in after)) reject("invalid_state", "找不到这次写入之前的内容，没法撤销");
  return after;
}

function revertProfile(d: Draft, cmd: Command, user: Writer, target: MemoryWrite, baseRev: number, reason: string): void {
  const cur = currentProfile(d);
  if (baseRev !== cur.rev) reject("conflict", baseRevConflict("profile", cur.rev));
  // 恢复成被撤销那次之前的一版；它是第一次写入时，之前是空档案。
  const prev = target.prevWriteId ? d.get("memoryWrites", target.prevWriteId) : null;
  if (target.prevWriteId && (!prev?.after || !("body" in prev.after) || "title" in prev.after)) {
    reject("invalid_state", "找不到这次写入之前的档案，没法撤销");
  }
  const body = prev?.after?.body ?? "";
  if (body === cur.body) reject("bad_request", "撤销后的档案和现在一样，不用撤销");
  // 不按现在的 profileMaxChars 核对：恢复的是写入时已经核对过的一版（和记忆的撤销一样）。
  writeProfile(d, cmd, user, { body, reason, confirm: false, revertOf: target.id });
}

// ---------- 处理函数 ----------

export const memoryHandlers: H = {
  "memory.create"(d, cmd) {
    const p = cmd.body.payload;
    const w = writerOf(d, cmd);
    // Dot 只能给自己建：callerDot 已经核对过载荷里的 dotId 就是调用方。
    const dot = w.dot ?? must(d, "dots", p.dotId, "Dot");
    const content: MemoryContent = {
      type: p.type,
      title: checkMemoryTitle(p.title),
      description: checkMemoryDescription(p.description),
      body: p.body,
      origin: p.origin,
      originRef: checkOriginRef(p.originRef),
    };
    const reason = reasonOf(w, p.reason, USER_EDIT_REASON);
    checkBodyLength(content.body, "正文", d.settings().memory.entryMaxChars);
    checkTitleFree(d, dot.id, content.title, null, w.by === "dot" ? "用 memory_update 修改它" : "改那一条，或者换一个标题");
    checkEntryCount(d, dot.id);
    writeMemory(d, cmd, w, { prev: null, dotId: dot.id, op: "create", content, reason });
  },

  "memory.update"(d, cmd) {
    const p = cmd.body.payload;
    const w = writerOf(d, cmd);
    const m = ownedMemory(d, w, p.memoryId);
    must(d, "dots", m.dotId, "Dot");
    checkBaseRev(w, p.baseRev, m.rev, "memory");
    if (m.status === "deleted") reject("invalid_state", w.by === "dot" ? "这条记忆已经删除了，要用就新建一条" : "这条记忆已经删除了，先撤销那次删除");
    const cur = contentOf(m);
    const next: MemoryContent = {
      type: p.type ?? cur.type,
      title: p.title === undefined ? cur.title : checkMemoryTitle(p.title),
      description: p.description === undefined ? cur.description : checkMemoryDescription(p.description),
      body: p.body ?? cur.body,
      origin: p.origin ?? cur.origin,
      originRef: p.originRef === undefined ? cur.originRef : checkOriginRef(p.originRef),
    };
    const reason = reasonOf(w, p.reason, USER_EDIT_REASON);
    if (sameContent(next, cur)) reject("bad_request", "什么都没改：至少改一个字段");
    // 正文没改的不按现在的上限核对：调小了 entryMaxChars，已有的长记忆照样能改标题（8.6"下次改时要改短"指的是改正文）。
    if (p.body !== undefined) checkBodyLength(next.body, "正文", d.settings().memory.entryMaxChars);
    checkTitleFree(d, m.dotId, next.title, m.id, "换一个标题");
    writeMemory(d, cmd, w, { prev: m, dotId: m.dotId, op: "update", content: next, reason });
  },

  "memory.delete"(d, cmd) {
    // 归档后仍允许用户清理记忆。删除保留写入历史，彻底脱敏另走 secret.purge_leak。
    const p = cmd.body.payload;
    const w = writerOf(d, cmd);
    const m = ownedMemory(d, w, p.memoryId);
    checkBaseRev(w, p.baseRev, m.rev, "memory");
    if (m.status === "deleted") reject("invalid_state", "这条记忆已经删除了");
    const reason = reasonOf(w, p.reason, USER_EDIT_REASON);
    writeMemory(d, cmd, w, { prev: m, dotId: m.dotId, op: "delete", content: contentOf(m), reason });
  },

  "memory.revert"(d, cmd) {
    // 只许你发（USER_ONLY_COMMANDS 已经挡住别的身份）。
    const p = cmd.body.payload;
    const user: Writer = { by: "user", dot: null };
    const target = d.get("memoryWrites", p.writeId);
    if (!target) reject("not_found", `写入 ${p.writeId} 不存在`);
    const reason = revertReason(target, p.reason);
    if (target.scope === PROFILE_SCOPE) revertProfile(d, cmd, user, target, p.baseRev, reason);
    else revertMemory(d, cmd, user, target, p.baseRev, reason);
  },

  "memory.usage"(d, cmd) {
    // 一轮结束时由 DotRuntime 提交（4.6）；重放靠命令编号 cmd:memuse:<轮次> 去重（命令总线的回执），这里每次都加一。
    if (cmd.actor !== "runtime") reject("forbidden", "使用次数只由运行时提交");
    const p = cmd.body.payload;
    const dot = must(d, "dots", p.dotId, "Dot");
    if (Number.isNaN(Date.parse(p.at))) reject("bad_request", "at 不是时间");
    // 去重；一轮最多计 50 条，再多的忽略。不是这个 Dot 的、不存在的跳过（删掉的照样算：memory_view 能读删掉的）。
    const ids = [...new Set(p.memoryIds)].slice(0, MEMORY_USAGE_MAX_PER_TURN);
    let counted = 0;
    for (const id of ids) {
      const m = d.get("memories", id);
      if (!m || m.dotId !== dot.id) continue;
      const u = d.get("memoryUsage", id);
      const last = u?.lastUsedAt ?? null;
      d.put("memoryUsage", {
        id,
        dotId: dot.id,
        useCount: (u?.useCount ?? 0) + 1,
        // 不往回改：晚到的旧一轮不把最后使用时间改早。
        lastUsedAt: last !== null && last > p.at ? last : p.at,
      });
      counted++;
    }
    if (counted === 0) reject("bad_request", "没有可以计数的记忆");
    d.result = { counted };
  },

  "user_profile.update"(d, cmd) {
    const p = cmd.body.payload;
    const w = writerOf(d, cmd);
    // 专业 Dot 不能改档案（5.3）：工具集里没有，直接提交的在这里拒绝。
    if (w.dot) requireRole(d, w.dot, "chief");
    const cur = currentProfile(d);
    checkBaseRev(w, p.baseRev, cur.rev, "profile");
    // 内容没变化的拒绝；唯一的例外是你确认总 Dot 改过的档案（5.3），你已经是最后保存的人时照样拒绝。
    const unchanged = p.body === cur.body;
    const confirm = unchanged && w.by === "user" && cur.updatedBy === "dot";
    if (unchanged && !confirm) reject("bad_request", "档案内容没有变化");
    // 字数上限只管改了的内容（和 memory.update 一样，审查 api-2）：调低上限后，确认原样的旧档案照样可以（5.3、8.6）。
    if (!unchanged) checkBodyLength(p.body, "用户档案", d.settings().memory.profileMaxChars);
    const reason = reasonOf(w, p.reason, confirm ? PROFILE_CONFIRM_REASON : USER_EDIT_REASON);
    writeProfile(d, cmd, w, { body: p.body, reason, confirm });
  },
};
