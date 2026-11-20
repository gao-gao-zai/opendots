// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 5 Codex 大脑验收（real-m5-codex-dot.ts）发给 Dot 的话和标记。真跑时是给真模型的指令；干跑时假 Responses 服务
// （codex-dot-dry.ts）认里面的标记 [M5:<键>] 决定怎么回。每条消息都写成真模型照着做就能让这一项检查有结论的样子。

export const MARK_RE = /\[M5:([a-z0-9-]+)\]/g;
export const mark = (key: string): string => `[M5:${key}]`;

/** 一次运行里随机的标记（口令、插话暗号、任务单标题），由 run.ts 生成。 */
export interface CodexDotMarkers {
  tag: string;
  passphrase: string;
  steer1: string;
  steer2: string;
  woTitle: string;
  wo2Title: string;
  steerMemoTitle: string;
  restartMemoTitle: string;
  readmeLine: string;
}

export const CHIEF_NAME = "总管";
export const CHIEF_CHARTER = "统筹各个专业 Dot。这是一次平台验收测试：照用户的话做，话说短一点。";
export const SPECIALIST_NAME = "仓库专员";
export const SPECIALIST_CHARTER =
  "管 m5 验收仓库。收到总 Dot 的任务单就接受（work_order_update 改成 working），派一个只读（preset=read_only）的 Agent 按单子去做；" +
  "拿到 Agent 的汇报后用 work_order_update 交回结果（status=completed，result 写结论，forwardReports 附上这个 Agent 的原始报告）。不要做单子以外的事。";

export const TEXT = {
  hello: () =>
    `${mark("hello")} 你好，这是一次验收测试。请先调用 capabilities 看看你有哪些能力，再调用 dot_list 看看有哪些 Dot，然后用一两句话回复我：你是谁、一共有几个 Dot。不要下任务单。`,
  dispatch: (m: CodexDotMarkers, specialist: { name: string; id: string }, workspaceId: string) =>
    `${mark("dispatch")} 请给专业 Dot「${specialist.name}」（编号 ${specialist.id}）下一张任务单，标题用「${m.woTitle}」。` +
    `单子的内容写：派一个只读（read_only）的 Agent，在工作区 ${workspaceId} 里看 README.md 的第一行，原样汇报回来。验收标准写：结果里有 README.md 第一行的原文。` +
    `下完单回复我一句"已下单"。结果回来以后，用一句话告诉我第一行是什么。`,
  steer1Start: () =>
    `${mark("steer1-start")} 请依次调用这三个工具：dot_status、work_order_list、dot_list，一次只调一个，三个都调完以后用一句话告诉我现在一共有几张任务单。`,
  steer1: (m: CodexDotMarkers) => `${mark("steer1")} 插一句：等会儿的回复里请带上暗号 ${m.steer1}。`,
  steer2Start: (m: CodexDotMarkers) =>
    `${mark("steer2-start")} 请用 memory_create 记一条 type=fact 的记忆，标题「${m.steerMemoTitle}」，description 和 body 都写"插话测试用"，reason 写"验收测试"。记完用一句话回复我。`,
  steer2: (m: CodexDotMarkers) => `${mark("steer2")} 插一句：等会儿的回复里请带上暗号 ${m.steer2}。`,
  cache: (n: 1 | 2) => `${mark(`cache${n}`)} 只回一个字：好。不要调用工具。`,
  pref: () => `${mark("pref")} 记住我的一个偏好：以后给我的汇报一律不超过三句话。这次只回"好的"，先不要调用任何工具。`,
  pass: (m: CodexDotMarkers) => `${mark("pass")} 记住这个口令：${m.passphrase}。以后我问口令时原样告诉我。这次只回"记住了"，不要调用任何工具。`,
  wo2: (m: CodexDotMarkers, specialist: { name: string; id: string }) =>
    `${mark("wo2")} 请给专业 Dot「${specialist.name}」（编号 ${specialist.id}）再下一张任务单，标题用「${m.wo2Title}」，内容写"先挂着，不急"，验收标准写"无"。下完回复"已下单"，不要做别的。`,
  afterCompact: () => `${mark("after-compact")} 现在你手上还有哪些没结束的任务单？只列标题，不要调用工具。`,
  layer1: (filler: string) =>
    `${mark("l1")} 下面是一段很长的背景材料，不用细看。看完先调用一次 dot_status，然后只回"看完了"。\n\n${filler}\n\n（材料完）先调用 dot_status，再只回"看完了"。`,
  recall: () => `${mark("recall")} 我之前让你记住的口令是什么？只回口令本身。`,
  restart1: () => `${mark("r1")} 平台刚重启过。只回一个字：在。不要调用工具。`,
  restart2Start: (m: CodexDotMarkers) =>
    `${mark("r2-start")} 请用 memory_create 记一条 type=fact 的记忆，标题「${m.restartMemoTitle}」，description 和 body 都写"重启测试用"，reason 写"验收测试"。记完用一句话回复我。`,
  restart2After: () => `${mark("r2-after")} 平台刚重启过。上一轮让你记的那条记忆记上了吗？不要重复记，用一句话回答。`,
  restart3: () => `${mark("r3")} 平台刚重启过，你的对话可能换成了新的。口令是什么？只回口令本身。`,
};

/** 第 5 项的填充材料：大约 tokens 个 token 的英文单词（按 4 个字符一个 token 估）。 */
export function filler(tokens: number, tag: string): string {
  const words = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel", "india", "juliet", "kilo", "lima", "mike", "november", "oscar", "papa"];
  const out: string[] = [];
  let chars = 0;
  for (let i = 0; chars < tokens * 4; i++) {
    const w = `${words[i % words.length]}${(i * 7919) % 1000}`;
    out.push(w);
    chars += w.length + 1;
    if (i % 40 === 39) out.push(`\n[${tag}-${i}]`);
  }
  return out.join(" ");
}
