// SPDX-License-Identifier: GPL-3.0-or-later
import { configBatch, configTargetClarification, requestedConfigChange } from "./config-changes.ts";
import { instructionClauses, materialInstruction } from "./conversation-language.ts";

export type ManagedStopIntent =
  | { kind: "pause"; whole: boolean }
  | { kind: "change"; reason: "restriction" | "revision" | "assignment" | "addition"; whole: false }
  | { kind: "clarify" }
  | { kind: "none" };

// Require a complete imperative in either word order. Searching for a
// control word anywhere in the clause would treat status reports as orders.
const target = "(?:其他|其它|另一个|别的|所有|全部)(?:项目|任务|目标|助手|机器|设备)";
const verb = "(?:暂停|停止|停下|停写|取消|修改|改派|转交|恢复|不要发布|别继续|别改文件)";
const competing = new RegExp(
  "^(?:然后|同时)?(?:请|麻烦)?(?:帮我)?(?:(?:也|再|先)?" + verb + "\\s*" + target +
  "|(?:把|将)?" + target + "\\s*(?:也|都|再|先)?" + verb + ")(?:一下)?(?:吧)?$", "u");

/** A conservative local safety decision, never an authorization or a resource resolver.
 * The caller must already have one exact task. An uncertain reference cannot select one. */
