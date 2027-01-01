// SPDX-License-Identifier: GPL-3.0-or-later
import { declinedConfigEdit, configFollowUp, configTargetClarification, requestedConfigChange } from "./config-changes.ts";
import { managedStopIntent, type ManagedStopIntent } from "./stop-intent.ts";
import { materialInstruction, textOutputIntent } from "./conversation-language.ts";

export type NaturalIntent = Exclude<ManagedStopIntent, { kind: "none" }> |
  { kind: "query" | "create" | "chat" };

const task = /^(?:(?:请|麻烦)(?:帮我)?|帮我|给我|替我|帮忙|先)?\s*(?:[给为][^\s，,。！？!?；;]{1,36}?(?:新增|添加|加上|加(?=一[个项]|个|.{0,24}(?:页|功能|按钮|入口|模块|测试|接口|选项|支持)))|把.{1,60}?(?:修好|整理|改成|修改|修复|做成)|修复|修一下|修改|实现|开发|重构|新增|添加|创建|编写|写一|整理|排查|调查|查明|检查|清理|删除|发布|部署|打包|合并|生成|准备|测试|复现|更新|升级|安装|做一|构建|运行|执行|列出|核对|核验|只做)/u;
const question = /[?？]|为什么|为何|怎么|如何|什么|哪些|多少|是否|有没有|能否|可否|能不能|到哪|(?:吗|么|没|没有)[了呢]?$|解释(?:一下)?|说明一下/u;
const report = /^(?:已经|已|刚才|目前|现在|原来|之前|听说|他说|她说|用户说|任务已)|(?:已经|已)(?:完成|暂停|停止|取消|改为|改成|修改)|(?:改成|改为).+(?:了|完成)$|^(?:暂停|停止|取消)(?:按钮|流程|状态|功能|入口|文案|事件|图标)/u;
const quoted = /[「」“”"'‘’\x60]|^(?:>|例如|示例|举例|引用|假设|如果|假如)/u;

/** Local routing only: never selects a resource, authorizes an action or calls a model.
 * A complete leading emergency instruction wins over a later explanatory question.
 * Reports, quotations and ordinary questions cannot silently become revisions. */
export function naturalIntent(raw: string, entry: "new" | "existing" = "existing"): NaturalIntent {
  const text = raw.trim().replace(/[。！!]+$/u, "");
  // A complete, target-free status question can precede a separate restriction.
  // Do not extract a stop from quoted speech, hypotheticals or a named project.
  const afterStatus = /^(.{1,32}?[?？])\s*(.+)$/u.exec(text);
  const stop = managedStopIntent(afterStatus && quotedQuery(afterStatus[1]!) && /^(?:请)?(?:暂时|先)?(?:别|不要|停写|暂停|停下|停止)/u.test(afterStatus[2]!) ?
    afterStatus[2]! : raw);
  const description = entry === "new" ? text.split("|")[0]!.trim() : text;
  if (stop.kind === "pause" || stop.kind === "change" && stop.reason === "restriction") return stop;
  if (ambiguousOperation(raw) || declinedConfigEdit(raw) || configTargetClarification(raw) || requestedConfigChange(raw) || configFollowUp(raw)) return { kind: "clarify" };
  if (!text) return { kind: "chat" };
  if (quoted.test(text) || materialInstruction(text)) return { kind: question.test(text) ? "query" : "chat" };
  if (stop.kind === "clarify" && /暂停|停止|停下|停写|别继续|不要继续|取消|恢复|别改|别发布/u.test(text)) return stop;
  if (/^(?:这轮|本轮)?(?:先|暂时)?(?:不要|别|不用|不必|不再|禁止|不得|不改)/u.test(text)) return { kind: "chat" };
  // Text-only work belongs to the conversation. Mentioning an external send,
  // file write or background execution still requires a proposal.
  const criteriaForm = entry === "new" && task.test(description) && /\s\|\s*\S/u.test(text);
  const output = criteriaForm ? null : textOutputIntent(text);
  if (output) return output === "proposal" ? { kind: "create" } : { kind: question.test(text) ? "query" : "chat" };
  // Questions about a task are local reads; mixed instructions remain ambiguous.
  if (question.test(text)) {
    if (task.test(text) && !/吗|么|没|如何|怎么样|到哪|为什么|为何|什么|哪些|多少|是否|有没有|解释|说明/u.test(text)) return { kind: "clarify" };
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
  if (/^(?:进度|状态|费用|预算|计划|已有决定|已做决定)(?:如何|怎样了?|怎么样了?|呢|多少|是多少|到哪了|到哪一步了)?$/.test(query) ||
      /^(?:到哪一步了|做完了吗|完成了吗|怎么样了|花了多少钱)$/.test(query)) return "status";
  if (/^(?:验收依据|验收证据|验收结果|检查依据|检查证据|检查结果|证据)$/.test(query)) return "evidence";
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
  const intent = naturalIntent(text);
  return (intent.kind === "query" || intent.kind === "chat") && !naturalLookup(text) &&
    /解释|说明一下|为什么|为何|什么原因|帮我分析|怎么(?!样)|如何(?!(?:了)?[？?。!！\s]*$)/u.test(text);
}

/** A reference to an unspecified earlier choice is not a task address. */
export function ambiguousOperation(raw: string): boolean {
  const text = raw.trim().replace(/^(?:请|麻烦)?(?:帮我)?(?:先)?\s*/u, "");
  return /^(?:暂停|停写|停止|取消|恢复|继续执行|改派|修改|转交)(?:一下)?\s*(?:另[一1](?:个|项|件|条)|别的|其他|其它)/u.test(text) ||
    /^(?:改成|改为|换成|换回|按|就按|照|沿用)\s*(?:刚才|之前|以前|上次|前面|先前)(?:的)?(?:那|这|原)?(?:个|项|种|版|条|份|样|一[个项种版条份])?(?:吧|就行|的|办|做)?[。！!]*$/u.test(text);
}

/** Local operation preview. The caller rechecks every authorized candidate. */
export type NaturalOperation = {
  action: "status" | "evidence" | "pause" | "resume" | "cancel" | "change";
  address: string; whole: boolean; text: string; reason?: "restriction" | "revision" | "assignment" | "addition";
};

export function naturalOperation(raw: string, entry: "new" | "existing" = "existing"): NaturalOperation | null {
  const text = raw.trim().replace(/[。！!]+$/u, "").replace(/^(?:请|麻烦)(?:帮我)?\s*/u, "");
  const identified = /^(?:([A-Fa-f0-9]{8}|(?:wo[:_]|workOrder_)[\w:-]+)\s+([\s\S]+)|([\s\S]+?)\s+([A-Fa-f0-9]{8}|(?:wo[:_]|workOrder_)[\w:-]+))$/u.exec(text);
  if (identified) {
    const address = identified[1] ?? identified[4]!;
    const operation = naturalOperation(identified[2] ?? identified[3]!, entry);
    return operation && !operation.address ? { ...operation, address, text: raw.trim() } : null;
  }
  const intent = naturalIntent(raw, entry);
  // Complete first emergency clauses retain the established stop semantics.
  if (intent.kind === "pause" || intent.kind === "change" && intent.reason === "restriction")
    return { action: "pause", address: "", whole: intent.kind === "pause" && intent.whole, text: raw.trim(), ...(intent.kind === "change" ? { reason: intent.reason } : {}) };
  if (ambiguousOperation(text) || !text || /[「」“”"'‘’\x60]|^(?:>|例如|示例|举例|引用|假设|如果|假如|他说|她说)|能否|可否|能不能|是否|然后|同时|以及|还是|或者/u.test(text)) return null;
  const lookup = naturalLookup(raw);
  if (lookup) return { action: lookup.kind, address: lookup.search, whole: false, text: raw.trim() };
  if (intent.kind === "query") return null;
  const control = /^(?:先)?(暂停|停下|停写|停止(?:执行|写入)?|恢复|继续执行|取消)(?:一下)?\s*(.*?)\s*(?:吧|了)?$/u.exec(text);
  const reversed = /^(?:把|将)?(.{1,100}?)\s*(暂停|恢复|取消)(?:一下)?(?:吧)?$/u.exec(text);
  const verb = control?.[1] ?? reversed?.[2];
  let address = control?.[2] ?? reversed?.[1] ?? "";
  if (verb) {
    // A lone label like “A” is too short to distinguish a name from a
    // placeholder. Require a complete task name, ID or explicit selection.
    if (/^[a-z0-9]$/iu.test(address)) return null;
    if (/[?？，,；;\n]|不要|不用|不必|别|其他|其它|另一个|所有|跨|刚才|上次|最近|之前|已经|改为|改成/u.test(address)) return null;
    const whole = /^(?:整个目标|全部任务|这个目标|该目标)$/u.test(address);
    if (!whole && /全部|整个目标|这个目标|该目标/u.test(address)) return null;
    // UI terms are ordinary nouns inside task titles. Bare labels and
    // sequences of commands still cannot identify a task.
    const namedTask = /^.{1,98}任务$/u.test(address);
    if (!namedTask && !whole && /按钮|功能|流程|入口|文案|状态|图标|目标/u.test(address)) return null;
    const subject = namedTask ? address.replace(/(?:恢复|暂停|停止|取消|完成)(?=按钮|功能|流程|入口|文案|状态|图标)/gu, "") : address;
    if (/完成|暂停|停止|恢复|取消/u.test(subject)) return null;
    if (whole || /^(?:这项任务|当前任务|这个任务|这项|本单|任务)$/u.test(address)) address = "";
    return { action: /恢复|继续执行/u.test(verb) ? "resume" : verb === "取消" ? "cancel" : "pause", address, whole, text: raw.trim() };
  }
  const namedRevision = /^(?:把|将)(.{1,100}?)(?:的要求)?改(?:成|为)[：:\s]*(.+)$/su.exec(text);
  const namedSubject = namedRevision?.[1] ?? "";
  const explicitSubject = /(?:任务|本单)$/u.test(namedSubject) || /^(?:[A-Fa-f0-9]{8}|wo[:_][\w:-]+|workOrder_[\w:-]+)$/u.test(namedSubject);
  if (intent.kind === "change" || namedRevision && explicitSubject && !/[?？，,；;\n]|暂停|停止|恢复|取消|其他|全部|跨/u.test(text)) {
    // Only a task/ID subject names a resource. “把发布改为只打包” does not.
    const revision = /^(?:把|将)(.{1,100}?)(?:的要求)?改(?:成|为)[：:\s]*(.+)$/su.exec(text);
    const subject = revision?.[1] ?? "";
    if (/(?:任务|本单)$/u.test(subject) || /^(?:[A-Fa-f0-9]{8}|wo[:_][\w:-]+|workOrder_[\w:-]+)$/u.test(subject))
      address = /^(?:本单|这项任务|当前任务|这个任务)$/u.test(subject) ? "" : subject;
    return { action: "change", address, whole: false, text: raw.trim(), reason: intent.kind === "change" ? intent.reason : "revision" };
  }
  return null;
}

export function naturalExact(row: { id: string; title: string; code?: string }, address: string): boolean {
  const key = address.trim().toLowerCase();
  return !!key && (row.id.toLowerCase() === key || row.code?.toLowerCase() === key || row.title.toLowerCase() === key);
}

/** A short-code collision stays ambiguous. Identifier-like inputs never use
 * fuzzy title fallback. Callers pass only their currently authorized rows. */
export function naturalCandidates<T extends { id: string; title: string; code?: string }>(rows: readonly T[], address: string): T[] {
  const key = address.trim().toLowerCase();
  if (!key) return [...rows];
  const exact = rows.filter(row => naturalExact(row, address));
  if (exact.length) return exact;
  if (/^(?:[a-f0-9]{8}|wo[:_]|workorder_)/u.test(key)) return [];
  return rows.filter(row => row.title.toLowerCase().includes(key));
}
