// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 15（9.4）：中途崩溃重启，按重启测试的表逐种状态核对（D-151、5.8）。第二部分：queued（等批准、等名额、等工作区初始化）、idle、completed 的 Agent，
// 以及 Dot 自己（崩溃时正在跑一轮）和正常关闭再启动。running、waiting、starting 的在 s15-restart-reconcile.test.ts；收尾、受限、额度续跑、停止的在 s15-restart-finishing.test.ts。
// 表驱动："Agent 的每种状态 × 每种请求 × 每种待执行动作"。每一行在第一个服务里把 Agent 推到某个状态，
// 然后模拟崩溃（不走正常退出、子进程不结束、旧服务什么都写不进数据库），对同一个数据库重新启动，
// 核对对账结果：中断的 Agent、过期或转换的请求、取消的绑定进程动作、重新排队的可重放动作、残留进程的清理、
// 给 Dot 的重启通知和给你的重启摘要。
import { existsSync, readFileSync, readdirSync, watch, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { isProcessBound, type Command, type CommandOutcome, type EffectType } from "@opendots/contracts";
import { Scenario, allText, fauxAssistantMessage, git, scenarioProcessesAlive, type FakeAgentSession, type TurnScript } from "../src/index.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

// ---------- 小工具 ----------

const REJECTED = (cmd: Command, message: string): CommandOutcome => ({ status: "rejected", commandId: cmd.commandId, code: "internal", message, duplicate: false });

interface CrashOptions {
  /** 卡住的调用：旧服务停下的时候放开（以出错结束），免得关闭时一直等它。 */
  releases?: (() => void)[];
  /**
   * false：崩溃时不中止正在跑的动作（真实的崩溃里，动作自己来不及收拾它开的进程，比如正在跑的项目检查）。
   * 默认 true：照 Scenario.restart 的写法中止它们。
   */
  abortEffects?: boolean;
  script?: TurnScript;
}

/** 模拟崩溃：从这一刻起旧服务的提交一律写不进数据库，再不走正常退出地关掉、对同一个数据目录重新启动（5.8）。 */
async function crashRestart(sc: Scenario, o: CrashOptions = {}): Promise<Scenario> {
  const releaseAll = () => {
    for (const r of o.releases ?? []) r();
  };
  sc.app.bus.submit = async (cmd: Command) => REJECTED(cmd, "模拟崩溃");
  const ex = sc.app.executor;
  if (o.abortEffects === false) {
    const priv = ex as unknown as { started: boolean; clearWake(): void };
    ex.stop = async () => {
      priv.started = false;
      priv.clearWake();
    };
  } else {
    const stopEx = ex.stop.bind(ex);
    ex.stop = (opts?: { abort?: boolean }) => {
      const p = stopEx(opts);
      releaseAll();
      return p;
    };
  }
  const dots = sc.app.dots;
  const stopDots = dots.stop.bind(dots);
  dots.stop = () => {
    const p = stopDots();
    releaseAll();
    return p;
  };
  return sc.restart({ crash: true, ...(o.script ? { script: o.script } : {}) });
}

/** 进程还活着（僵尸进程算已经结束）。 */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
  if (process.platform !== "linux") return true;
  const stat = `/proc/${pid}/stat`;
  if (!existsSync(stat)) return false;
  try {
    return !/^\d+ \(.*\) Z /.test(readFileSync(stat, "utf8"));
  } catch {
    return false;
  }
}

/** 等到某个状态出现：每发布一个事件检查一次条件（不轮询、不 sleep）。用在 settle 等不到的地方（有动作故意卡着）。 */
function waitFor(sc: Scenario, cond: () => boolean): Promise<void> {
  if (cond()) return Promise.resolve();
  return new Promise((resolve) => {
    const off = sc.app.bus.subscribe(() => {
      if (!cond()) return;
      off();
      resolve();
    });
  });
}