function leadingStopIntent(raw: string): ManagedStopIntent {
  const text = raw.trim().replace(/[。！!]+$/u, "").replace(/^(?:请|麻烦)(?:帮我)?\s*/u, "");
  const clauses = text.split(/[，,。！!；;\n]/u);
  const first = clauses[0]!.trim();
  // Only a competing instruction changes the scope of a complete first
  // clause. A question about its impact on other projects cannot veto it.
  const other = /(?:其他|其它|另一个|别的|所有|全部)(?:项目|任务|目标|助手|机器|设备)|跨(?:项目|目标|任务)/u;
  const otherFirst = other.test(first) && !/^(?:先)?(?:暂停|停止)全部任务(?:吧|了)?$/u.test(first);
  if (/^(?:先|暂时)?(?:别|不要|不得|禁止|不再|暂不|只|仅|暂停|停止|停下|停写|取消)/u.test(first) &&
      (otherFirst || clauses.slice(1).some(part => competing.test(part.trim())))) return { kind: "clarify" };
  const pause = /^(?:先)?(?:别继续|别再继续|别做|暂停|停下|停写|停一下|停止(?:写入|执行)?)(?:一下)?\s*(整个目标|全部任务|这个目标|该目标|这项任务|当前任务|这个任务|当前检查|这次检查|本次检查|这项|本单|任务)?(?:吧|了)?$/u.exec(first);
  if (pause) return { kind: "pause", whole: /目标|全部/.test(pause[1] ?? "") };
  // A leading restriction remains a stop request even when followed by a question.
  // Match complete actions, so “不要发布按钮闪烁” cannot stop an unrelated task.
  if (/^(?:先|暂时)?(?:不要|别|不得|禁止|不再|暂不)(?:再)?(?:继续(?:写文件|写代码|写入|修改文件|执行)|发布|发版|上线|部署|写代码|写入|写文件|修改代码|修改文件|改代码|改文件|删除文件|删除|外发|发送|合并|覆盖|提交|推送|执行|运行|继续|操作|动手|联网|调用)(?:了|本单|这项任务|当前任务|这个任务)?(?:吧)?$/u.test(first) ||
      /^(?:先)?(?:只|仅)(?:做)?(?:分析|研究|只读分析|读代码|打包)(?:就好|即可)?$/u.test(first) ||
      /^(?:先)?(?:只|仅)(?:分析|研究)\s*不(?:写代码|修改文件|执行)$/u.test(first))
    return { kind: "change", reason: "restriction", whole: false };
  // Uncertainty in a follow-up question cannot negate an unquoted first
  // instruction. Only infer less specific changes after these exclusions.
  if (configBatch(raw)?.length || configTargetClarification(raw) || requestedConfigChange(raw)) return { kind: "none" };
  if (!text || /[「」“”"'‘’\x60]|例如|示例|举例|引用|假设|如果|假如|能否|可否|能不能|是否/u.test(text)) return { kind: "none" };
  if (/^(?:顺便|另外)(?:让|请|找).{1,30}(?:助手|Dot)|^(?:追加|顺便|另外).*(?:另一个|其他|新的)(?:任务|项目|目标)/iu.test(text))
    return { kind: "none" };
  if (/(?:其他|其它|另一个|别的|所有|全部)(?:项目|目标|助手|机器|设备)|跨(?:项目|目标|任务)|新建目标|然后|同时|以及/u.test(text))
    return { kind: "clarify" };
  if (/(?:巡检(?:间隔)?|全局(?:Agent)?并发(?:上限)?|maxConcurrentAgents)\s*(?:改为|改成|设为|设置为|调整为)/iu.test(text)) {
    // A negated edit or a question may use the existing read-only config
    // tools. Neither grants a proposal nor authorizes a task revision.
    if (/^(?:先|暂时)?(?:不要|别|不得|禁止|不再|暂不)|[?？]|怎么样|如何|为什么|[吗么]$/u.test(text)) return { kind: "none" };
    return { kind: "clarify" };
  }
  if (/[?？]|为什么|为何|怎么|如何|什么|哪些|到哪|在哪|[吗么][呢吧]?$|告诉我|解释|说明一下|不要取消|别取消|别暂停|不要暂停/u.test(text) ||
      /^(?:暂停|停止|取消)(?:按钮|流程|状态|功能|入口|文案|事件|图标)/u.test(text) ||
      /^(?:查看|查询|看一下)?(?:当前|这个|本单|这项任务)?(?:进度|进展|状态|计划)$/u.test(text) ||
      /^(?:补充|追加|更新)(?:一条|一下)?(?:进度说明|状态说明|展示名称|显示名称)/u.test(text)) return { kind: "none" };
  const revision = /^(?:(?:把|将)([^，,。]{1,60}?))?(改为|改成|修改(?:为)?|修订(?:为)?|调整(?:为)?|改派(?:给)?|换人|转交(?:给)?)[：:\s]*(.+)$/u.exec(text);
  if (revision) {
    const subject = revision[1] ?? "";
    if (/(?:项目|目标|任务|助手|设备|机器)(?:的(?:要求|计划))?$|^(?:项目|目标|任务|设备|机器).+/u.test(subject) &&
        !/^(?:本单|本项|这项任务|当前任务|这个任务|本单要求|当前要求|任务要求|这个目标|当前目标)$/u.test(subject))
      return { kind: "clarify" };
    if (!subject && /^(?:修改|修订|调整|改派|转交)/u.test(revision[2]!) &&
        /^(?:[^，,。]{1,30}(?:项目|目标|任务)|(?:项目|目标|任务)\s*[A-Za-z0-9_-]+)/u.test(revision[3]!.trim()) &&
        !/^(?:本单|本项|这项任务|当前任务|这个任务|任务要求)/u.test(revision[3]!.trim())) return { kind: "clarify" };
    return { kind: "change", reason: /改派|换人|转交/u.test(revision[2]!) ? "assignment" : "revision", whole: false };
  }
  if (/^(?:追加(?:一项|一条|要求|限制)?|再加(?:一项|一条)?|加一项|补充(?:一条|要求|限制)?|顺便)[：:\s]*.+$/su.test(text))
    return { kind: "change", reason: "addition", whole: false };
  if (/^(?:先)?(?:暂停|停止|别继续|别做|取消)/u.test(text)) return { kind: "clarify" };
  return { kind: "none" };
}

/** Inspect independent owner clauses before a model request. Quoted, conditional,
 * reported and negated controls cannot become instructions. Resource resolution,
 * current permission and version checks remain the caller's responsibility. */
export function managedStopIntent(raw: string): ManagedStopIntent {
  const leading = leadingStopIntent(raw);
  if (materialInstruction(raw)) return { kind: "none" };
  if (leading.kind === "pause" || leading.kind === "change" && leading.reason === "restriction") return leading;
  const clauses = instructionClauses(raw).map(clause => clause.replace(/^(?:另外|此外|还有|而且)[：:\s]*/u, ""));
  const stops = clauses.map(clause => leadingStopIntent(clause)).filter(intent =>
    intent.kind === "pause" || intent.kind === "change" && intent.reason === "restriction");
  if (!stops.length) return leading;
  // A second target or another imperative makes the scope uncertain. Never
  // narrow a mixed cross-task command to whichever task is easiest to find.
  if (clauses.some(clause => /(?:其他|其它|另一个|别的|所有)(?:项目|任务|目标|助手|机器|设备)|跨(?:项目|目标|任务)/u.test(clause)) ||
      clauses.some(clause => /^(?:然后|同时|另外)?(?:请|麻烦)?(?:帮我)?(?:把|将)?(?:暂停|停止|取消|恢复|继续执行)\s*.+/u.test(clause) &&
        !["pause", "change"].includes(leadingStopIntent(clause).kind)) ||
      clauses.some(clause => requestedConfigChange(clause))) return { kind: "clarify" };
  const first = stops[0]!;
  if (stops.some(intent => intent.kind === "pause" && first.kind === "pause" && intent.whole !== first.whole)) return { kind: "clarify" };
  // Only explanation/status prose may precede an extracted restriction.
  const index = clauses.findIndex(clause => {
    const intent = leadingStopIntent(clause);
    return intent.kind === "pause" || intent.kind === "change" && intent.reason === "restriction";
  });
  if (clauses.slice(0, index).some(clause => !/^(?:请|麻烦)?(?:先)?(?:告诉我|解释|说明|看看|查看|查询|核对|进度|状态|费用|预算|现在|目前|为什么|为何|怎么|如何|只排查|只研究|只分析|仅研究|仅分析)/u.test(clause)))
    return leading.kind === "clarify" ? leading : { kind: "none" };
  return first;
}
