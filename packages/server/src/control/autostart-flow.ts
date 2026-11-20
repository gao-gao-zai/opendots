// SPDX-License-Identifier: GPL-3.0-or-later
// 登录时自启的服务这一边（m6-spec 6.3～6.5，E 块）：托盘菜单的 autostart.set、安装程序勾选框的 hello.firstRun、启动时查一次。
// 每件事都是：问托盘事实（autostart.query）→ 判断状态、选动作（runtime/autostart.ts 的纯函数）→ 请托盘做（autostart.apply）→
// 再问一次 → 推 autostart.status。网页的 GET、POST 在 http/autostart.ts，和这里共用 AutostartLink 的排队（一次只做一件）。
//
// - hello.firstRun（第 6.4 节，v0.6）：收到 hello 就在早期控制通道上做，不等自检、数据目录、开库。只在做完（推了 status）以后
//   托盘才不再在 hello 里带它，所以动作做完、再查一次以后才推 status，问的那一次不推。不走 6.5 的 moved 改指向。
//   服务要以 fatal 退出（或者别的原因退出）时，main.ts 先 await beforeExit()：等它推完 status，最多等 3 秒；托盘的 hello 还没读到的，
//   先等它一小会儿（它早在管道里了，读到要一两轮事件循环）。超过 3 秒就照样退出，托盘下一代的 hello 还带着 firstRun。
//   托盘 2 秒没回事实（它读注册表出错时不回）：当 unsupported，照样推 status（托盘就不再带 firstRun 了：读不了 HKCU 的 Run 几乎不会发生，照实写）。
//   --autostart 启动的托盘不会带 firstRun（它不读 first-run.json）；万一带了也不照它改（不变量 8），只当普通的自启启动。
// - 启动时查一次（第 6.5 节）：hello 不带 firstRun 时。服务第一次进入 open、locked、confirm_move（HTTP 起来了）就查一次、推 status，
//   托盘菜单就能点了。不是 --autostart 启动的，进入 open 以后（通知要开了库才能提交）状态是 moved 就 repoint，做成了以后
//   托盘弹一条气泡、收件箱发一条通知（core 的 autostart.repointed），都只一次，提示完才推 status（推 status 就是这件事做完了）。
//   --autostart 启动时不做任何自动的改动（第 6.1 节，不变量 8）。
//   同进程重启（搬家）不再查：一个进程只查一次。
// - 托盘菜单的"登录时启动"（autostart.set {on}，第 6.3 节）：按当前状态选动作，--autostart 启动时你点的也照做（不变量 8，v0.6）。
//   没改成（命令超过 260 个字符、托盘写注册表出错）弹一条气泡说原因。
import { randomUUID } from "node:crypto";
import type { AutostartAction, CommandOutcome, TrayLaunchedBy } from "@opendots/contracts";
import {
  actionForFirstRun,
  actionForSet,
  actionForStartup,
  judgeAutostart,
  runWriteBlocked,
  selfExe,
  type AutostartFacts,
  type AutostartJudgement,
} from "../runtime/autostart.ts";
import type { AutostartLink } from "./autostart-link.ts";
import type { ControlLog, TrayHello } from "./channel.ts";

/** 要以 fatal 退出时，最多等 firstRun 做完多久（第 6.4 节，v0.6）。 */
export const FIRST_RUN_EXIT_WAIT_MS = 3_000;
/** 要退出时还没读到托盘的 hello：最多等它多久（算在上面的 3 秒里）。 */
export const HELLO_GRACE_MS = 500;

/** 气泡点了去哪：网页设置的常规页（"启动和托盘"一节，第 10.2 节）。 */
export const AUTOSTART_SETTINGS_HREF = "#/settings/general";

/** 托盘气泡的话。 */
export const AUTOSTART_NOTICE_TEXT = {
  /** 自启改了指向（第 6.5 节"自启已改成指向 <新路径>"）：标题同收件箱里的种类。 */
  repointedTitle: "自启改了指向",
  repointedBody: (to: string) => `自启已改成指向 ${to}`,
  /** 托盘菜单、安装时的选择、改指向没改成。正文是原因。 */
  failedTitle: "登录时启动没改成",
  noReason: "托盘没有说原因，详情见托盘日志 tray.log",
} as const;

