// SPDX-License-Identifier: GPL-3.0-or-later
// core 的 handlers/info.ts 里给 DotRuntime 用的两个纯函数（m2-spec 3.7、4.5）：formatInfoResult、infoCostOf。
// @opendots/core 的 index.ts 还没导出它们（第 0 步的文件，不归 E 块），这里先放一份逐行相同的，签名也一样。
// core 导出之后，runtime.ts 和 read-tools.ts 改成从 "@opendots/core" 引入，删掉这个文件。
import type { InfoResult } from "@opendots/contracts";
import type { StateView } from "@opendots/core";

/** 信息搜集结果的全文（info_result 投递和 info_read 分页都用这一份）。和 core 的 formatInfoResult 相同。 */
export function formatInfoResult(r: InfoResult): string {
  const parts: string[] = [];
  if (!r.submitted) parts.push("（它没有用 submit_result 交回，下面是它最后一条回复）");
  parts.push(`结论：\n${r.summary}`);
  if (r.findings.length > 0) {
    const lines = r.findings.map((f) => `- ${f.claim}${f.sourceRefs.length > 0 ? `［来源 ${f.sourceRefs.join("、")}］` : ""}`);
    parts.push(`发现：\n${lines.join("\n")}`);
  }
  if (r.sources.length > 0) {
    const kind = { url: "网页", file: "文件", mcp: "MCP" } as const;
    const lines = r.sources.map((s) => `[${s.n}] ${kind[s.kind]} ${s.ref}${s.title ? `「${s.title}」` : ""}`);
    parts.push(`来源：\n${lines.join("\n")}`);
  }
  if (r.gaps.length > 0) parts.push(`没查到的：\n${r.gaps.map((g) => `- ${g}`).join("\n")}`);
  return parts.join("\n");
}

/**
 * 一个 Dot 某一天的信息搜集花费（3.7）：按 InfoTask.startedAt 算是哪一天（onDay 由调用方给，DotRuntime 用本地日期），
 * 结束的取最终用量，在跑的取最新一次 info.usage 带的值，中断的取最后一次的。和 core 的 infoCostOf 相同。
 */
export function infoCostOf(view: Pick<StateView, "find">, dotId: string, onDay: (startedAt: string) => boolean): number {
  let sum = 0;
  for (const t of view.find("infoTasks", { dotId })) {
    if (t.startedAt && onDay(t.startedAt)) sum += t.usage.costUsd;
  }
  return sum;
}