/** 本测试进程和它的祖先（跑测试的 shell 的命令行里也可能带着这段文字），不算。 */
function selfAndAncestors(): Set<number> {
  const out = new Set<number>();
  let pid = process.pid;
  while (pid > 1 && !out.has(pid)) {
    out.add(pid);
    try {
      pid = Number(/^\d+ \(.*\) \S+ (\d+)/.exec(readFileSync(`/proc/${pid}/stat`, "utf8"))![1]);
    } catch {
      break;
    }
  }
  return out;
}

/** 命令行里带着某段文字的进程（看项目检查、初始化命令在沙箱里开的整棵进程树：codex sandbox、bwrap、sh、sleep）。 */
function pidsMatching(token: string): number[] {
  const skip = selfAndAncestors();
  const out: number[] = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name) || skip.has(Number(name))) continue;
    try {
      if (readFileSync(`/proc/${name}/cmdline`, "utf8").split("\0").some((a) => a.includes(token)) && alive(Number(name))) out.push(Number(name));
    } catch {
      // 进程刚好退出了
    }
  }
  return out;
}

/** 等某个文件出现：用 fs.watch（inotify）等目录变化，不轮询。 */
function waitForFile(path: string): Promise<void> {
  return new Promise((resolve) => {
    const w = watch(dirname(path), () => {
      if (!existsSync(path)) return;
      w.close();
      resolve();
    });
    if (existsSync(path)) {
      w.close();
      resolve();
    }
  });
}

interface EffectRow {
  effect_id: string;
  effect_type: EffectType;
  queue_key: string;
  status: string;
}
function openEffects(sc: Scenario): EffectRow[] {
  return sc.app.db.raw.prepare("SELECT effect_id, effect_type, queue_key, status FROM effects WHERE status IN ('pending', 'running')").all() as unknown as EffectRow[];
}
function effectRow(sc: Scenario, id: string): EffectRow {
  return sc.app.db.raw.prepare("SELECT effect_id, effect_type, queue_key, status FROM effects WHERE effect_id = ?").get(id) as unknown as EffectRow;
}
function rootWs(sc: Scenario): string {
  return sc.find("workspaces", { kind: "project_root" })[0]!.id;
}

async function worktree(sc: Scenario, shortName: string): Promise<string> {
  const r = (await sc.run("dot", { type: "workspace.request", payload: { dotId: sc.dotId, projectId: sc.projectId, kind: "worktree", shortName } })) as { workspaceId: string };
  await sc.until("worktree 建好", () => sc.get("workspaces", r.workspaceId).status === "ready");
  return r.workspaceId;
}

interface SpawnOpts {
  tag: string;
  workspaceId?: string;
  preset?: "read_only" | "workspace_write" | "full_access";
  network?: boolean;
  changeScope?: string[];
}
/** 和 Dot 的 agent_spawn 提交同样的命令。简报里带 #标签，FakeCodex 的脚本按它决定这个 Agent 怎么做。 */
async function spawn(sc: Scenario, o: SpawnOpts): Promise<string> {
  const r = (await sc.run("dot", {
    type: "agent.spawn",
    payload: {
      dotId: sc.dotId,
      workspaceId: o.workspaceId ?? rootWs(sc),
      title: `Agent ${o.tag}`,
      brief: `任务 #${o.tag}：照做，完成后用 submit_report 汇报。`,
      preset: o.preset ?? "read_only",
      network: o.network ?? false,
      changeScope: o.changeScope ?? null,
    },
  })) as { agentId: string };
  return r.agentId;
}

async function setMaxAgents(sc: Scenario, n: number): Promise<void> {
  await sc.run("user", { type: "settings.update", payload: { patch: { maxConcurrentAgents: n } } });
}

/** 这次重启给 Dot 的那条通知（5.8 第 6 步）。 */
function restartNotice(sc: Scenario) {
  return sc.deliveries({ kind: "platform_notice" }).filter((d) => d.attrs.restart !== undefined);
}

function sendFromDot(sc: Scenario, agentId: string, text: string, mode: "queue" | "steer" | "interrupt_then_send" = "queue") {
  return sc.run("dot", { type: "agent.message.send", payload: { agentId, text, mode, from: "dot" } });
}