/** 平台提交的、自启改了指向的通知（core 的 autostart.repointed）。 */
export interface AutostartRepointedCommand {
  commandId: string;
  actor: "runtime";
  issuedAt: string;
  body: { type: "autostart.repointed"; payload: { from: string; to: string } };
}

/** 提交通知要用的那部分服务（OpenDots 满足它）。 */
export interface AutostartFlowService {
  submit(cmd: AutostartRepointedCommand): Promise<CommandOutcome>;
  readonly clock: { now(): string };
}

export interface AutostartFlowTimers {
  /** 单调时钟（毫秒）：只用来算 beforeExit 等了多久。 */
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

/** 默认的定时器不 unref：main.ts 退出前 await beforeExit()，这时可能没有别的东西撑着事件循环。最多 3 秒。 */
const realTimers: AutostartFlowTimers = {
  now: () => performance.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

export interface AutostartFlowOptions {
  link: AutostartLink;
  /** 托盘连着（同 AutostartLink 的）。 */
  connected(): boolean;
  /** 发一条托盘气泡（TrayNotifier.notice）。 */
  notice(title: string, body: string, href: string): void;
  /** 这一轮的服务（提交 autostart.repointed 用）；还没建好、两轮之间为 null。 */
  app(): AutostartFlowService | null;
  log: Pick<ControlLog, "info" | "warn">;
  timers?: AutostartFlowTimers;
  /** 命令编号（测试注入）。 */
  newId?: () => string;
}

type Asked = { ok: true; facts: AutostartFacts; judged: AutostartJudgement } | { ok: false; why: "no_tray" | "timeout" };

/** 做一种动作的结果：托盘说做成了没有；做完再问的那一次。 */
interface Performed {
  ok: boolean;
  after: Asked;
}

/** 为什么做这个动作（记日志用）。 */
type Why = "first_run" | "moved" | "tray";

export class AutostartFlow {
  private readonly o: AutostartFlowOptions;
  private readonly timers: AutostartFlowTimers;
  private hello: TrayHello | null = null;
  private helloWaiters: (() => void)[] = [];
  private ended = false;
  /** firstRun 那件事（beforeExit 等它）。 */
  private firstRunTask: Promise<void> | null = null;
  private httpUp = false;
  private opened = false;
  /** 启动时只推状态的那一次查过了。 */
  private displayed = false;
  /** 6.5 的检查做过了（一个进程只做一次）。 */
  private checked = false;

  constructor(o: AutostartFlowOptions) {
    this.o = o;
    this.timers = o.timers ?? realTimers;
  }

  /** 收到托盘的 hello（协议版本对得上的，ControlChannel.onHello）。一个进程只认第一条。 */
  onHello(h: TrayHello): void {
    if (this.hello) return;
    this.hello = h;
    for (const w of this.helloWaiters.splice(0)) w();
    if (h.firstRun) {
      if (h.launchedBy === "autostart") {
        this.o.log.warn("自启：--autostart 启动的托盘带了 firstRun，不照它改（--autostart 启动时程序不自动改 Run 键）", { firstRun: h.firstRun });
      } else {
        const autostart = h.firstRun.autostart;
        this.firstRunTask = this.guard("first_run", () => this.firstRun(autostart));
      }
    }
    this.maybeStartup();
  }

  /** 托盘没了（控制通道断了）：在等 hello 的不等了。 */
  onEnd(): void {
    this.ended = true;
    for (const w of this.helloWaiters.splice(0)) w();
  }

  /** 每发一次 state 调一次（control/handlers.ts 的 noteState）：HTTP 起来了、进入 open 时做启动时的那一次（第 6.5 节）。 */
  notePhase(phase: string): void {
    if (phase === "open" || phase === "locked" || phase === "confirm_move") this.httpUp = true;
    if (phase === "open") this.opened = true;
    this.maybeStartup();
  }

  /** 托盘菜单的"登录时启动"（autostart.set {on}，第 6.3 节）。 */
  set(on: boolean): Promise<void> {
    return this.guard("tray", async () => {
      const q = await this.ask();
      if (!q.ok) {
        this.o.log.warn("自启：托盘菜单要改登录时启动，但问不到现在的状态", { on, why: q.why });
        this.pushUnavailable(q.why);
        return;
      }
      const action = actionForSet(q.judged.status, on);
      if (!action) {
        this.o.log.info("自启：托盘菜单要改登录时启动，现在的状态不用改", { on, status: q.judged.status });
        this.o.link.pushStatus(q.judged.status);
        return;
      }
      await this.perform(action, q, "tray");
    });
  }

  /**
   * 要退出了（fatal、关闭、不认识的启动失败）：等 firstRun 做完、推完 status，最多 maxMs（第 6.4 节，v0.6）。托盘的 hello 还没读到的，
   * 先最多等 HELLO_GRACE_MS。没有托盘连着、没有 firstRun 时马上返回。不抛错。
   */
  async beforeExit(maxMs = FIRST_RUN_EXIT_WAIT_MS): Promise<void> {
    if (this.ended || !this.o.connected()) return;
    const start = this.timers.now();
    if (!this.hello) await this.waitHello(Math.min(HELLO_GRACE_MS, maxMs));
    const task = this.firstRunTask;
    const left = maxMs - (this.timers.now() - start);
    if (!task || left <= 0) return;
    let timer: unknown = null;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = this.timers.setTimeout(() => resolve("timeout"), left);
    });
    const r = await Promise.race([task.then(() => "done" as const), timeout]);
    this.timers.clearTimeout(timer);
    if (r === "timeout") this.o.log.warn(`自启：安装时的选择 ${maxMs / 1000} 秒内没处理完，照样退出（托盘下一次起服务时还会带着它）`);
  }

