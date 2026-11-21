// SPDX-License-Identifier: GPL-3.0-or-later
// Shared harness for the pi-agent-core spike: faux model, timeline logger, helpers.
// Uses pi-ai's built-in faux provider (@earendil-works/pi-ai/dist/providers/faux.js); no real model is called.
import { Agent } from "@earendil-works/pi-agent-core";
import type { AgentEvent, AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import { createModels, fauxProvider, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";

export { fauxAssistantMessage, fauxText, fauxToolCall };

export const t0 = Date.now();
export const now = () => String(Date.now() - t0).padStart(6, " ") + "ms";
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function log(kind: string, text = "") {
  console.log(`${now()}  ${kind.padEnd(22)} ${text}`);
}

export function clip(s: string, n = 70) {
  s = s.replace(/\s+/g, " ");
  return s.length > n ? s.slice(0, n) + "…" : s;
}

export function summarize(m: any): string {
  if (!m) return "<none>";
  const text = (c: any) =>
    typeof c === "string"
      ? c
      : (c ?? [])
          .map((b: any) =>
            b.type === "text" ? b.text : b.type === "toolCall" ? `call:${b.name}(${JSON.stringify(b.arguments)})` : b.type,
          )
          .join(" | ");
  switch (m.role) {
    case "system": {
      const extra = [
        m.toolsAdded?.length ? `+tools[${m.toolsAdded.map((t: any) => t.name).join(",")}]` : "",
        m.toolsRemoved?.length ? `-tools[${m.toolsRemoved.map((t: any) => t.name).join(",")}]` : "",
        m.sections ? `sections[${Object.keys(m.sections).join(",")}]` : "",
      ]
        .filter(Boolean)
        .join(" ");
      return `system: ${clip(text(m.content), 50)} ${extra}`.trim();
    }
    case "user":
      return `user: ${clip(text(m.content))}`;
    case "assistant":
      return `assistant: ${clip(text(m.content))}`;
    case "toolResult":
      return `toolResult(${m.toolName}): ${clip(text(m.content))}`;
    default:
      return `${m.role}: ?`;
  }
}

export const user = (content: string): AgentMessage => ({ role: "user", content, timestamp: Date.now() }) as AgentMessage;

/** One scripted model response; `delayMs` simulates model latency before the response streams. */
export interface Step {
  delayMs?: number;
  reply: any; // AssistantMessage from fauxAssistantMessage(...)
}

export interface Harness {
  agent: Agent;
  /** Context (messages) that each model request actually received, after transformContext/convertToLlm. */
  requests: { at: number; messages: any[] }[];
  setSteps(steps: Step[]): void;
  appendSteps(steps: Step[]): void;
  pending(): number;
}

export function createHarness(opts: {
  tools?: AgentTool<any>[];
  systemPrompt?: string;
  steeringMode?: "all" | "one-at-a-time";
  followUpMode?: "all" | "one-at-a-time";
  quiet?: boolean;
  logRequestMessages?: boolean;
}): Harness {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  const requests: Harness["requests"] = [];

  const toFaux = (steps: Step[]) =>
    steps.map((s) => async (context: any) => {
      const n = requests.length + 1;
      requests.push({ at: Date.now() - t0, messages: structuredClone(context.messages) });
      log("LLM_REQUEST", `#${n} (${context.messages.length} msgs)`);
      if (opts.logRequestMessages !== false) {
        const tailStart = Math.max(0, context.messages.length - 6);
        context.messages.forEach((m: any, i: number) => {
          if (i >= tailStart) log("", `   [${i}] ${summarize(m)}`);
        });
      }
      if (s.delayMs) await sleep(s.delayMs);
      return s.reply;
    });

  const agent = new Agent({
    initialState: { systemPrompt: opts.systemPrompt ?? "你是 Dot。", model, tools: opts.tools ?? [] },
    streamFn: models.streamSimple.bind(models),
    steeringMode: opts.steeringMode,
    followUpMode: opts.followUpMode,
    sessionId: "spike-session",
  });

  if (!opts.quiet) {
    agent.subscribe((e: AgentEvent) => {
      switch (e.type) {
        case "agent_start":
        case "turn_start":
          log(e.type);
          break;
        case "message_end":
          log("message_end", summarize(e.message));
          break;
        case "tool_execution_start":
          log("tool_exec_start", `${e.toolName} id=${e.toolCallId.slice(-6)}`);
          break;
        case "tool_execution_end":
          log("tool_exec_end", `${e.toolName} isError=${e.isError}`);
          break;
        case "turn_end":
          log("turn_end", `toolResults=${e.toolResults.length}`);
          break;
        case "agent_end":
          log("agent_end", `newMessages=${e.messages.length}`);
          break;
      }
    });
  }

  return {
    agent,
    requests,
    setSteps: (steps) => faux.setResponses(toFaux(steps)),
    appendSteps: (steps) => faux.appendResponses(toFaux(steps)),
    pending: () => faux.getPendingResponseCount(),
  };
}

/** Tool that waits `ms` and logs start/finish from inside execute(). */
export function delayTool(name: string, ms: number): AgentTool<any> {
  return {
    name,
    label: name,
    description: `Simulated tool that takes ${ms}ms`,
    parameters: { type: "object", properties: {}, additionalProperties: false } as any,
    execute: async (_id, _params, signal) => {
      log("  tool.execute begin", `${name} (${ms}ms)`);
      await sleep(ms);
      log("  tool.execute done", `${name} aborted=${signal?.aborted ?? false}`);
      return { content: [{ type: "text", text: `${name} finished after ${ms}ms` }], details: {} };
    },
  };
}

let failures = 0;
export function check(cond: boolean, what: string) {
  if (!cond) failures++;
  console.log(`  [${cond ? "PASS" : "FAIL"}] ${what}`);
}
export function finish() {
  console.log(failures === 0 ? "\nALL CHECKS PASSED" : `\n${failures} CHECK(S) FAILED`);
  process.exitCode = failures === 0 ? 0 : 1;
}
export const textOf = (m: any) =>
  typeof m?.content === "string" ? m.content : (m?.content ?? []).map((b: any) => b.text ?? "").join("");
