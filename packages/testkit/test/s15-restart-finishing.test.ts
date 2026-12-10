// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 15（9.4）：中途崩溃重启，按重启测试的表逐种状态核对（D-151、5.8）。第三部分：finishing（收尾的各个步骤）、limited、
// 额度续跑中的 running / starting、stopping 的 Agent。其他状态在 s15-restart-reconcile.test.ts 和 s15-restart-queued.test.ts。
// 表驱动："Agent 的每种状态 × 每种请求 × 每种待执行动作"。每一行在第一个服务里把 Agent 推到某个状态，
// 然后模拟崩溃（不走正常退出、子进程不结束、旧服务什么都写不进数据库），对同一个数据库重新启动，
// 核对对账结果：收尾照常跑完、额度续跑只续一次、停止流程继续、残留进程（包括项目检查在沙箱里的进程树）的清理、
// 取消的绑定进程动作、重新排队的可重放动作、重启摘要。
import { existsSync, readFileSync, readdirSync, watch, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { isProcessBound, type Command, type CommandOutcome, type EffectType } from "@opendots/contracts";
import { Scenario, allText, git, scenarioProcessesAlive, type FakeAgentSession, type TurnScript } from "../src/index.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

const MIN = 60_000;

// ---------- 小工具 ----------

const REJECTED = (cmd: Command, message: string): CommandOutcome => ({ status: "rejected", commandId: cmd.commandId, code: "internal", message, duplicate: false });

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

/** 一个卡住的调用：进去时通知 reached，一直不返回，直到 release（以"模拟崩溃"出错）。 */
interface Hang {
  reached: Promise<void>;
  enter<T>(): Promise<T>;
  release(): void;
}
function hang(): Hang {
  let onReached!: () => void;
  const reached = new Promise<void>((r) => (onReached = r));
  const waiting: ((e: Error) => void)[] = [];
  return {
    reached,
    enter: <T,>() => {
      onReached();
      return new Promise<T>((_, rej) => waiting.push(rej));
    },
    release: () => {
      for (const r of waiting.splice(0)) r(new Error("模拟崩溃"));
    },
  };
}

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
function effectsOf(sc: Scenario, agentId: string, type: EffectType): EffectRow[] {
  return (sc.app.db.raw.prepare("SELECT effect_id, effect_type, queue_key, status FROM effects WHERE queue_key = ? AND effect_type = ? ORDER BY created_at, rowid").all(`agent:${agentId}`, type) as unknown as EffectRow[]);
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

async function approveCheck(sc: Scenario, commandLine: string): Promise<void> {
  await sc.run("user", { type: "command_config.propose", payload: { projectId: sc.projectId, kind: "check", name: "test", commandLine } });
  const req = sc.find("requests", { kind: "command_config_approval", status: "pending" })[0]!;
  await sc.run("user", { type: "request.respond", payload: { requestId: req.id, by: "user", optionId: "approve", text: null } });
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
  mockWindowsCommands?: boolean;
  /** 这个 Agent 在 Codex 里怎么做：按 #标签区分；phase 区分崩溃前、重启后。 */
  script?: (sess: FakeAgentSession, turn: { turnId: string; text: string; index: number }, tag: string, phase: Phase) => Promise<void> | void;
  setup(sc: Scenario): Promise<Ctx>;
  check(s2: Scenario, ctx: Ctx): Promise<void>;
}

const ROWS: Row[] = [
  {
    name: "finishing（第 1 步等命令结束，这一轮交过汇报）：收尾照常跑完：检查点提交、改动范围检查、项目检查，汇报和检查结果照常投递",
    mockWindowsCommands: true,
    script(sess, _turn, tag, phase) {
      if (tag !== "done" || phase !== "before") return;
      writeFileSync(join(sess.input.cwd, "NOTES.md"), "# 说明\n");
      sess.command("npm run build", "in_progress");
      return sess.submitReport({ summary: "加了 NOTES.md", changes: "NOTES.md" }).then(() => sess.endTurn("completed"));
    },
    async setup(sc) {
      await approveCheck(sc, process.platform === "win32"
        ? "if (-not (Test-Path -LiteralPath 'NOTES.md' -PathType Leaf)) { exit 1 }"
        : "test -f NOTES.md");
      const ws = await worktree(sc, "notes");
      const a = await spawn(sc, { tag: "done", workspaceId: ws, preset: "workspace_write", changeScope: ["NOTES.md"] });
      await sc.until("收尾第 1 步：等命令结束", () => sc.get("agents", a).finishing?.step === 1);
      return { a, ws, turnId: sc.get("agents", a).finishing!.turnId };
    },
    async check(s2, c) {
      const a = s2.get("agents", c.a as string);
      expect(a.status).toBe("completed");
      const turn = s2.get("agentTurns", c.turnId as string);
      expect(turn.checkpointCommit).toMatch(/^[0-9a-f]{40}$/);
      expect(git(s2.get("workspaces", c.ws as string).path, "show", "--name-only", "--format=%B", turn.checkpointCommit!)).toContain("NOTES.md");
      expect(turn.scope?.outOfScope).toEqual([]);
      expect(s2.get("checkRuns", turn.checkRunId!).status).toBe("passed");
      const report = s2.deliveries({ kind: "agent_report", agentId: c.a });
      expect(report).toHaveLength(1);
      expect(report[0]!.text).toContain("加了 NOTES.md");
      expect(s2.deliveries({ kind: "check_result", agentId: c.a })[0]!.text).toContain("passed");
      // 交过汇报，不需要追问；也不算被中断。
      expect(s2.codex.session(c.a as string)).toBeNull();
      for (const n of restartNotice(s2)) expect(n.text).not.toContain(c.a as string);
    },
  },
  {
    name: "finishing（第 2 步：检查点已经提交、结果还没记下就崩溃）：重放时不再提交，这一轮仍记着那次检查点提交（5.5、6.2）",
    script(sess, _turn, tag, phase) {
      if (tag !== "ckpt" || phase !== "before") return;
      writeFileSync(join(sess.input.cwd, "DONE.md"), "完成\n");
      return sess.submitReport({ summary: "加了 DONE.md" }).then(() => sess.endTurn("completed"));
    },
    async setup(sc) {
      const ws = await worktree(sc, "ckpt");
      const path = sc.get("workspaces", ws).path;
      // 真的做完 git commit，然后卡住：结果来不及提交给总线（模拟提交完成的那一刻崩溃）。
      const handlers = (sc.app.executor as unknown as { deps: { handlers: Record<string, (e: unknown, ctx: unknown) => Promise<unknown>> } }).deps.handlers;
      const orig = handlers["checkpoint.commit"]!;
      const h = hang();
      handlers["checkpoint.commit"] = async (e, ctx) => {
        await orig(e, ctx);
        return h.enter();
      };
      const a = await spawn(sc, { tag: "ckpt", workspaceId: ws, preset: "workspace_write" });
      await h.reached;
      const cur = sc.get("agents", a);
      expect(cur.finishing?.step).toBe(2);
      const turnId = cur.finishing!.turnId;
      const head = git(path, "rev-parse", "HEAD");
      expect(git(path, "log", "-1", "--format=%B")).toContain(`OpenDots-Turn: ${turnId}`);
      expect(sc.get("agentTurns", turnId).checkpointCommit).toBeNull();
      return { a, ws, path, turnId, head, releases: [h.release] };
    },
    async check(s2, c) {
      const path = c.path as string;
      // 没有重复提交：HEAD 还是崩溃前那次检查点提交，带这一行的提交只有一个。
      expect(git(path, "rev-parse", "HEAD")).toBe(c.head);
      expect(git(path, "log", "--format=%H", `--grep=OpenDots-Turn: ${String(c.turnId)}`).split("\n").filter(Boolean)).toEqual([c.head]);
      const turn = s2.get("agentTurns", c.turnId as string);
      // 重放的结果和执行一次一样：这一轮记着那次检查点提交。
      expect(turn.checkpointCommit).toBe(c.head);
      expect(turn.checkpointError).toBeNull();
      expect(s2.get("agents", c.a as string).status).toBe("completed");
      expect(s2.deliveries({ kind: "agent_report", agentId: c.a })).toHaveLength(1);
    },
  },
  {
    name: "finishing（第 1 步等命令结束，没交汇报）：需要进程的追问跳过，投\"未汇报\"并注明平台重启，回到 idle",
    script(sess, _turn, tag, phase) {
      if (tag !== "quiet" || phase !== "before") return;
      sess.command("make", "in_progress");
      sess.message("差不多了");
      sess.endTurn("completed");
    },
    async setup(sc) {
      const a = await spawn(sc, { tag: "quiet" });
      await sc.until("收尾第 1 步", () => sc.get("agents", a).finishing?.step === 1);
      return { a };
    },
    async check(s2, c) {
      expect(s2.get("agents", c.a as string).status).toBe("idle");
      const nr = s2.deliveries({ kind: "agent_no_report", agentId: c.a });
      expect(nr).toHaveLength(1);
      expect(nr[0]!.text).toContain("平台重启，没有追问汇报");
      expect(nr[0]!.text).toContain("差不多了");
      expect(effectsOf(s2, c.a as string, "agent.followup_report")).toHaveLength(0);
      expect(s2.codex.session(c.a as string)).toBeNull();
    },
  },
  {
    name: "finishing（这一轮因额度失败）：照结束方式跑完，进入 limited、设恢复时间；到时间自动续跑，而且只续跑一次",
    script(sess, _turn, tag, phase) {
      if (tag !== "limit") return;
      if (phase === "before") {
        sess.emit({ type: "limit.reached", resetsAt: limitAt, message: "额度用完了" });
        sess.command("pnpm test", "in_progress");
        sess.endTurn("failed", { kind: "usage_limit", message: "usageLimitExceeded" });
        return;
      }
      sess.message("接着干");
    },
    async setup(sc) {
      limitAt = new Date(sc.clock!.peekMs() + 60 * MIN).toISOString();
      const a = await spawn(sc, { tag: "limit" });
      await sc.until("收尾第 1 步（额度）", () => sc.get("agents", a).finishing?.endKind === "usage_limit" && sc.get("agents", a).finishing?.step === 1);
      return { a, thread: sc.get("agents", a).nativeThreadId };
    },
    async check(s2, c) {
      await expectLimitResume(s2, c);
    },
  },
  {
    name: "limited（等恢复时间，同一账号的新 Agent 在排队）：保持不变，额度续跑和账号受限到期的定时器按表重新设定；到时间照样续跑，而且只续跑一次，排队的照常启动（D-146、D-156）",
    script(sess, _turn, tag, phase) {
      if (tag === "later") return sess.message("开始了");
      if (tag !== "limit") return;
      if (phase === "before") {
        sess.emit({ type: "limit.reached", resetsAt: limitAt, message: "额度用完了" });
        sess.endTurn("failed", { kind: "usage_limit", message: "usageLimitExceeded" });
        return;
      }
      sess.message("接着干");
    },
    async setup(sc) {
      limitAt = new Date(sc.clock!.peekMs() + 60 * MIN).toISOString();
      const a = await spawn(sc, { tag: "limit" });
      await sc.until("limited", () => sc.get("agents", a).status === "limited");
      const b = await spawn(sc, { tag: "later" });
      await sc.until("新 Agent 因账号受限排队", () => sc.get("agents", b).queuedReason === "account_limited");
      return { a, b, thread: sc.get("agents", a).nativeThreadId };
    },
    async check(s2, c) {
      expect(s2.get("agents", c.b as string)).toMatchObject({ status: "queued", queuedReason: "account_limited" });
      expect(s2.codex.session(c.b as string)).toBeNull();
      await expectLimitResume(s2, c);
      // 账号受限到期（重启后按 accounts 表重新设定的定时器，5.8 第 7 步）：排队的新 Agent 照常启动，只启动一次。
      const sess = s2.codex.sessions.filter((x) => x.input.agentId === c.b);
      expect(sess).toHaveLength(1);
      expect(sess[0]!.turns.map((t) => t.text)).toEqual([expect.stringContaining("#later")]);
      expect(s2.get("agents", c.b as string).status).toBe("running");
    },
  },
  {
    name: "finishing（第 4 步，项目检查正在沙箱里跑）：残留的检查进程被清理，检查重新跑，汇报和检查结果照常投递",
    linuxOnly: true,
    script(sess, _turn, tag, phase) {
      if (tag !== "check" || phase !== "before") return;
      writeFileSync(join(sess.input.cwd, "NOTES.md"), "# 说明\n");
      return sess.submitReport({ summary: "加了说明" }).then(() => sess.endTurn("completed"));
    },
    async setup(sc) {
      // 检查第一次跑时不过、一直睡；跑起来后先写一个标记文件。重启后再跑就能过（go.flag 已经有了）。
      await approveCheck(sc, "test -f go.flag || { echo up > started.flag; sleep 30117; }");
      const ws = await worktree(sc, "check");
      const path = sc.get("workspaces", ws).path;
      const a = await spawn(sc, { tag: "check", workspaceId: ws, preset: "workspace_write" });
      await waitForFile(join(path, "started.flag"));
      const cur = sc.get("agents", a);
      expect(cur.status).toBe("finishing");
      expect(cur.finishing?.step).toBe(4);
      // 沙箱里的整棵进程树（codex sandbox → sh …），崩溃时都还活着。
      const sleepers = pidsMatching("30117");
      expect(sleepers.length).toBeGreaterThan(0);
      writeFileSync(join(path, "go.flag"), "");
      const checkRunId = cur.finishing!.checkRunId!;
      expect(sc.get("checkRuns", checkRunId).status).toBe("running");
      return { a, sleepers, checkRunId, abortEffects: false };
    },
    async check(s2, c) {
      for (const pid of c.sleepers as number[]) expect(alive(pid), `检查的进程 ${pid} 应已结束`).toBe(false);
      expect(pidsMatching("30117")).toEqual([]);
      expect(s2.get("checkRuns", c.checkRunId as string).status).toBe("passed");
      expect(s2.get("agents", c.a as string).status).toBe("completed");
      expect(s2.deliveries({ kind: "agent_report", agentId: c.a })).toHaveLength(1);
      const cr = s2.deliveries({ kind: "check_result", agentId: c.a });
      expect(cr).toHaveLength(1);
      expect(cr[0]!.text).toContain("passed");
    },
  },
  {
    name: "stopping（结束进程的动作还在跑）：照停止流程继续：检查点提交，改为 stopped，投\"Agent 已停止\"并附上没发出去的消息",
    script(sess, _turn, tag, phase) {
      if (tag !== "stop" || phase !== "before") return;
      writeFileSync(join(sess.input.cwd, "half.txt"), "一半\n");
      sess.message("改着呢");
    },
    async setup(sc) {
      const ws = await worktree(sc, "stop");
      const a = await spawn(sc, { tag: "stop", workspaceId: ws, preset: "workspace_write" });
      await sc.until("在跑", () => sc.get("agents", a).status === "running");
      await sendFromDot(sc, a, "顺便把测试也补上");
      await sc.settle();
      const turnId = sc.get("agents", a).currentTurnId;
      const h = hang();
      sc.app.processes.terminateOwner = () => h.enter();
      await sc.run("dot", { type: "agent.stop", payload: { agentId: a, by: "dot" } });
      await h.reached;
      const cur = sc.get("agents", a);
      expect(cur.status).toBe("stopping");
      expect(cur.stopping?.droppedMessages.map((m) => m.text)).toEqual(["顺便把测试也补上"]);
      return { a, ws, turnId, releases: [h.release] };
    },
    async check(s2, c) {
      expect(s2.get("agents", c.a as string).status).toBe("stopped");
      const log = checkpointLog(s2.get("workspaces", c.ws as string).path);
      expect(log).toContain(`OpenDots-Stop: ${String(c.turnId)}`);
      expect(log).toContain("half.txt");
      const stopped = s2.deliveries({ kind: "agent_stopped", agentId: c.a });
      expect(stopped).toHaveLength(1);
      expect(stopped[0]!.text).toContain("顺便把测试也补上");
      expect(s2.codex.session(c.a as string)).toBeNull();
    },
  },
  {
    name: "running（额度续跑的这一轮已经发出、还没开始）：退回 queued、保留额度续跑的意图，重启后照样续跑，而且只续跑一次（D-156）",
    script(sess, _turn, tag, phase) {
      if (tag !== "lim" || phase !== "before") return;
      sess.emit({ type: "limit.reached", resetsAt: limitAt, message: "额度用完了" });
      sess.endTurn("failed", { kind: "usage_limit", message: "usageLimitExceeded" });
    },
    async setup(sc) {
      limitAt = new Date(sc.clock!.peekMs() + 60 * MIN).toISOString();
      const a = await spawn(sc, { tag: "lim" });
      await sc.until("limited，进程还在", () => sc.get("agents", a).status === "limited" && sc.get("agents", a).sessionLoaded);
      // 到点续跑：进程还在，走 agent.send；发给 Codex 的那一步卡住。
      const h = hang();
      sc.codex.session(a)!.startTurn = () => h.enter();
      sc.clock!.advance(60 * MIN + 1000);
      await h.reached;
      const cur = sc.get("agents", a);
      expect(cur).toMatchObject({ status: "running", pendingIntent: "limit_resume" });
      expect(effectsOf(sc, a, "agent.send").map((e) => e.status)).toEqual(["running"]);
      return { a, thread: cur.nativeThreadId, releases: [h.release] };
    },
    async check(s2, c) {
      await expectResumedOnce(s2, c);
    },
  },
  {
    name: "starting（额度续跑、正在恢复会话）：退回 queued、保留额度续跑的意图，重启后照样续跑，而且只续跑一次（D-146、D-156）",
    script(sess, _turn, tag, phase) {
      if (tag !== "lim" || phase !== "before") return;
      sess.emit({ type: "limit.reached", resetsAt: limitAt, message: "额度用完了" });
      sess.endTurn("failed", { kind: "usage_limit", message: "usageLimitExceeded" });
    },
    async setup(sc) {
      limitAt = new Date(sc.clock!.peekMs() + 60 * MIN).toISOString();
      const a = await spawn(sc, { tag: "lim" });
      await sc.until("limited", () => sc.get("agents", a).status === "limited" && sc.get("agents", a).sessionLoaded);
      // 受限期间进程退出了：到点续跑要先恢复会话（agent.ensure_session），开进程的那一步卡住。
      sc.codex.session(a)!.crash();
      await waitFor(sc, () => !sc.get("agents", a).sessionLoaded);
      await sc.settle();
      expect(sc.get("agents", a).status).toBe("limited");
      const h = hang();
      sc.codex.openSession = () => h.enter();
      sc.clock!.advance(60 * MIN + 1000);
      await h.reached;
      const cur = sc.get("agents", a);
      expect(cur).toMatchObject({ status: "starting", pendingIntent: "limit_resume" });
      expect(effectsOf(sc, a, "agent.ensure_session").map((e) => e.status)).toEqual(["running"]);
      return { a, thread: cur.nativeThreadId, releases: [h.release] };
    },
    async check(s2, c) {
      await expectResumedOnce(s2, c);
    },
  },
  {
    name: "running（没交汇报、平台追问的那一轮刚发出去）：agent.followup_report 取消，追问的那一轮和 Agent 改为 interrupted，通知 Dot，不再追问（4.8 第 3 步）",
    script(sess, turn, tag, phase) {
      if (tag !== "ask" || phase !== "before" || turn.index !== 0) return;
      // 追问那一轮发给 Codex 时卡住。
      sess.startTurn = () => followupHang!.enter();
      sess.message("看完了，没什么问题");
      sess.endTurn("completed");
    },
    async setup(sc) {
      followupHang = hang();
      const a = await spawn(sc, { tag: "ask" });
      await followupHang.reached;
      const cur = sc.get("agents", a);
      expect(cur.status).toBe("running");
      const followup = sc.get("agentTurns", cur.currentTurnId!);
      expect(followup.kind).toBe("followup");
      expect(effectsOf(sc, a, "agent.followup_report").map((e) => e.status)).toEqual(["running"]);
      return { a, followup: followup.id, releases: [followupHang.release] };
    },
    async check(s2, c) {
      expect(s2.get("agents", c.a as string).status).toBe("interrupted");
      expect(s2.get("agentTurns", c.followup as string).status).toBe("interrupted");
      expect(restartNotice(s2)[0]!.text).toContain(c.a as string);
      // 不自动续跑，也不再追问一次。
      expect(s2.codex.session(c.a as string)).toBeNull();
      expect(effectsOf(s2, c.a as string, "agent.followup_report")).toHaveLength(1);
    },
  },
];

let limitAt = "";
let followupHang: Hang | null = null;

async function expectLimitResume(s2: Scenario, c: Ctx): Promise<void> {
  const a = s2.get("agents", c.a as string);
  expect(a.status).toBe("limited");
  expect(a.limited?.resumeAt).toBe(limitAt);
  expect(s2.deliveries({ kind: "agent_limited", agentId: c.a })).toHaveLength(1);
  expect(s2.deliveries({ kind: "agent_error", agentId: c.a })).toHaveLength(0);
  expect(s2.codex.session(c.a as string)).toBeNull();
  // 到时间自动续跑（重启也不影响，D-146 第 5 点）：先恢复会话，再发"额度已恢复"。
  await s2.advance(Date.parse(limitAt) - s2.clock!.peekMs() + 1000);
  const sess = await s2.codex.waitSession(c.a as string);
  await s2.settle();
  expect(sess.input.resume?.nativeThreadId).toBe(c.thread);
  expect(sess.turns.map((t) => t.text)).toEqual(["额度已恢复，请继续之前的工作。"]);
  // 只续跑一次。
  await s2.advance(120 * MIN);
  expect(s2.codex.sessions.filter((x) => x.input.agentId === c.a)).toHaveLength(1);
  expect(sess.turns).toHaveLength(1);
}

/** 额度续跑的意图在重启后保留：照样续跑一次，不算被中断，"额度已恢复"那条不算没送达的消息。 */
async function expectResumedOnce(s2: Scenario, c: Ctx): Promise<void> {
  const sess = await s2.codex.waitSession(c.a as string);
  await s2.settle();
  expect(sess.input.resume?.nativeThreadId).toBe(c.thread);
  expect(sess.turns.map((t) => t.text)).toEqual(["额度已恢复，请继续之前的工作。"]);
  expect(s2.get("agents", c.a as string).status).toBe("running");
  for (const n of restartNotice(s2)) expect(n.text).not.toContain("额度已恢复");
  for (const n of restartNotice(s2)) expect(n.text).not.toContain(c.a as string);
  await s2.advance(120 * MIN);
  expect(s2.codex.sessions.filter((x) => x.input.agentId === c.a)).toHaveLength(1);
  expect(sess.turns).toHaveLength(1);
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
    s = await Scenario.create({ script, mockWindowsCommands: row.mockWindowsCommands });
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
