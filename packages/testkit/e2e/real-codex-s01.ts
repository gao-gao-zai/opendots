// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 1 的端到端验收（m1-spec 9.4 场景 1、第 11 节）：Agent 用真的 Codex app-server（会调用模型），
// Dot 仍用 pi 的 faux provider 按脚本走（不调任何 Dot 模型）。
//
// 只在你同意调用模型时手动运行，不在 pnpm test 里：
//   OPENDOTS_E2E_REAL_CODEX=1 node packages/testkit/e2e/real-codex-s01.ts
//
// 用本机已登录的 Codex（默认 CODEX_HOME），不改它的配置、不复制登录凭据。
// 平台的环境只给 PATH、HOME、LANG、USER 和代理变量；不带这台机器上别的凭据。
// 数据目录和项目目录建在临时目录里，跑完不删，路径打印出来供检查；报告写在 <临时目录>/report.json。
// 会在 Codex 自己的 sessions 目录里留下这一次的会话记录（thread/start 不是临时会话），报告里给出路径。
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createCodexDriver } from "@opendots/adapter-codex";
import { CODEX_RUNTIME_ID, type CommandBodyInput } from "@opendots/contracts";
import { codexBaseEnv, createOpenDots } from "@opendots/server";
import { FauxDotModel, allText, fauxAssistantMessage, fauxToolCall, git, lastToolResult, makeRepo } from "../src/index.ts";

if (process.env.OPENDOTS_E2E_REAL_CODEX !== "1") {
  console.error("这个脚本会调用真实模型。确认要跑时设置 OPENDOTS_E2E_REAL_CODEX=1。");
  process.exit(2);
}

const TOTAL_TIMEOUT_MS = 10 * 60_000;
const PROBE_TIMEOUT_MS = 60_000;
/** Agent 停下来之后，再等 Dot 收尾（看汇报、标任务单）的时间。 */
const GRACE_MS = 60_000;
/** 收尾时等执行器和 Dot 的上限：等不到也照样关闭、写报告。 */
const SETTLE_TIMEOUT_MS = 60_000;

const root = realpathSync(mkdtempSync(join(tmpdir(), "opendots-e2e-")));
const dataDir = join(root, "data");
const repo = makeRepo(join(root, "repo"), { "README.md": "# demo\n\n一个用来验收 OpenDots 的小仓库。\n" });
const logFile = join(root, "platform.log");
const progressFile = join(root, "progress.log");

function hostEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of ["PATH", "HOME", "LANG", "USER", "SYSTEMROOT", "WINDIR", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "PATHEXT", "COMSPEC", "HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "all_proxy", "no_proxy"]) {
    const v = process.env[k];
    if (v) env[k] = v;
  }
  env.LANG ??= "C.UTF-8";
  return env;
}

/** 日志里的数据：Error 展开成消息和堆栈，BigInt 转成字符串；序列化失败也不往外抛（日志器出错会弄坏命令总线）。 */
function serialize(data: unknown): string {
  if (data === undefined) return "";
  try {
    return JSON.stringify(data, (_k, v: unknown) => {
      if (v instanceof Error) return { name: v.name, message: v.message, stack: v.stack, cause: v.cause };
      if (typeof v === "bigint") return v.toString();
      return v;
    });
  } catch (e) {
    return `<无法序列化：${String(e)}>`;
  }
}
const log = (level: string, msg: string, data?: unknown) => {
  try {
    appendFileSync(logFile, `${new Date().toISOString()} ${level} ${msg} ${serialize(data)}\n`);
  } catch (e) {
    console.error("写平台日志失败", e);
  }
};
const progress = (msg: string) => {
  const line = `${new Date().toISOString().slice(11, 19)} ${msg}`;
  console.log(line);
  try {
    appendFileSync(progressFile, `${line}\n`);
  } catch {
    // 只是进度
  }
};
process.on("uncaughtException", (e) => progress(`未捕获的异常：${e.stack ?? String(e)}`));
process.on("unhandledRejection", (e) => progress(`未处理的 Promise 拒绝：${(e as Error)?.stack ?? String(e)}`));