/** 这个 Agent 最近一轮 OpenDots 做的检查点提交（6.2），看提交信息和改了哪些文件。 */
function checkpointLog(path: string): string {
  return git(path, "log", "-n", "5", "--format=%B%n--files--", "--name-only");
}

// ---------- 表 ----------

type Phase = "before" | "after";
type Ctx = Record<string, unknown> & { releases?: (() => void)[]; abortEffects?: boolean };

interface Row {
  name: string;
  /** 通过 /proc 验证真实 Linux 沙箱进程树，不能用 Windows 命令替身代替。 */
  linuxOnly?: boolean;
  /** 这个 Agent 在 Codex 里怎么做：按 #标签区分；phase 区分崩溃前、重启后。 */
  script?: (sess: FakeAgentSession, turn: { turnId: string; text: string; index: number }, tag: string, phase: Phase) => Promise<void> | void;
  setup(sc: Scenario): Promise<Ctx>;
  check(s2: Scenario, ctx: Ctx): Promise<void>;
}

const ROWS: Row[] = [
  {
    name: "queued（等你批准派活）：平台请求不受影响，Agent 保持 queued，批准后照常启动",
    async setup(sc) {
      const a = await spawn(sc, { tag: "net", network: true });
      await sc.until("等批准", () => sc.get("agents", a).queuedReason === "spawn_approval");
      return { a, req: sc.get("agents", a).spawnApprovalRequestId };
    },
    async check(s2, c) {
      const a = s2.get("agents", c.a as string);
      expect(a.status).toBe("queued");
      expect(a.queuedReason).toBe("spawn_approval");
      const r = s2.get("requests", c.req as string);
      expect(r.status).toBe("pending");
      expect(r.responseCapability).toBe("platform");
      expect(s2.codex.session(c.a as string)).toBeNull();
      // 没有被中断的 Agent、没有没送达的消息：不用通知 Dot。
      expect(restartNotice(s2)).toHaveLength(0);
      await s2.run("user", { type: "request.respond", payload: { requestId: c.req as string, by: "user", optionId: "approve", text: null } });
      const sess = await s2.codex.waitSession(c.a as string);
      await s2.settle();
      expect(sess.turns[0]!.text).toContain("#net");
    },
  },
  {
    name: "queued（为了送待送答案而排队）：待送答案的引用清掉、列给 Dot，不在名额空出来时自动开新一轮；答案留在请求上，下次开新一轮附上",
    script(sess, _turn, tag, phase) {
      if (phase !== "before") return;
      if (tag === "q") {
        sess.request({ kind: "agent_question", body: "接口要不要分页？" });
        return sess.submitReport({ summary: "列了接口" }).then(() => sess.endTurn("completed"));
      }
      if (tag === "hog") sess.message("占着名额");
    },
    async setup(sc) {
      await setMaxAgents(sc, 1);
      const a = await spawn(sc, { tag: "q" });
      await sc.until("A 交了汇报，提问转为用新消息回答", () => sc.get("agents", a).status === "completed");
      const q = sc.one("requests", { agentId: a, kind: "agent_question" });
      expect(q).toMatchObject({ status: "pending", responseCapability: "message" });
      const b = await spawn(sc, { tag: "hog" });
      await sc.until("B 在跑", () => sc.get("agents", b).status === "running");
      await sc.run("user", { type: "request.respond", payload: { requestId: q.id, by: "user", optionId: null, text: "要分页，每页 50 条" } });
      await sc.settle();
      const cur = sc.get("agents", a);
      expect(cur.status).toBe("queued");
      expect(cur.pendingAnswerRequestIds).toEqual([q.id]);
      return { a, b, q: q.id, thread: cur.nativeThreadId };
    },
    async check(s2, c) {
      const a = s2.get("agents", c.a as string);
      expect(a.pendingAnswerRequestIds).toEqual([]);
      expect(a.status).toBe("completed");
      expect(s2.get("agents", c.b as string).status).toBe("interrupted");
      // 名额空出来了，也不自动开新一轮（5.8 第 3 步）。
      expect(s2.codex.session(c.a as string)).toBeNull();
      expect(s2.get("requests", c.q as string)).toMatchObject({ status: "answered", responseCapability: "message" });
      const notice = restartNotice(s2)[0]!.text;
      expect(notice).toContain("接口要不要分页？");
      expect(notice).toContain(c.b as string);
      await sendFromDot(s2, c.a as string, "按这个改");
      const sess = await s2.codex.waitSession(c.a as string);
      await s2.settle();
      expect(sess.input.resume?.nativeThreadId).toBe(c.thread);
      expect(sess.turns[0]!.text).toContain("要分页，每页 50 条");
      expect(sess.turns[0]!.text).toContain("按这个改");
      expect(s2.get("requests", c.q as string).status).toBe("resolved");
    },
  },
  {
    name: "queued（为了发消息而排队、待发列表里有消息）：消息清空、列给 Dot；没东西可发了，退回原来的状态，不自动开新一轮",
    script(sess, _turn, tag, phase) {
      if (phase !== "before") return;
      if (tag === "early") return sess.submitReport({ summary: "做完了" }).then(() => sess.endTurn("completed"));
      if (tag === "hog") sess.message("占着名额");
    },
    async setup(sc) {
      await setMaxAgents(sc, 1);
      const a = await spawn(sc, { tag: "early" });
      await sc.until("A 完成", () => sc.get("agents", a).status === "completed");
      const b = await spawn(sc, { tag: "hog" });
      await sc.until("B 在跑", () => sc.get("agents", b).status === "running");
      await sendFromDot(sc, a, "再把 README 也改了");
      await sc.settle();
      const cur = sc.get("agents", a);
      expect(cur).toMatchObject({ status: "queued", queuedReason: "concurrency", pendingIntent: "send", queuedFrom: "completed" });
      expect(cur.outbox.map((m) => m.text)).toEqual(["再把 README 也改了"]);
      return { a, b };
    },
    async check(s2, c) {
      const a = s2.get("agents", c.a as string);
      expect(a.status).toBe("completed");
      expect(a.outbox).toEqual([]);
      expect(a.pendingIntent).toBeNull();
      const notice = restartNotice(s2)[0]!.text;
      expect(notice).toContain("没有送达");
      expect(notice).toContain("再把 README 也改了");
      expect(s2.codex.session(c.a as string)).toBeNull();
      // 名额空出来也不自动开。
      await s2.run("dot", { type: "agent.stop", payload: { agentId: c.b as string, by: "dot" } });
      await s2.settle();
      expect(s2.codex.session(c.a as string)).toBeNull();
      expect(s2.get("agents", c.a as string).status).toBe("completed");
    },
  },
  {
    name: "idle（被你中断后空闲，进程还在）：保持 idle，进程清理，不算被中断；再发消息时先恢复会话",
    script(sess, _turn, tag, phase) {
      if (tag === "idle" && phase === "before" && sess.turns.length === 1) sess.message("干着");
    },
    async setup(sc) {
      const a = await spawn(sc, { tag: "idle" });
      await sc.until("在跑", () => sc.get("agents", a).status === "running");
      await sc.run("user", { type: "agent.interrupt", payload: { agentId: a } });
      await sc.until("idle，进程还在", () => sc.get("agents", a).status === "idle" && sc.get("agents", a).sessionLoaded);
      return { a, thread: sc.get("agents", a).nativeThreadId, gen: sc.get("agents", a).generation };
    },
    async check(s2, c) {
      await expectRestingResumes(s2, c, "idle");
    },
  },
  {
    name: "completed（交过汇报，进程还在）：保持 completed，进程清理，不算被中断；再发消息时先恢复会话",
    script(sess, _turn, tag, phase) {
      if (tag === "fin" && phase === "before") return sess.submitReport({ summary: "做完了" }).then(() => sess.endTurn("completed"));
    },
    async setup(sc) {
      const a = await spawn(sc, { tag: "fin" });
      await sc.until("completed，进程还在", () => sc.get("agents", a).status === "completed" && sc.get("agents", a).sessionLoaded);
      return { a, thread: sc.get("agents", a).nativeThreadId, gen: sc.get("agents", a).generation };
    },
    async check(s2, c) {
      await expectRestingResumes(s2, c, "completed");
    },
  },
  {
    name: "queued（等工作区初始化）× workspace.init 在跑（初始化命令还在沙箱里）：残留的初始化进程被清理，初始化重新跑，工作区就绪后 Agent 照常启动",
    linuxOnly: true,
    script(sess, _turn, tag) {
      if (tag === "init") sess.message("开始了");
    },
    async setup(sc) {
      await sc.run("user", { type: "command_config.propose", payload: { projectId: sc.projectId, kind: "init", name: "deps", commandLine: "test -f go.flag || { echo up > started.flag; sleep 30118; }" } });
      const req = sc.find("requests", { kind: "command_config_approval", status: "pending" })[0]!;
      await sc.run("user", { type: "request.respond", payload: { requestId: req.id, by: "user", optionId: "approve", text: null } });
      const r = (await sc.run("dot", { type: "workspace.request", payload: { dotId: sc.dotId, projectId: sc.projectId, kind: "worktree", shortName: "init" } })) as { workspaceId: string };
      const ws = r.workspaceId;
      // settle 等不到：初始化命令一直在跑。
      await waitFor(sc, () => sc.get("workspaces", ws).status === "initializing");
      const path = sc.get("workspaces", ws).path;
      await waitForFile(join(path, "started.flag"));
      const a = await spawn(sc, { tag: "init", workspaceId: ws, preset: "workspace_write" });
      await waitFor(sc, () => sc.get("agents", a).queuedReason === "workspace_not_ready");
      const leftovers = pidsMatching("30118");
      expect(leftovers.length).toBeGreaterThan(0);
      writeFileSync(join(path, "go.flag"), "");
      return { a, ws, leftovers, abortEffects: false };
    },
    async check(s2, c) {
      for (const pid of c.leftovers as number[]) expect(alive(pid), `初始化的进程 ${pid} 应已结束`).toBe(false);
      expect(pidsMatching("30118")).toEqual([]);
      expect(s2.get("workspaces", c.ws as string).status).toBe("ready");
      const sess = await s2.codex.waitSession(c.a as string);
      await s2.settle();
      expect(sess.turns[0]!.text).toContain("#init");
      expect(s2.get("agents", c.a as string).status).toBe("running");
    },
  },
];