  // ---------- 内部 ----------

  /** 第 6.4 节：照安装程序的勾选框选动作。 */
  private async firstRun(autostart: boolean): Promise<void> {
    const q = await this.ask();
    if (!q.ok) {
      this.o.log.warn("自启：要照安装时的选择设置登录时启动，但问不到现在的状态", { autostart, why: q.why });
      this.pushUnavailable(q.why);
      return;
    }
    const action = actionForFirstRun(q.judged.status, autostart);
    this.o.log.info("自启：照安装时的选择（first-run.json）", { autostart, status: q.judged.status, action });
    if (!action) {
      this.o.link.pushStatus(q.judged.status);
      return;
    }
    await this.perform(action, q, "first_run");
  }

  /** 第 6.5 节：启动时查一次；不是 --autostart 启动、状态是 moved 就 repoint，做成了提示一次。 */
  private async startupCheck(launchedBy: TrayLaunchedBy): Promise<void> {
    const q = await this.ask();
    if (!q.ok) {
      this.o.log.warn("自启：启动时问不到登录时启动的状态", { why: q.why });
      this.pushUnavailable(q.why);
      return;
    }
    const action = actionForStartup(q.judged.status, launchedBy);
    if (!action) {
      this.o.link.pushStatus(q.judged.status);
      return;
    }
    const from = q.judged.otherPath ?? "";
    this.o.log.info("自启指向的 exe 已经不在了（多半是挪了位置），改成指向这一份", { from });
    // 提示完（气泡、收件箱）再推 status：推 status 是这件事做完了
    const r = await this.perform(action, q, "moved", false);
    if (r.ok) {
      const to = selfExe(q.facts) ?? q.facts.selfCommand;
      this.o.notice(AUTOSTART_NOTICE_TEXT.repointedTitle, AUTOSTART_NOTICE_TEXT.repointedBody(to), AUTOSTART_SETTINGS_HREF);
      await this.submitRepointed(from, to);
    }
    this.report(r.after);
  }

  /** 启动时只推状态（--autostart 启动的，或者还没进入 open 的）。 */
  private async display(): Promise<void> {
    this.report(await this.ask());
  }

  /** 问到的状态推给托盘；问不到的照 pushUnavailable。 */
  private report(q: Asked): void {
    if (q.ok) this.o.link.pushStatus(q.judged.status);
    else this.pushUnavailable(q.why);
  }

  private maybeStartup(): void {
    const h = this.hello;
    // firstRun 的那一代不走 6.5（第 6.4 节）：它自己会推 status
    if (!h || !this.httpUp || this.firstRunTask) return;
    if (h.launchedBy !== "autostart" && this.opened) {
      if (this.checked) return;
      this.checked = true;
      this.displayed = true;
      const launchedBy = h.launchedBy;
      void this.guard("moved", () => this.startupCheck(launchedBy));
      return;
    }
    if (this.displayed) return;
    this.displayed = true;
    void this.guard("moved", () => this.display());
  }

