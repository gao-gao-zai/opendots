// SPDX-License-Identifier: GPL-3.0-or-later
// 每个 Agent 最近一次有动静的时间，只在内存里（m1-spec 5.6）。事件和输出增量都算动静。
import type { StoredEvent } from "@opendots/contracts";
import type { ActivityTracker, Clock, EventFeed, OutputFeed } from "../types.ts";

export class InMemoryActivityTracker implements ActivityTracker {
  private readonly last = new Map<string, number>();

  touch(agentId: string, atMs: number): void {
    const prev = this.last.get(agentId);
    if (prev === undefined || atMs > prev) this.last.set(agentId, atMs);
  }

  lastActivity(agentId: string): number | null {
    return this.last.get(agentId) ?? null;
  }

  forget(agentId: string): void {
    this.last.delete(agentId);
  }
}

/** 来自 Agent 自己的命令：适配器事件（cmd:ing:）和 MCP 调用（cmd:mcp:），5.2。 */
function isAgentOriginated(e: StoredEvent): boolean {
  const c = e.commandId;
  return c !== null && (c.startsWith("cmd:ing:") || c.startsWith("cmd:mcp:"));
}

/**
 * 把动静接到追踪器上：Agent 流上、由适配器事件或 MCP 调用产生的事件，以及输出增量。
 * 返回取消订阅的函数。
 */
export function connectActivity(deps: {
  activity: ActivityTracker;
  clock: Clock;
  events?: EventFeed;
  output?: OutputFeed;
}): () => void {
  const offs: (() => void)[] = [];
  if (deps.events) {
    offs.push(
      deps.events.subscribe((e) => {
        if (e.streamKind === "agent" && isAgentOriginated(e)) deps.activity.touch(e.streamId, deps.clock.nowMs());
      }),
    );
  }
  if (deps.output) {
    offs.push(deps.output.subscribeOutput((chunk) => deps.activity.touch(chunk.agentId, deps.clock.nowMs())));
  }
  return () => {
    for (const off of offs) off();
  };
}