async function expectRestingResumes(s2: Scenario, c: Ctx, status: "idle" | "completed"): Promise<void> {
  const a = s2.get("agents", c.a as string);
  expect(a.status).toBe(status);
  expect(a.sessionLoaded).toBe(false);
  for (const n of restartNotice(s2)) expect(n.text).not.toContain(c.a as string);
  expect(s2.codex.session(c.a as string)).toBeNull();
  // 进程不在：先 thread/resume 恢复会话，再开新一轮（4.9）。
  await sendFromDot(s2, c.a as string, "接着来");
  const sess = await s2.codex.waitSession(c.a as string);
  await s2.settle();
  expect(sess.input.resume?.nativeThreadId).toBe(c.thread);
  expect(sess.input.generation).toBe((c.gen as number) + 1);
  expect(sess.turns[0]!.text).toContain("接着来");
}

for (const row of ROWS) {
  test.runIf(!row.linuxOnly || process.platform === "linux")(`场景 15：${row.name}`, async () => {
    let phase: Phase = "before";
    const tags = new Map<string, string>();
    const script: TurnScript = (sess, turn) => {
      const tag = tags.get(sess.input.agentId) ?? /#([a-z]+)/.exec(turn.text)?.[1] ?? "";
      tags.set(sess.input.agentId, tag);
      return row.script?.(sess, turn, tag, phase);
    };
    s = await Scenario.create({ script });
    const sc = s;
    const ctx = await row.setup(sc);

    // 崩溃前的样子：活着的进程、没做完的动作、对账和重启摘要的次数。
    const leftovers = sc.find("processes", { status: "running" });
    const open = openEffects(sc);
    const bound = open.filter((e) => isProcessBound(e.effect_type));
    const replayable = open.filter((e) => !isProcessBound(e.effect_type));
    const summaries = sc.find("notifications", { kind: "restart_summary" }).length;
    const reconciles = sc.events("runtime.reconciled").length;
    const notices = restartNotice(sc).length;
    const activeAgents = sc.find("agents", { status: ["starting", "running", "waiting", "finishing", "stopping"] }).length;
    const liveRequests = sc.find("requests", { responseCapability: "live", status: ["pending", "answered"] }).length;

    phase = "after";
    const s2 = await crashRestart(sc, { releases: ctx.releases ?? [], abortEffects: ctx.abortEffects ?? true, script });
    s = s2;
    await s2.settle();

    // 5.8 第 1 步：残留进程清理掉，记录改为已退出（重启清理）。
    const leftoverAlive = await scenarioProcessesAlive(leftovers.map((p) => ({ processId: p.id, pid: p.pid, startedAtOs: p.startedAtOs, container: p.container })));
    for (const [i, p] of leftovers.entries()) {
      expect(leftoverAlive[i], `残留进程 ${p.pid}（${p.commandLine.slice(0, 80)}）应已结束`).toBe(false);
      expect(s2.get("processes", p.id)).toMatchObject({ status: "exited", terminateReason: "restart_cleanup" });
    }
    // 第 2 步：一次对账。
    const rec = s2.events("runtime.reconciled");
    expect(rec).toHaveLength(reconciles + 1);
    const recPayload = rec.at(-1)!.payload as { effects: number; cleanedProcesses: number };
    expect(recPayload.cleanedProcesses).toBe(leftovers.length);
    // 第 5 步：绑定进程的动作取消，可重放的重新排队、照常跑完。
    expect(recPayload.effects).toBe(bound.length);
    for (const e of bound) expect(effectRow(s2, e.effect_id).status, `${e.effect_type} 应已取消`).toBe("cancelled");
    for (const e of replayable) expect(effectRow(s2, e.effect_id).status, `${e.effect_type} 应重新执行`).toBe("succeeded");
    // 第 6 步：给你一条重启摘要；有通知的话 Dot 收到了。
    const summary = s2.find("notifications", { kind: "restart_summary" });
    expect(summary).toHaveLength(summaries + 1);
    const newNotices = restartNotice(s2).length - notices;
    expect(newNotices).toBeLessThanOrEqual(1);
    const body = summary.sort((x, y) => (x.createdAt < y.createdAt ? -1 : 1)).at(-1)!.body;
    expect(body).toContain(`清理残留进程 ${leftovers.length} 个`);
    expect(body).toContain(`中断或恢复的 Agent ${activeAgents} 个`);
    expect(body).toContain(`过期或转换的请求 ${liveRequests} 个`);
    expect(body).toContain(`取消的动作 ${bound.length} 个`);
    expect(body).toContain(`通知了 ${newNotices} 个 Dot`);
    for (const n of restartNotice(s2).slice(notices)) {
      expect(n.status).toBe("delivered");
      expect(s2.model.requests.some((r) => allText(r).includes(n.text.split("\n")[0]!))).toBe(true);
    }
    // 第 3 步：所有 Agent 的 sessionLoaded 一律为 false（续跑的除外，它们是重启后新开的进程）、待发列表清空。
    for (const a of s2.find("agents")) {
      if (s2.codex.session(a.id)) continue;
      expect(a.sessionLoaded).toBe(false);
      expect(a.outbox).toEqual([]);
    }

    await row.check(s2, ctx);
  });
}

