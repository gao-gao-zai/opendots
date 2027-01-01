// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { dotBrainProblem, runtimeDefaultModel, type CostSource, type Dot, type DotBrainAnswerInput, type DotBrainDriver } from "@opendots/contracts";
import { brainModel, tokenEstimateCost } from "../dot/external.ts";
import type { ModelApiProxy } from "../proxy/server.ts";
import type { HttpAppDeps } from "./deps.ts";
import { digest } from "./dialogue-log.ts";

type Usage = Parameters<DotBrainAnswerInput["onUsage"]>[0];
type TurnUsage = Omit<Usage, "costSource"> & { costSource: CostSource; modelRequests?: number };
type Input = Pick<DotBrainAnswerInput, "systemPrompt" | "prompt" | "signal" | "beforeSend">;
export type ExternalAnswer = {
  revision: string;
  reason?: string;
  answer?: (sessionId: string, input: Input, report: (usage: TurnUsage) => void) => Promise<string>;
};
const tokens = (n?: number | null) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : null;

// This capability is granted only at the owner web boundary. It cannot open an
// ordinary session, resume a thread, mount Dot tools or fall back to commands.
export function externalAnswers(deps: {
  brains: Record<"codex" | "claude", DotBrainDriver | null>;
  store: HttpAppDeps["store"];
  tmpDir: string;
  modelProxy: Pick<ModelApiProxy, "dotSessionUsage">;
  credentialRevision: (name: string) => string | null;
}) {
  return (dot: Dot): ExternalAnswer => {
    const brain = dot.brain;
    if (brain.kind === "api") throw Error("Expected external brain");
    const rt = deps.store.get("agentRuntimes", brain.runtimeId);
    const driver = deps.brains[brain.kind];
    const problem = dotBrainProblem(dot, rt);
    if (!rt || problem || rt.machineId !== null || rt.source === "machine" || !driver?.answer)
      return { revision: digest([brain, problem]), reason: problem ?? "当前大脑不支持独立聊天，请核对本机智能体。" };
    const codex = brain.kind === "codex" ? deps.store.settings().codex : null;
    const model = brain.model ?? runtimeDefaultModel(rt, codex?.defaultModel);
    const secret = rt.modelApi?.secretName;
    const revision = digest([brain, model, codex, rt.accountId, rt.defaultModel, rt.launch, rt.claude, rt.modelApi, rt.price,
      rt.status.version, rt.status.loginGeneration, secret && deps.credentialRevision(secret)]);
    const costSource = codex ? "unknown_auth" : rt.claude?.auth === "subscription" ? "unmetered"
      : rt.modelApi?.useProxy ? "proxy_estimate" : "agent_reported";
    return { revision, async answer(sessionId, input, report) {
      const root = await mkdtemp(join(deps.tmpDir, "answer-"));
      const dirs = { cwd: join(root, "cwd"), stateDir: join(root, "state"), tmpDir: join(root, "tmp") };
      let usage: Usage = {};
      try {
        for (const dir of Object.values(dirs)) await mkdir(dir, { mode: 0o700 });
        if (input.signal?.aborted) throw Error("Cancelled");
        const params = { model, effort: brain.effort };
        return await driver.answer!({ dotId: dot.id, sessionId, ...params, dirs, readOnlyFallback: false },
          { ...input, ...params, onUsage: u => { usage = u; } });
      } finally {
        try {
          const proxy = costSource === "proxy_estimate" ? deps.modelProxy.dotSessionUsage(dot.id, sessionId) : null;
          const source = codex ? usage.costSource ?? costSource : costSource;
          const u = proxy ?? usage;
          const inputTokens = tokens(u.inputTokens), outputTokens = tokens(u.outputTokens);
          const cacheReadTokens = tokens(u.cacheReadTokens), cacheWriteTokens = tokens(u.cacheWriteTokens);
          const costUsd = source === "proxy_estimate" ? proxy?.costUsd
            : source === "agent_reported" ? usage.costUsd
            : source === "token_estimate" && inputTokens !== null && outputTokens !== null
              ? tokenEstimateCost(rt, model ?? brainModel(brain, rt, null), {
                input: inputTokens, output: outputTokens, cacheRead: cacheReadTokens ?? 0, cacheWrite: cacheWriteTokens ?? 0 })
              : null;
          report({ inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, costSource: source,
            ...(proxy?.requests && { modelRequests: proxy.requests }),
            costUsd: typeof costUsd === "number" && Number.isFinite(costUsd) && costUsd >= 0 ? costUsd : null });
        } finally { await rm(root, { recursive: true, force: true, maxRetries: 3 }); }
      }
    } };
  };
}
