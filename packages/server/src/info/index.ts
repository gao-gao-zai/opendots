// SPDX-License-Identifier: GPL-3.0-or-later
// 信息搜集（m2-spec 第 4 节）：info.run 动作的处理函数，以及给别的块用的出口（读日志、网页、结果全文，探测接口，设置核对）。
import { INFO_TASK_TERMINAL, type EffectResultOf } from "@opendots/contracts";
import type { EffectHandler } from "../types.ts";
import type { InfoEffectDeps } from "./deps.ts";
import { infoFailedResult, runInfoTask } from "./runner.ts";

export type { InfoEffectDeps, InfoLogger } from "./deps.ts";
export type { InfoBudgetKind, InfoToolContext, InfoToolProvider, InfoToolSet } from "./provider.ts";
export { runInfoTask, checkLocalScope, type InfoRunResult } from "./runner.ts";
export { infoLogFile, infoRootDir, infoTaskDir, pageOf, readInfoLog, readInfoPage, readInfoResultText } from "./files.ts";
export { renderInfoResultText, fitInfoResult } from "./result.ts";
export { createInfoProbes, mcpToolsProbe, type InfoProbeDeps } from "./probes.ts";
export { createLocalToolProvider, InfoScopeError, type LocalToolProviderOptions } from "./local/index.ts";
export { createMcpToolProvider, listMcpServerTools, mcpToolHash, type McpListedTool, type McpToolProviderOptions, type McpToolsChange } from "./mcp/index.ts";
export { cleanText, scanSecrets, SECRET_PLACEHOLDER } from "./scan.ts";
export { checkInfoSettingsPatch, type SettingsCheckEnv } from "./settings-check.ts";
export { LIMIT_TEXT, platformResult, textResult } from "./tool-results.ts";
export { infoPurgeSettled, leakRedactor, purgeInfoFiles } from "./purge.ts";

/**
 * info.run 动作（m2-spec 4.1）：跑一次信息搜集，返回 completed / failed / stopped 和累计用量。
 * 永不抛错：执行器对抛错的动作会重试，每次从头搜索、重新花钱（4.1 第 4 条）。
 * deps 没接上（只在没组装运行器的测试里）时以 failed 返回"未实现"。
 */
export function createInfoRunHandler(deps: InfoEffectDeps | undefined): EffectHandler<"info.run"> {
  return async (effect, ctx): Promise<EffectResultOf<"info.run">> => {
    try {
      if (!deps) return infoFailedResult("other", "未实现");
      const id = effect.body.payload.infoTaskId;
      const task = deps.store.get("infoTasks", id);
      if (!task) return infoFailedResult("other", `找不到信息搜集任务 ${id}`);
      if (ctx.signal.aborted) return infoFailedResult("stopped", "已停止");
      if (task.status !== "running") {
        const ended = (INFO_TASK_TERMINAL as readonly string[]).includes(task.status);
        return infoFailedResult(ended ? "stopped" : "other", ended ? "任务已经结束" : `任务还没开始（${task.status}）`);
      }
      return await runInfoTask(task, deps, ctx.signal);
    } catch (e) {
      return infoFailedResult("other", `信息搜集出错：${e instanceof Error ? e.message : String(e)}`);
    }
  };
}