test("场景 15：Dot 正在跑一轮时崩溃：对账把它改回 idle、这一轮记为结束；重建后最后一条是你的消息，直接续跑（5.8 第 8 步、D-144）", async () => {
  s = await Scenario.create();
  const sc = s;
  // 模型这一步一直不回（崩溃时 Dot 正在等模型）。
  let finish: ((m: ReturnType<typeof fauxAssistantMessage>) => void) | null = null;
  let called!: () => void;
  const reached = new Promise<void>((r) => (called = r));
  sc.model.script(
    () =>
      new Promise((r) => {
        finish = r;
        called();
      }),
  );
  await sc.tell("在吗？");
  await reached;
  expect(sc.get("dots", sc.dotId).status).toBe("running");
  const turn = sc.one("dotTurns", { endedAt: null });
  sc.model.script(fauxAssistantMessage("在的，刚才平台重启了一下。"));

  const s2 = await crashRestart(sc, { releases: [() => finish?.(fauxAssistantMessage("（崩溃前没说完）"))] });
  s = s2;
  await s2.settle();

  const old = s2.get("dotTurns", turn.id);
  expect(old.endedAt).not.toBeNull();
  expect(old.errorMessage).toBe("平台重启");
  expect(s2.get("dots", s2.dotId).status).toBe("idle");
  // 你的消息已经在上下文里：不等新的投递，直接开始新的一轮，消息只送进去一次。
  const sid = s2.get("dots", s2.dotId).currentSessionId!;
  const msgs = s2.app.store.dotMessages(sid, -1, 1000).filter((m) => !m.excluded);
  expect(msgs.map((m) => m.role)).toEqual(["user", "assistant"]);
  expect(JSON.stringify(msgs[1]!.message)).toContain("在的，刚才平台重启了一下。");
  expect(JSON.stringify(msgs)).not.toContain("崩溃前没说完");
  expect(s2.model.requests).toHaveLength(2);
  expect(allText(s2.model.requests[1]!)).toContain("在吗？");
  expect(s2.deliveries({ kind: "user_message" }).map((d) => d.status)).toEqual(["delivered"]);
});