const env = hostEnv();
const model = new FauxDotModel();
const app = createOpenDots({
  dataDir,
  // 主密钥也放在临时目录里（数据目录外面），不碰真的 ~/.config。
  masterKeyFile: join(root, "keys", "master.key"),
  port: null,
  hostEnv: env,
  logger: { info: (m, d) => log("info", m, d), warn: (m, d) => log("warn", m, d), error: (m, d) => log("error", m, d) },
  // 和平台默认的 Codex 驱动一样，只是把 app-server 的标准错误（debug 级）也记进平台日志，方便排查。
  // On Windows use the production sandbox selector and packaged Job helper.
  createDriver: process.platform === "win32" ? undefined : (processManager) =>
    createCodexDriver({
      machine: { kind: "local" },
      processManager,
      codexBinary: "codex",
      codexHome: null,
      platform: process.platform,
      windowsSandbox: null,
      baseEnv: codexBaseEnv(env, process.platform),
      logger: { debug: (m, d) => log("debug", `[codex] ${m}`, d), warn: (m, d) => log("warn", `[codex] ${m}`, d), error: (m, d) => log("error", `[codex] ${m}`, d) },
    }),
  dot: { resolveModel: model.resolveModel, streamSimple: model.streamSimple, retryDelaysMs: [0, 0, 0] },
});

// Ctrl-C：不直接退出，让下面的等待提前结束，照常关闭平台、写报告。
let abortWait: ((e: Error) => void) | null = null;
let interrupted = false;
process.once("SIGINT", () => {
  interrupted = true;
  progress("收到 Ctrl-C：停止等待，关闭平台并写报告（再按一次强制退出）");
  abortWait?.(new Error("被 Ctrl-C 中断"));
  process.once("SIGINT", () => process.exit(130));
});

async function run(body: CommandBodyInput): Promise<unknown> {
  const out = await app.run("user", body);
  if (out.status === "rejected") throw new Error(`${body.type} 被拒绝：${out.code} ${out.message}`);
  return out.result;
}

/** 等某个状态出现：每个事件检查一次，超时或 Ctrl-C 就报错。 */
function waitFor(what: string, cond: () => boolean, timeoutMs: number): Promise<void> {
  if (interrupted) return Promise.reject(new Error("被 Ctrl-C 中断"));
  if (cond()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const done = (e?: Error) => {
      clearTimeout(timer);
      off();
      abortWait = null;
      if (e) reject(e);
      else resolve();
    };
    const timer = setTimeout(() => done(new Error(`等不到：${what}（${Math.round(timeoutMs / 1000)} 秒）`)), timeoutMs);
    const off = app.bus.subscribe(() => {
      if (cond()) done();
    });
    abortWait = done;
  });
}

/** 给一个可能一直不结束的等待加上限：到时间就记一笔，接着往下走。 */
async function bounded(what: string, p: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<"timeout">((r) => (timer = setTimeout(() => r("timeout"), ms)));
  const r = await Promise.race([p.then(() => "ok" as const), timeout]);
  clearTimeout(timer);
  if (r === "timeout") progress(`${what} 超过 ${Math.round(ms / 1000)} 秒还没结束，不再等`);
}

const find = <T>(c: string, where: Record<string, unknown> = {}) => app.store.find(c as never, where as never) as T[];

