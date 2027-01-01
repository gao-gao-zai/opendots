// SPDX-License-Identifier: GPL-3.0-or-later
/** Syntax boundaries only. These helpers never establish identity or authority. */
export function instructionClauses(raw: string): string[] {
  let visible = "", quote = "", fence = false;
  const pairs: Record<string, string> = { "「": "」", "『": "』", "“": "”", "‘": "’", '"': '"', "'": "'", "`": "`" };
  for (let i = 0; i < raw.length; i++) {
    if (raw.slice(i, i + 3) === "```") { fence = !fence; visible += "□"; i += 2; continue; }
    const ch = raw[i]!;
    if (fence) continue;
    if (quote) {
      if (ch === "\\" && (quote === '"' || quote === "'" || quote === "`")) { i++; continue; }
      if (ch === quote) quote = "";
      continue;
    }
    // An apostrophe within an English word is punctuation, not quoted speech.
    if (pairs[ch] && !(ch === "'" && /[a-z]/iu.test(raw[i - 1] ?? "") && /[a-z]/iu.test(raw[i + 1] ?? ""))) {
      quote = pairs[ch]!; visible += "□"; continue;
    }
    visible += ch;
  }
  return visible.split(/[，,。！？!?；;\n]/u).map(part => part.trim()).filter(Boolean);
}

/** A leading attribution/condition applies to the supplied material as a whole.
 * Ambiguous prose remains answer-only instead of extracting an embedded order. */
export function materialInstruction(raw: string): boolean {
  if (/^(?:\s*>|\s*(?:例如|示例|举例|引用|假设|如果|假如|假定|他说|她说|用户说|日志(?:说|显示)|报告(?:说|显示)))/u.test(raw)) return true;
  // A colon or line break after an explicit introduction can delimit the
  // supplied text just like quotation marks. Keep independent clauses such
  // as “解释失败原因，先别发布” outside this rule.
  return /^(?:(?:请|麻烦|帮我|给我|先)\s*)*(?:解释|翻译|分析|概括|总结|改写|解读|说明)(?:一下)?\s*(?:(?:下面|以下|下列)(?:的)?)?(?:这|那)?(?:一)?(?:段|条|句|份|个)?(?:话|文本|文字|内容|材料|命令|指令|消息|代码|日志|报错|示例|例子)?[ \t]*(?:[：:]|\r?\n)\s*\S/u.test(raw.trim());
}

/** Text deliverables can be completed inside an answer. Explicit destinations,
 * external actions and background schedules still require a proposal. */
export function textOutputIntent(raw: string): "answer" | "proposal" | null {
  const clauses = instructionClauses(raw);
  const text = raw.trim().replace(/^(?:(?:现在|顺便|先|请|麻烦|帮我|给我|替我|帮忙)\s*)+/u, "");
  const explanatory = /^(?:列出|列举|翻译|解释|介绍|讲讲|讨论)/u.test(text);
  const drafting = /^(?:写|撰写|编写|起草|拟|生成|创作|润色|改写)/u.test(text) &&
    /诗|文案|故事|邮件|(?:道歉|邀请|感谢)信|草稿|回复|总结|提纲|大纲|标题|段落|口号|说明|祝福|通知|备忘录|歌词|剧本|报告|文章|清单|摘要|计划|方案|步骤|代码片段|示例代码|函数示例|(?:一段|一个).{0,32}(?:代码|函数)|正则表达式|伪代码|SQL示例|命令示例/iu.test(text);
  if (!explanatory && !drafting) return null;
  const external = clauses.some(clause => {
    if (/^(?:先|暂时)?(?:不要|别|不用|不必|禁止|不得|不改|不修改|暂不)/u.test(clause)) return false;
    return /写入|保存(?:到|为|成|在)|发送给|发给|发到|投递到|上传到|导出到|提交到|推送到|集成到|添加到/u.test(clause) ||
      /(?:^|并且|并|然后|再|顺便|同时|以及)(?:请|帮我|先)?\s*(?:修改文件|改文件|修改代码|改代码|删除文件|运行|执行|发布|部署|安装|每天|定时|后台)/u.test(clause);
  });
  return external ? "proposal" : "answer";
}

/** A deictic outcome question needs a verified reference or deliberate choice.
 * A historical singleton alone cannot supply the missing association. */
export function referencedFact(raw: string): "status" | "evidence" | null {
  const text = raw.trim().replace(/[？?！!。]+$/u, "").replace(/^(?:请|麻烦)?(?:看看|查看|查一下|看下|看一下)?/u, "");
  // Do not answer a question about an actual deployment from model knowledge.
  if (/^(?:刚才|之前|本次|这次|刚刚|上次)?(?:那个|这个|那一版|这一版)?(?:版本|包|补丁|修复)?(?:发|发布|部署|上线|发版|打包|合并)(?:了?吗|了?没|没有|了么)$/u.test(text)) return "evidence";
  if (/^(?:刚才|之前|本次|这次|刚刚)?(?:发布|部署|上线|发版)(?:已经|已)?(?:完成|成功|结束|做完)(?:了)?(?:吗|没|没有|么)$/u.test(text)) return "evidence";
  const match = /^(?:这项任务|这个任务|当前任务|本单|这项|当前检查|这次检查|本次检查|刚才(?:那个|那项|那次|那件)|上次那个|之前那个)(?:的)?(进度|状态|费用|预算|计划|进展|验收证据|验收结果|检查依据|检查结果|怎么样了?|进展如何|(?:完成|做完|结束|跑完)(?:了)?(?:吗|没|没有|么))(?:如何|怎么样了?|怎样了?|呢|到哪了|到哪一步了|多少|是多少)?$/u.exec(text);
  return match ? /证据|依据|结果/u.test(match[1]!) ? "evidence" : "status" : null;
}
