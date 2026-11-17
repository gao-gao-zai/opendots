// SPDX-License-Identifier: MIT
// 用夹具驱动真的 RunnerSession：录下的 SDK 消息按原顺序从假 query 里出来，录下的推入、canUseTool、interrupt
// 在原来的位置由测试照做（uuid 用录下的），再看 runner 发出的统一事件。
import type { RunnerAgentEvent, RunnerLog, RunnerOutputDelta, RunnerPreset, RunnerRequestResponse, SessionOpenParams } from "../src/protocol.ts";
import type { SdkPermissionResult } from "../src/sdk-types.ts";
import { RunnerSession } from "../src/session.ts";
import { FakeSdk, loadFixture, ManualTimers, tick, type FakeQuery } from "./helpers.ts";

export interface ReplayOptions {
  preset?: RunnerPreset;
  auth?: "api_key" | "subscription";
  /** 收到请求时怎么回；返回 null 不回（让它挂着）。 */
  respond?: (req: Extract<RunnerAgentEvent, { type: "request.updated" }>["request"]) => RunnerRequestResponse | null;
  denyRead?: string[];
  tmpDir?: string | null;
}

export interface ReplayResult {
  events: RunnerAgentEvent[];
  outputs: RunnerOutputDelta[];
  logs: RunnerLog[];
  exits: number[];
  permissionResults: { toolName: string; result: SdkPermissionResult }[];
  query: FakeQuery;
  timers: ManualTimers;
  session: RunnerSession;
}

export function openParams(over: Partial<SessionOpenParams> = {}): SessionOpenParams {
  return {
    agentId: "agt_1",
    generation: 1,
    cwd: "/work",
    model: "claude-sonnet-5-5",
    reasoningEffort: null,
    preset: "ask",
    network: false,
    env: { PATH: "/usr/bin:/bin", HOME: "/home/u", LANG: "C.UTF-8", TMPDIR: "/data/tmp/agt_1" },
    denyRead: ["/data", "/home/u/.ssh"],
    tmpDir: "/data/tmp/agt_1",
    stateDir: "/data/agents/abc",
    developerInstructions: "DEV",
    mcpServers: [{ name: "opendots", url: "http://127.0.0.1:5000/mcp", bearerToken: "tok-mcp" }],
    sessionId: "aaaaaaaa-1111-4111-8111-000000000001",
    resume: null,
    auth: "api_key",
    configDir: "/data/agents/abc/claude",
    modelApi: { baseUrl: "http://127.0.0.1:6000/p/rt:claude", token: "tok-proxy" },
    clientApp: "opendots/0.1.0",
    ...over,
  };
}

function lastActiveTurn(events: RunnerAgentEvent[]): string | null {
  const ended = new Set<string>();
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.type === "turn.terminal") ended.add(e.turnId);
    if (e.type === "turn.updated" && !ended.has(e.turnId)) return e.turnId;
  }
  return null;
}

export async function replay(name: string, opts: ReplayOptions = {}): Promise<ReplayResult> {
  const sdk = new FakeSdk();
  const events: RunnerAgentEvent[] = [];
  const outputs: RunnerOutputDelta[] = [];
  const logs: RunnerLog[] = [];
  const exits: number[] = [];
  const permissionResults: ReplayResult["permissionResults"] = [];
  const timers = new ManualTimers();
  let nextUuid: string | null = null;
  const session = new RunnerSession({
    sdk,
    executablePath: "/opt/claude",
    isRoot: false,
    sink: {
      event: (e) => {
        events.push(e);
        if (e.type === "request.updated" && e.request.status === "pending" && opts.respond) {
          const r = opts.respond(e.request);
          if (r) queueMicrotask(() => session.respond({ requestId: e.request.id, response: r }));
        }
      },
      output: (d) => outputs.push(d),
      log: (l) => logs.push(l),
    },
    exit: (c) => exits.push(c),
    timers,
    realpath: (p) => p,
    uuid: () => nextUuid ?? "00000000-0000-4000-8000-000000000000",
  });
  await session.open(openParams({ preset: opts.preset ?? "ask", auth: opts.auth ?? "api_key", denyRead: opts.denyRead ?? ["/data"], tmpDir: opts.tmpDir ?? null }));
  const q = sdk.last;
  let turnN = 0;
  for (const e of loadFixture(name)) {
    switch (e.kind) {
      case "pushed": {
        const m = e.message;
        const text = m.message.content;
        if (m.priority === "next") {
          const turnId = lastActiveTurn(events);
          session.steer({ turnId: turnId ?? "none", text, uuid: m.uuid });
        } else if (text.startsWith("/compact")) {
          nextUuid = m.uuid;
          session.compact({ instructions: text.slice("/compact".length).trim() || null });
        } else {
          turnN += 1;
          session.turnStart({ turnId: `turn-${turnN}`, text, uuid: m.uuid });
        }
        break;
      }
      case "canUseTool": {
        const ac = new AbortController();
        const r = await q.options.canUseTool!(e.toolName, e.input, { ...e.opts, signal: ac.signal });
        permissionResults.push({ toolName: e.toolName, result: r });
        break;
      }
      case "interrupt": {
        q.nextInterrupt = e.result ?? { still_queued: [] };
        const turnId = lastActiveTurn(events);
        if (turnId) await session.interrupt({ turnId });
        break;
      }
      case "message":
        q.emit(e.message);
        break;
      default:
        break;
    }
    await tick(2);
  }
  await tick();
  return { events, outputs, logs, exits, permissionResults, query: q, timers, session };
}

export function itemsOf(events: RunnerAgentEvent[]): Extract<RunnerAgentEvent, { type: "item.updated" }>[] {
  return events.filter((e): e is Extract<RunnerAgentEvent, { type: "item.updated" }> => e.type === "item.updated");
}

/** 每个条目的最后状态。 */
export function finalItems(events: RunnerAgentEvent[]): Map<string, Extract<RunnerAgentEvent, { type: "item.updated" }>> {
  const m = new Map<string, Extract<RunnerAgentEvent, { type: "item.updated" }>>();
  for (const e of itemsOf(events)) m.set(e.item.id, e);
  return m;
}

export function terminals(events: RunnerAgentEvent[]): Extract<RunnerAgentEvent, { type: "turn.terminal" }>[] {
  return events.filter((e): e is Extract<RunnerAgentEvent, { type: "turn.terminal" }> => e.type === "turn.terminal");
}