  /** 问一次事实、判断状态。 */
  private async ask(): Promise<Asked> {
    const q = await this.o.link.query();
    if (!q.ok) return { ok: false, why: q.why };
    return { ok: true, facts: q.value, judged: judgeAutostart(q.value) };
  }

  /** 问不到：托盘 2 秒没回当 unsupported（推给托盘，菜单变灰）；没有托盘连着不推。 */
  private pushUnavailable(why: "no_tray" | "timeout"): void {
    if (why === "timeout") this.o.link.pushStatus("unsupported");
  }

  /**
   * 做一种动作：先挡写不进去的（命令超过 260 个字符），再请托盘做，做完（做成没做成、托盘回没回）都再问一次、推 status
   * （push 为 false 时不推，由调用方做完别的再推）。
   * 没改成（挡下了、托盘说没做成）弹一条气泡说原因；托盘没回答只记日志（它多半已经卡住了，气泡也弹不出来）。
   */
  private async perform(action: AutostartAction, before: Extract<Asked, { ok: true }>, why: Why, push = true): Promise<Performed> {
    const blocked = runWriteBlocked(action, before.facts);
    if (blocked) {
      this.o.log.warn("自启：命令太长，没有请托盘写", { action, why, length: before.facts.selfCommand.length });
      this.o.notice(AUTOSTART_NOTICE_TEXT.failedTitle, blocked, AUTOSTART_SETTINGS_HREF);
      if (push) this.report(before);
      return { ok: false, after: before };
    }
    const done = await this.o.link.apply(action);
    const ok = done.ok && done.value.ok;
    if (done.ok && !done.value.ok) {
      this.o.log.warn("自启：托盘没改成", { action, why, error: done.value.error });
      this.o.notice(AUTOSTART_NOTICE_TEXT.failedTitle, done.value.error ?? AUTOSTART_NOTICE_TEXT.noReason, AUTOSTART_SETTINGS_HREF);
    } else if (!done.ok) {
      this.o.log.warn("自启：托盘没有回答 autostart.done，重新问一次现在的状态", { action, why, reason: done.why });
    } else {
      this.o.log.info("自启：改了登录时启动", { action, why, from: before.judged.status });
    }
    const after = await this.ask();
    if (push) this.report(after);
    return { ok, after };
  }

  /**
   * 收件箱发一条"自启已改成指向 <新路径>"（core 的 autostart.repointed）。编号每次都新：改完状态就不是 moved 了，不会重复提交。
   * 提交出错（服务正在关）只记日志：后面照样推 status。
   */
  private async submitRepointed(from: string, to: string): Promise<void> {
    const app = this.o.app();
    if (!app) {
      this.o.log.warn("自启改了指向，但服务还没建好，收件箱的通知没发", { from, to });
      return;
    }
    try {
      const out = await app.submit({
        commandId: `cmd:autostart-repointed:${this.o.newId?.() ?? randomUUID()}`,
        actor: "runtime",
        issuedAt: app.clock.now(),
        body: { type: "autostart.repointed", payload: { from, to } },
      });
      if (out.status === "rejected") this.o.log.warn("自启改了指向，收件箱的通知没发成", { code: out.code, message: out.message });
    } catch (e) {
      this.o.log.warn("自启改了指向，收件箱的通知没发成", { error: e instanceof Error ? e.message : String(e) });
    }
  }

  /** 排进 AutostartLink 的队（一次只做一件），出错只记日志（不留没接住的 rejection）。 */
  private guard(why: Why, fn: () => Promise<void>): Promise<void> {
    return this.o.link
      .exclusive(fn)
      .catch((e: unknown) => this.o.log.warn("自启：出错了", { why, error: e instanceof Error ? e.message : String(e) }));
  }

  private waitHello(ms: number): Promise<void> {
    if (this.hello || this.ended) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let timer: unknown = null;
      const done = (): void => {
        this.timers.clearTimeout(timer);
        resolve();
      };
      this.helloWaiters.push(done);
      timer = this.timers.setTimeout(() => {
        this.helloWaiters = this.helloWaiters.filter((w) => w !== done);
        resolve();
      }, ms);
    });
  }
}
