// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 57、58、59、63、66 共用的小工具（m2-spec 9.2）：卡住的信息搜集模型步骤、模拟崩溃重启、
// 读 Dot 收到的信封项、读动作表、配对后的 HTTP 会话、假的 codex sandbox。
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { Command, CommandOutcome } from "@opendots/contracts";
import { allText, envelopeItems, fauxAssistantMessage, type EnvelopeItem, type Scenario, type TurnScript } from "../../src/index.ts";

/** 一个卡住的模型步骤：请求进来时 reached 兑现，一直不回复，直到 release（用一句话回复）。 */
export interface Hold {
  /** 信息搜集模型（FauxInfoModel）和 Dot 模型（FauxDotModel）的脚本步骤都能用。 */
  step: () => AssistantMessage | Promise<AssistantMessage>;
  reached: Promise<void>;
  /** 已经进来过。 */
  readonly entered: boolean;
  release(text?: string): void;
}

export function hold(): Hold {
  let onReached!: () => void;
  const reached = new Promise<void>((r) => (onReached = r));
  const waiting: ((m: AssistantMessage) => void)[] = [];
  let entered = false;
  let released: string | null = null;
  return {
    reached,
    get entered() {
      return entered;
    },
    step: () => {
      entered = true;
      onReached();
      if (released !== null) return fauxAssistantMessage(released);
      return new Promise<AssistantMessage>((resolve) => waiting.push(resolve));
    },
    release: (text = "（放开了）") => {
      released = text;
      for (const r of waiting.splice(0)) r(fauxAssistantMessage(text));
    },
  };
}

const REJECTED = (cmd: Command, message: string): CommandOutcome => ({ status: "rejected", commandId: cmd.commandId, code: "internal", message, duplicate: false });

/**
 * 模拟崩溃（照 s15 的写法）：从这一刻起旧服务的提交一律写不进数据库，再不走正常退出地关掉，
 * 对同一个数据目录重新启动（5.8）。旧服务停下时放开 releases 里卡住的调用，免得关闭时一直等它们。
 */
export async function crashRestart(sc: Scenario, o: { releases?: (() => void)[]; script?: TurnScript } = {}): Promise<Scenario> {
  const releaseAll = () => {
    for (const r of o.releases ?? []) r();
  };
  sc.app.bus.submit = async (cmd: Command) => REJECTED(cmd, "模拟崩溃");
  const ex = sc.app.executor;
  // 执行器自己直接写动作表（结果提交之后把动作记为结束）：崩溃了也写不进去，动作留在 running（5.8）。
  const effects = (ex as unknown as { deps: { effects: { finish: (...a: unknown[]) => void; requeue: (...a: unknown[]) => void } } }).deps.effects;
  effects.finish = () => {};
  effects.requeue = () => {};
  const stopEx = ex.stop.bind(ex);
  ex.stop = (opts?: { abort?: boolean }) => {
    const p = stopEx(opts);
    releaseAll();
    return p;
  };
  const dots = sc.app.dots;
  const stopDots = dots.stop.bind(dots);
  dots.stop = () => {
    const p = stopDots();
    releaseAll();
    return p;
  };
  return sc.restart({ crash: true, ...(o.script ? { script: o.script } : {}) });
}

/** 某个 Dot 的模型请求里出现过的信封项（按第一次出现的先后，同一项只算一次）。 */
export function dotItems(sc: Scenario, dotId: string): EnvelopeItem[] {
  const seen = new Set<string>();
  const out: EnvelopeItem[] = [];
  for (const ctx of sc.model.for(dotId).requests) {
    for (const it of envelopeItems(allText(ctx))) {
      const key = `${it.source}|${it.kind}|${JSON.stringify(it.attrs)}|${it.text}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(it);
    }
  }
  return out;
}

/** 动作表里某个排队键的动作（编号、种类、状态）。 */
export function effectsOf(sc: Scenario, queueKey: string): { effectId: string; type: string; status: string }[] {
  const rows = sc.app.db.raw.prepare("SELECT effect_id, effect_type, status FROM effects WHERE queue_key = ? ORDER BY created_at").all(queueKey) as Record<string, string>[];
  return rows.map((r) => ({ effectId: r.effect_id!, type: r.effect_type!, status: r.status! }));
}

/** effect.settled 事件里关于某个动作的说明。 */
export function settledNotes(sc: Scenario, effectId: string): string[] {
  return sc
    .events("effect.settled")
    .map((e) => e.payload as { effectId: string; note?: string | null })
    .filter((p) => p.effectId === effectId)
    .map((p) => p.note ?? "");
}

/** 配对过的浏览器会话（照 s05 的写法）：带 Cookie 和 Origin 调 HTTP 接口。 */
export interface Browser {
  base: string;
  get(path: string): Promise<Response>;
  post(path: string, body?: unknown): Promise<Response>;
}

export async function pairBrowser(sc: Scenario): Promise<Browser> {
  const http = sc.app.http;
  if (!http || !sc.app.pairing) throw new Error("场景没有起 HTTP：Scenario.create 时给 http: true");
  const base = `http://127.0.0.1:${http.port}`;
  const pair = await fetch(sc.app.pairing.issue(), { redirect: "manual" });
  if (pair.status !== 302) throw new Error(`配对失败：${pair.status}`);
  const cookie = pair.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  return {
    base,
    get: (path) => fetch(`${base}/api/v1${path}`, { headers: { cookie } }),
    post: (path, body = {}) =>
      fetch(`${base}/api/v1${path}`, { method: "POST", headers: { cookie, origin: base, "content-type": "application/json" }, body: JSON.stringify(body) }),
  };
}

/**
 * 测试用的"codex sandbox"替身（照 s27 的写法，不是真的 Codex，也不碰 ~/.codex）：跳过沙箱参数，
 * 在 -C 指定的目录里直接执行 -- 后面的命令。初始化命令走 codexBinary 跑，这样它能在测试里真的执行、真的失败。
 */
export function stubSandboxBinary(dir: string): string {
  const bin = join(dir, "codex-sandbox-stub");
  writeFileSync(
    bin,
    '#!/bin/sh\ncwd=.\nwhile [ $# -gt 0 ]; do\n  case "$1" in\n    -C) cwd=$2; shift 2 ;;\n    --) shift; break ;;\n    *) shift ;;\n  esac\ndone\ncd "$cwd" && exec "$@"\n',
  );
  chmodSync(bin, 0o755);
  return bin;
}
