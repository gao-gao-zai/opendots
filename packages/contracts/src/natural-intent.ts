// SPDX-License-Identifier: GPL-3.0-or-later
import { configFollowUp, configTargetClarification, requestedConfigChange } from "./config-changes.ts";
import { managedStopIntent, type ManagedStopIntent } from "./stop-intent.ts";

export type NaturalIntent = Exclude<ManagedStopIntent, { kind: "none" }> |
  { kind: "query" | "create" | "chat" };

const task = /^(?:(?:请|麻烦)(?:帮我)?|帮我|给我|替我|帮忙|先)?\s*(?:把.{1,60}?(?:修好|整理|改成|修改|修复|做成)|修复|修一下|修改|实现|开发|重构|新增|添加|创建|编写|写一|整理|排查|调查|查明|检查|清理|删除|发布|部署|打包|合并|生成|准备|测试|复现|更新|升级|安装|做一|构建|运行|执行|列出|核对|核验|只做)/u;
const question = /[?？]|为什么|为何|怎么|如何|什么|哪些|多少|是否|有没有|能否|可否|能不能|到哪|(?:吗|么|没|没有)[了呢]?$|解释(?:一下)?|说明一下/u;
const report = /^(?:已经|已|刚才|目前|现在|原来|之前|听说|他说|她说|用户说|任务已)|(?:已经|已)(?:完成|暂停|停止|取消|改为|改成|修改)|(?:改成|改为).+(?:了|完成)$|^(?:暂停|停止|取消)(?:按钮|流程|状态|功能|入口|文案|事件|图标)/u;
const quoted = /[「」“”"'‘’\x60]|^(?:>|例如|示例|举例|引用|假设|如果|假如)/u;

/** Local routing only: never selects a resource, authorizes an action or calls a model.
 * A complete leading emergency instruction wins over a later explanatory question.
 * Reports, quotations and ordinary questions cannot silently become revisions. */
export function naturalIntent(raw: string, entry: "new" | "existing" = "existing"): NaturalIntent {
  const text = raw.trim().replace(/[。！!]+$/u, "");
  const stop = managedStopIntent(raw);
  const description = entry === "new" ? text.split("|")[0]!.trim() : text;
  if (stop.kind === "pause" || stop.kind === "change" && stop.reason === "restriction") return stop;
  if (configTargetClarification(raw) || requestedConfigChange(raw) || configFollowUp(raw)) return { kind: "clarify" };
  if (!text) return { kind: "chat" };
  if (quoted.test(text)) return { kind: "clarify" };
  if (/^(?:先|暂时)?(?:不要|别|不用|不必|不再|禁止|不得)/u.test(text)) return { kind: "clarify" };
  // Questions about a task are local reads; mixed instructions remain ambiguous.
  if (question.test(text)) {
    if (/还是|或是|能否|可否|能不能/u.test(text) || task.test(text) && !/吗|么|没|如何|怎么样|到哪|为什么|为何|什么|哪些|多少|是否|有没有|解释|说明/u.test(text)) return { kind: "clarify" };
    if (text.split(/[，,。？?；;\n]|然后|同时|以及/u).slice(1).some(part => task.test(part.trim()))) return { kind: "clarify" };
    return { kind: "query" };
  }
  if (report.test(description)) return { kind: "query" };
  // Anaphora without a concrete target is not a fresh authorization.
  if (/^(?:就|请|先)?(?:按|照|沿用|换成|改用)(?:上次|刚才|之前|先前|前面|原来|原|那个|这个)/u.test(text)) return { kind: "clarify" };
  if (entry === "new" && /^(?:请)?新建目标[：:]\s*\S/u.test(text)) return { kind: "create" };
  if (entry === "new") {
    if (/^(?:请|麻烦)?(?:修改|调整)(?:一下)?(?:任务|本单|这项任务|当前任务)?(?:要求|步骤|验收|验收要求|验收条件|计划)(?:[：:].+)?$/u.test(text))
      return { kind: "change", reason: "revision", whole: false };
    if (stop.kind === "change" && /^(?:请|麻烦)?(?:帮我)?把.+改(?:成|为)/u.test(text)) return stop;
    // Parallel requests with two explicit verbs can share one draft. Never
    // infer sequential execution, a new target or a control action from it.
    if (/(?:同时|以及|然后|并且|[，,；;。]\s*并?)(?:再|顺便|也)?\s*(?:删除|清空|移除|发布|部署|合并|安装|卸载|付款|支付)/u.test(description))
      return { kind: "clarify" };
    const parts = description.split(/同时|以及/u);
    if (parts.length > 1 && parts.every(p => task.test(p.trim())) &&
        !/然后|暂停|停止|取消|改派|转交|其他项目|另一个|跨项目|新建目标/u.test(text)) return { kind: "create" };
    // Preserve the existing explicit description | criteria intake form.
    if ((task.test(text) || text.includes("|")) && !/然后|同时|以及/u.test(text)) return { kind: "create" };
    if (stop.kind !== "none") return stop;
    return { kind: "chat" };
  }
  return stop.kind === "none" ? { kind: "chat" } : stop;
}

// 只匹配整句，避免“进度如何？别改文件”被当成查询，漏掉停写要求。
export function quotedQuery(text: string) {
  const query = text.replace(/[？?！!。\s]+$/u, "").replace(/^(?:请|麻烦)?(?:查看|看看|查一下|看一下|看下|查)?(?:当前|现在)?(?:任务)?/, "");
  if (/^(?:进度|状态|费用|预算)(?:如何|怎样了?|怎么样了?|呢|多少|是多少|到哪了|到哪一步了)?$/.test(query) ||
      /^(?:到哪一步了|做完了吗|完成了吗|怎么样了|花了多少钱)$/.test(query)) return "status";
  if (/^(?:验收依据|验收证据|验收结果|证据)$/.test(query)) return "evidence";
  return "";
}

export function naturalLookup(text: string): { kind: "status" | "evidence"; search: string } | null {
  const query = text.trim().replace(/[？?！!。]+$/u, "");
  const simple = quotedQuery(query);
  if (simple) return { kind: simple, search: "" };
  if (/^(?:请|麻烦)?(?:看看|查看|查一下|看下|看一下)?(?:当前|现在|我的|这些|已有)?(?:有哪些任务|任务列表|任务进度|任务状态|任务完成了吗|任务做完了吗|有什么进展|进展如何|进行得怎么样了|这个任务怎么样了)$/u.test(query))
    return { kind: "status", search: "" };
  const named = /^(?:请|麻烦)?(?:看看|查看|查一下|看下|看一下)?(.{1,80}?)(?:的)?(?:进度|状态|验收证据|验收结果)(?:如何|怎么样了?|怎样了?|呢|到哪了|到哪一步了)?$/u.exec(query);
  if (!named || /[，,；;\n]|(?:别|不要|停止|暂停|取消|改为|改成)/u.test(named[1]!)) return null;
  return { kind: /验收证据|验收结果/u.test(query) ? "evidence" : "status", search: named[1]!.replace(/的$/u, "").trim() };
}

/** Split read-only questions only after intent and target checks. A request for
 * an explanation needs the isolated conversation, not just a progress card. */
export function explanationQuestion(raw: string): boolean {
  const text = raw.trim();
  return naturalIntent(text).kind === "query" && !naturalLookup(text) &&
    /解释|说明一下|为什么|为何|什么原因|帮我分析|怎么(?!样)|如何(?!(?:了)?[？?。!！\s]*$)/u.test(text);
}