/** 跑的过程中打印简短的进度（Agent 状态、命令、检查、投递）。 */
function watchProgress(): () => void {
  const seen = new Map<string, string>();
  return app.bus.subscribe((e) => {
    const p = e.body.payload as Record<string, unknown>;
    const once = (k: string, msg: string) => {
      const key = `${e.body.type}:${String(p.id)}`;
      if (seen.get(key) === k) return;
      seen.set(key, k);
      progress(msg);
    };
    switch (e.body.type) {
      case "agent.updated":
        once(String(p.status), `Agent ${String(p.title)}：${String(p.status)}${p.queuedReason ? `（${String(p.queuedReason)}）` : ""}`);
        break;
      case "agent_turn.updated":
        once(String(p.status), `轮次 #${String(p.ordinal)}（${String(p.kind)}）：${String(p.status)}`);
        break;
      case "item.updated":
        if (p.status !== "in_progress") once(String(p.status), `  ${String(p.type)} ${p.command ? `\`${String(p.command).slice(0, 80)}\`` : String(p.text ?? "").slice(0, 80).replace(/\s+/g, " ")} → ${String(p.status)}${p.exitCode != null ? `（${String(p.exitCode)}）` : ""}`);
        break;
      case "check_run.updated":
        once(String(p.status), `检查（${String(p.kind)}）：${String(p.status)}`);
        break;
      case "delivery.updated":
        once(String(p.status), `投递给 Dot：${String(p.kind)}（${String(p.source)}）${String(p.status)}`);
        break;
      case "request.updated":
        once(String(p.status), `请求 ${String(p.kind)}：${String(p.status)} ${String(p.title ?? "").slice(0, 60)}`);
        break;
      case "workspace.updated":
        once(String(p.status), `工作区：${String(p.status)}`);
        break;
      case "work_order.updated":
        once(String(p.status), `任务单：${String(p.status)}`);
        break;
      case "notification.updated":
        once("n", `通知：${String(p.kind)} ${String(p.title ?? "")}`);
        break;
      case "effect.settled":
        if (p.outcome !== "succeeded") progress(`动作 ${String(p.effectType)}：${String(p.outcome)} ${String(p.note ?? "").slice(0, 200)}`);
        break;
    }
  });
}

/** 报告阶段用的 git：出错不往外抛，记成文字。 */
const safeGit = (cwd: string, ...args: string[]): string => {
  try {
    return git(cwd, ...args);
  } catch (e) {
    return `ERR ${(e as Error).message}`;
  }
};

type Check = { name: string; ok: boolean; detail?: string };
const checks: Check[] = [];
const expectThat = (name: string, ok: boolean, detail?: unknown) => {
  checks.push({ name, ok, ...(detail === undefined ? {} : { detail: typeof detail === "string" ? detail : serialize(detail) }) });
};

let failure: string | null = null;
let stopWatching: () => void = () => {};
let report: Record<string, unknown> = { root };

try {
  try {
    progress(`临时目录：${root}`);
    await app.start();
    stopWatching = watchProgress();

    // 先确认 Codex 装好、已登录（探测只做 --version、login status 和 model/list，不调模型）。不对就不往下走。
    await waitFor("Codex 探测结果", () => app.store.system()?.codex.version != null || app.store.system()?.codex.message != null, PROBE_TIMEOUT_MS);
    const codex = app.store.system()!.codex;
    progress(`Codex：${codex.version ?? "?"}，登录：${String(codex.loggedIn)}${codex.message ? `，${codex.message}` : ""}`);
    if (!codex.version || codex.loggedIn !== true) throw new Error("Codex 没装好或没登录，不调用模型，到此为止");

    // 新任务单的单模型策略只允许使用用户配置的默认执行者和型号。本设置只写入本次验收的临时数据库。
    const codexModel = process.env.OPENDOTS_E2E_CODEX_MODEL?.trim();
    await run({
      type: "settings.update",
      payload: { patch: { agents: { defaultRuntime: CODEX_RUNTIME_ID }, ...(codexModel ? { codex: { defaultModel: codexModel } } : {}) } },
    });

    const prj = (await run({ type: "project.create", payload: { name: "demo", rootPath: repo, isGitRepo: true, defaultBranch: "main" } })) as { projectId: string };
    const dot = (await run({
      type: "dot.create",
      payload: { name: "小点", charter: "帮你管项目", model: { provider: "faux", modelId: "faux-1" }, projectIds: [prj.projectId] },
    })) as { dotId: string };
    await run({ type: "command_config.propose", payload: { projectId: prj.projectId, kind: "check", name: "test", commandLine: process.platform === "win32" ? "if (!(Test-Path -LiteralPath NOTES.md -PathType Leaf)) { exit 1 }" : "test -f NOTES.md" } });
    const approval = find<{ id: string }>("requests", { kind: "command_config_approval", status: "pending" })[0]!;
    await run({ type: "request.respond", payload: { requestId: approval.id, by: "user", optionId: "approve", text: null } });

    // Dot 按脚本走：登记任务单 → 要一个 worktree → 派 Agent；汇报和检查结果到了之后把任务单标为完成。
    let spawnFailure: string | null = null;
    model.script(
      fauxAssistantMessage(fauxToolCall("work_order_open", { title: "加说明", description: "在仓库里加一份说明" })),
      fauxAssistantMessage(fauxToolCall("workspace_request", { projectId: prj.projectId, kind: "worktree", shortName: "notes" })),
      (ctx) =>
        fauxAssistantMessage(
          fauxToolCall("agent_spawn", {
            title: "写说明",
            brief: "在仓库根目录新建 NOTES.md，用中文写一两句话说明这个仓库是做什么的（参考 README.md）。只改这一个文件，不要运行测试，不要提交 git。完成后用 submit_report 汇报。",
            workspaceId: lastToolResult<{ workspaceId: string }>(ctx, "workspace_request").workspaceId,
            workOrderId: find<{ id: string }>("workOrders")[0]!.id,
            preset: "workspace_write",
            ...(codexModel ? { reasoningEffort: "low" } : {}),
            changeScope: ["NOTES.md"],
          }),
        ),
      (ctx) => {
        const result = lastToolResult<{ agentId?: string; text?: string }>(ctx, "agent_spawn");
        if (result.agentId) return fauxAssistantMessage("已经派 Agent 去写说明了，好了告诉你。");
        spawnFailure = result.text?.slice(0, 300) ?? "工具未返回 Agent ID";
        return fauxAssistantMessage("没有派出 Agent。");
      },
    );
    // 之后 Dot 被唤醒时：看到检查通过就把任务单标为完成（只做一次），别的情况只回一句话，不再派活、不再给 Agent 发消息。
    let closed = false;
    model.fallback = (ctx) => {
      if (closed || !allText(ctx).includes("项目检查：passed")) return fauxAssistantMessage("好的。");
      closed = true;
      return fauxAssistantMessage(fauxToolCall("work_order_update", { workOrderId: find<{ id: string }>("workOrders")[0]!.id, status: "completed", result: "NOTES.md 已加上，检查通过" }));
    };

    // Agent 如果发来审批或提问（这个任务不应该有）：记下来；审批一律拒绝（优先选"拒绝"，不选会结束这一轮的"中止"），
    // 提问让它自己判断，免得一直等。每个请求只回一次。
    const handled = new Set<string>();
    const respond = (requestId: string, optionId: string | null, text: string | null) =>
      void app.run("user", { type: "request.respond", payload: { requestId, by: "user", optionId, text } }).then(
        (o) => o.status === "rejected" && progress(`回复请求被拒绝：${o.code} ${o.message}`),
        (e: Error) => progress(`回复请求出错：${e.message}`),
      );
    const offRequests = app.bus.subscribe((e) => {
      if (e.body.type !== "request.updated") return;
      const r = e.body.payload as { id: string; kind: string; status: string; options: { id: string }[] };
      if (r.status !== "pending" || handled.has(r.id)) return;
      if (r.kind === "agent_approval") {
        handled.add(r.id);
        const ids = r.options.map((o) => o.id);
        const reject = ids.find((id) => /^(decline|denied|deny|reject)$/.test(id)) ?? ids.find((id) => /^(cancel|abort)$/.test(id)) ?? ids.at(-1) ?? null;
        progress(`Agent 请求审批（选项 ${ids.join("/")}），按拒绝处理：${String(reject)}`);
        respond(r.id, reject, null);
      } else if (r.kind === "agent_question") {
        handled.add(r.id);
        progress("Agent 提问，回答：按你的判断继续");
        respond(r.id, null, "按你的判断继续，不用再问。");
      }
    });

    // 结束等待：任务单完成；或者 Agent 停下来了（失败、停止，或者这一轮结束、检查也跑完了，但任务单没完成）。
    const agent = () => find<{ id: string; status: string }>("agents")[0];
    const woDone = () => find<{ status: string }>("workOrders")[0]?.status === "completed";
    const agentTerminal = () => ["failed", "stopped", "interrupted", "archived"].includes(agent()?.status ?? "");
    const agentResting = () => {
      const a = agent();
      if (!a || !["completed", "idle", "limited"].includes(a.status)) return false;
      const running = find<{ status: string }>("agentTurns", { agentId: a.id }).some((t) => t.status === "running");
      const checking = find<{ status: string }>("checkRuns", { agentId: a.id }).some((c) => c.status === "running");
      return !running && !checking;
    };
    try {
      await run({ type: "dot.message.send", payload: { dotId: dot.dotId, text: "帮我在仓库里加一份说明" } });
      await waitFor("任务单完成（或 Agent 停下来）", () => spawnFailure !== null || woDone() || agentTerminal() || agentResting(), TOTAL_TIMEOUT_MS);
      if (spawnFailure !== null) throw new Error(`Agent 派发失败：${spawnFailure}`);
      if (!woDone() && !agentTerminal()) {
        progress(`Agent 停在 ${agent()?.status}，再等 ${GRACE_MS / 1000} 秒看 Dot 会不会把任务单标为完成`);
        await waitFor("任务单完成", woDone, GRACE_MS).catch((e: Error) => progress(e.message));
      }
    } finally {
      offRequests();
    }
    // 收尾：等执行器手上的动作做完、Dot 停下来（完成任务单之后会归档 Agent、关掉它的进程）。
    await bounded("执行器收尾", app.executor.drain(), SETTLE_TIMEOUT_MS);
    await bounded("Dot 停下来", app.dots.whenIdle(dot.dotId), SETTLE_TIMEOUT_MS);
    await bounded("执行器收尾（第二次）", app.executor.drain(), SETTLE_TIMEOUT_MS);
  } catch (e) {
    failure = (e as Error).stack ?? String(e);
    progress(`出错：${(e as Error).message}`);
  }

  // ---------- 收集（关闭之前读数据库） ----------
  try {
    const agents = find<Record<string, unknown> & { id: string; workspaceId: string; status: string; nativeThreadId: string | null }>("agents");
    const agent = agents[0] ?? null;
    const ws = agent ? (app.store.get("workspaces" as never, agent.workspaceId as never) as { path: string; branch: string | null; status: string } | null) : null;
    type Turn = Record<string, unknown> & { ordinal: number; status: string; report: { summary: string } | null; checkpointCommit: string | null; scope: { outOfScope: string[] } | null };
    const turns = agent ? find<Turn>("agentTurns", { agentId: agent.id }).sort((a, b) => a.ordinal - b.ordinal) : [];
    const items = agent ? find<Record<string, unknown>>("items", { agentId: agent.id }) : [];
    const checkRuns = find<Record<string, unknown> & { kind: string; status: string }>("checkRuns");
    const deliveries = find<Record<string, unknown> & { kind: string; source: string; status: string; text: string }>("deliveries");
    const requests = find<Record<string, unknown> & { kind: string }>("requests");
    const workOrders = find<Record<string, unknown> & { status: string }>("workOrders");
    const unsettledEffects = app.db.raw
      .prepare("SELECT effect_id, effect_type, status, attempt_count, last_error, payload_json FROM effects WHERE status <> 'succeeded' ORDER BY created_at")
      .all() as { effect_type: string; status: string }[];
    const failedEffects = unsettledEffects.filter((e) => e.status === "failed");
    const notes = ws && existsSync(join(ws.path, "NOTES.md")) ? readFileSync(join(ws.path, "NOTES.md"), "utf8") : null;

    // Agent 可能第一轮没交汇报、由平台追问的那一轮交：汇报、范围、检查点在所有轮次里找。
    const first = turns[0] ?? null;
    const reported = turns.find((t) => t.report) ?? null;
    const scoped = turns.find((t) => t.scope) ?? null;
    const commit = turns.map((t) => t.checkpointCommit).find((c): c is string => !!c) ?? null;
    expectThat("Codex 已登录", app.store.system()?.codex.loggedIn === true);
    expectThat("任务单完成", workOrders[0]?.status === "completed", workOrders[0]?.status);
    expectThat("工作区是 ready 的 worktree", ws?.status === "ready", ws?.status);
    expectThat("NOTES.md 写进了 worktree", !!notes, notes?.slice(0, 200));
    expectThat("第一轮 completed", first?.status === "completed", first?.status);
    expectThat("Agent 用 submit_report 交了汇报", !!reported, turns.map((t) => ({ ordinal: t.ordinal, status: t.status, endKind: t.endKind })));
    expectThat("汇报在第一轮交（没有追问）", turns.length === 1 && !!first?.report, turns.length);
    expectThat("检查点提交", /^[0-9a-f]{40}$/.test(commit ?? ""), commit);
    if (ws && commit) {
      const files = safeGit(ws.path, "show", "--name-only", "--format=", commit);
      expectThat("检查点提交里有 NOTES.md", files.split("\n").includes("NOTES.md"), files);
    }
    expectThat("改动没有超出范围", scoped?.scope?.outOfScope.length === 0, scoped?.scope);
    const check = checkRuns.find((c) => c.kind === "check");
    expectThat("项目检查在沙箱里通过", check?.status === "passed", check?.status);
    expectThat("Dot 收到汇报（来源 agent）", deliveries.some((d) => d.kind === "agent_report" && d.source === "agent" && d.status === "delivered"));
    expectThat("Dot 收到检查结果（来源平台）", deliveries.some((d) => d.kind === "check_result" && d.source === "platform" && d.status === "delivered"));
    expectThat("没有审批和提问", requests.every((r) => r.kind === "command_config_approval"), requests.map((r) => r.kind));
    expectThat("没有失败的动作", failedEffects.length === 0, failedEffects);
    expectThat("项目目录本身没被动过", safeGit(repo, "status", "--porcelain") === "");

    const codexHome = process.env.CODEX_HOME ?? join(homedir(), ".codex");
    const rollout = (() => {
      if (!agent?.nativeThreadId) return null;
      try {
        return execFileSync("find", [join(codexHome, "sessions"), "-name", `*${agent.nativeThreadId}*.jsonl`], { encoding: "utf8" }).trim() || null;
      } catch {
        return null;
      }
    })();

    report = {
      root,
      system: app.store.system(),
      agent,
      workspaces: find("workspaces"),
      turns,
      items: items.map((i) => ({ ...i, outputTail: typeof i.outputTail === "string" ? i.outputTail.slice(-1500) : i.outputTail })),
      checkRuns,
      deliveries: deliveries.map((d) => ({ kind: d.kind, source: d.source, status: d.status, text: d.text.slice(0, 1500) })),
      requests,
      notifications: find("notifications"),
      workOrders,
      dots: find("dots"),
      dotTurns: find("dotTurns"),
      unsettledEffects,
      runningEffects: app.executor.runningEffectIds(),
      processesBeforeStop: find("processes"),
      notes,
      branchLog: ws?.branch ? safeGit(repo, "log", "--format=%H %s%n%b", `main..${ws.branch}`) : null,
      codexRollout: rollout,
    };
  } catch (e) {
    progress(`收集报告出错：${(e as Error).message}`);
    report.collectError = (e as Error).stack ?? String(e);
  }
} finally {
  // ---------- 关闭，检查残留进程 ----------
  stopWatching();
  const processes = (() => {
    try {
      return find<{ id: string; pid: number | null; container: string; commandLine: string }>("processes");
    } catch {
      return [];
    }
  })();
  let stopError: string | null = null;
  try {
    await app.stop();
  } catch (e) {
    stopError = (e as Error).stack ?? String(e);
  }
  // 关掉之后，平台登记过的进程容器（app-server、沙箱里的检查各一个）里都不应该还有进程。
  const survivors = processes.filter((p) => containerAlive(p.container));
  expectThat("关闭后没有残留进程", survivors.length === 0, survivors.map((p) => `${p.container} ${p.commandLine.slice(0, 80)}`));
  expectThat("正常关闭", stopError === null, stopError);
  report = { ...report, failure, interrupted, checks, stopError, survivors };
  try {
    writeFileSync(join(root, "report.json"), JSON.stringify(JSON.parse(serialize(report)), null, 2));
  } catch (e) {
    progress(`写报告出错：${(e as Error).message}`);
  }

  console.log("\n========== 结果 ==========");
  for (const c of checks) console.log(`${c.ok ? "✓" : "✗"} ${c.name}${c.ok || !c.detail ? "" : `：${c.detail.slice(0, 300)}`}`);
  if (failure) console.log(`\n出错：\n${failure}`);
  console.log(`\n报告：${join(root, "report.json")}\n平台日志：${logFile}\n进度：${progressFile}`);
  process.exit(checks.every((c) => c.ok) && !failure ? 0 : 1);
}

/** 进程容器里还有没有进程：cgroup 看 cgroup.procs，进程组看能不能给整组发信号 0。 */
function containerAlive(container: string): boolean {
  if (container.startsWith("cgroup:")) {
    const procs = join(container.slice("cgroup:".length), "cgroup.procs");
    try {
      return existsSync(procs) && readFileSync(procs, "utf8").trim() !== "";
    } catch {
      return false;
    }
  }
  if (container.startsWith("pgid:")) {
    const pgid = Number(container.slice("pgid:".length));
    if (!Number.isInteger(pgid) || pgid <= 1) return false;
    try {
      process.kill(-pgid, 0);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}