test("场景 15：正常关闭再启动（不是崩溃）：对账结果一样：在跑的 Agent 改为 interrupted、做检查点提交，进程已结束，通知 Dot，给你重启摘要", async () => {
  s = await Scenario.create({
    script: (sess) => {
      writeFileSync(join(sess.input.cwd, "wip.txt"), "改到一半\n");
      sess.message("在改");
    },
  });
  const sc = s;
  const ws = await worktree(sc, "normal");
  const a = await spawn(sc, { tag: "normal", workspaceId: ws, preset: "workspace_write" });
  await sc.until("在跑", () => sc.get("agents", a).status === "running");
  const proc = sc.one("processes", { status: "running", agentId: a });
  const turnId = sc.get("agents", a).currentTurnId!;

  const s2 = await sc.restart();
  s = s2;
  await s2.settle();

  // 正常关闭时进程已经结束了（重启清理），对账时没有残留进程。
  expect(await scenarioProcessesAlive([{ processId: proc.id, pid: proc.pid, startedAtOs: proc.startedAtOs, container: proc.container }])).toEqual([false]);
  expect(s2.get("processes", proc.id)).toMatchObject({ status: "exited", terminateReason: "restart_cleanup" });
  expect(s2.get("agents", a)).toMatchObject({ status: "interrupted", sessionLoaded: false });
  expect(s2.get("agentTurns", turnId).status).toBe("interrupted");
  const log = checkpointLog(s2.get("workspaces", ws).path);
  expect(log).toContain(`OpenDots-Stop: ${turnId}`);
  expect(log).toContain("wip.txt");
  const notice = restartNotice(s2);
  expect(notice).toHaveLength(1);
  expect(notice[0]!.status).toBe("delivered");
  expect(notice[0]!.text).toContain(a);
  const summary = s2.find("notifications", { kind: "restart_summary" }).sort((x, y) => (x.createdAt < y.createdAt ? -1 : 1)).at(-1)!;
  expect(summary.body).toContain("清理残留进程 0 个");
  expect(summary.body).toContain("中断或恢复的 Agent 1 个");
  expect(summary.body).toContain("通知了 1 个 Dot");
  // 没有收到"Agent 进程意外退出"。
  expect(s2.deliveries({ kind: "agent_error", agentId: a })).toHaveLength(0);
});
