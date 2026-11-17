// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 94（m4-spec 12.5）：Claude 的多问题提问（AskUserQuestion），Dot 用 agent_answer 回答，runner 收到按问题原文的答案。
// 提问由假 runner 照真的 runner（claude-runner/src/permissions.ts 的 questionRequest）转成 agent_question：
// 几个问题时按 q0～q3 编号、不给选项；只有一个带选项的单选题时直接给选项（5.7）。阻塞式，Agent 等回答期间是 waiting。
// runner 把回答按问题原文放进 updatedInput.answers，多选用 ", " 连接（claude 验证 4.9）；假 runner 的 `answers` 就是这份。
import { afterEach, expect, it } from "vitest";
import type { FakeClaudeSession, Scenario } from "../src/index.ts";
import { claudeScenario, enableClaude, spawnClaude, untilAll } from "./m4-claude-helpers.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

const Q_LANG = "README 用中文还是英文？";
const Q_FILES = "要整理哪些文件？";
const QUESTIONS = [
  { question: Q_LANG, header: "语言", options: ["中文", "英文"] },
  { question: Q_FILES, header: "范围", multiSelect: true, options: ["README.md", "CHANGELOG.md"] },
];
/** Dot 按 q0、q1 编号分别回答（5.7）。 */
const DOT_ANSWER = "q0: 中文\nq1: README.md, CHANGELOG.md";

type Asked = ReturnType<FakeClaudeSession["question"]>;

/** 派一个 Claude Agent，第一轮先说一句话、再用 AskUserQuestion 提问；等它停在等回答。 */
async function askAndWait(questions: Parameters<FakeClaudeSession["question"]>[0]) {
  let asked: Asked | null = null;
  const made = await claudeScenario({
    script: (sess, turn) => {
      if (turn.index !== 0) return;
      sess.message("动手前先确认一下");
      asked = sess.question(questions);
    },
  });
  s = made.sc;
  const { sc, fake } = made;
  await enableClaude(sc, fake);
  const { agentId, sess } = await spawnClaude(sc, fake, { title: "整理文档", brief: "整理文档。不清楚的先问，完成后用 submit_report 汇报。" });
  await untilAll(sc, fake, "Agent 在等回答", () => asked !== null && sc.get("agents", agentId).status === "waiting");
  const q = asked as unknown as Asked;
  return { sc, fake, agentId, sess, q, request: sc.get("requests", q.id) };
}

/** 回答送到之后：Agent 接着干，交汇报、结束这一轮。 */
async function finish(sc: Scenario, fake: Parameters<typeof untilAll>[1], sess: FakeClaudeSession, agentId: string): Promise<void> {
  sess.message("按回答整理好了");
  await sess.submitReport({ status: "done", summary: "按回答整理好了文档" });
  sess.endTurn("completed");
  await untilAll(sc, fake, "这一轮收尾完", () => sc.get("agents", agentId).status === "completed");
}

it("场景 94：Claude 的多问题提问按 q0、q1 编号交给 Dot；Dot 用 agent_answer 回答，runner 收到按问题原文的答案", async () => {
  const { sc, fake, agentId, sess, q, request } = await askAndWait(QUESTIONS);

  // 提问转成 agent_question：阻塞式、问题文本完整、几个问题时不给选项，正文按 q0、q1 编号列出问题和可选项。
  expect(request).toMatchObject({
    kind: "agent_question",
    status: "pending",
    responseCapability: "live",
    agentId,
    isBlocking: true,
    hasFullText: true,
    options: [],
    nativeMethod: "can_use_tool",
  });
  expect(request.body).toContain(`q0. 【语言】${Q_LANG}`);
  expect(request.body).toContain(`q1. 【范围】${Q_FILES}`);
  expect(request.body).toContain("- CHANGELOG.md");
  expect(request.id).toBe(q.id);

  // 提问作为投递送到派活的 Dot（来源 agent，带 requestId）。
  const asked = sc.deliveries({ kind: "agent_question", agentId });
  expect(asked).toHaveLength(1);
  expect(asked[0]!.source).toBe("agent");
  expect(asked[0]!.status).toBe("delivered");
  expect(asked[0]!.text).toContain(Q_LANG);
  expect(asked[0]!.text).toContain(Q_FILES);
  expect(asked[0]!.text).toContain(`requestId=${q.id}`);

  // Dot 用 agent_answer 回答；回答走 live 回调送回在等的 runner，不开新一轮。
  const res = await sc.dotTool<{ requestId: string; status: string }>("agent_answer", { requestId: q.id, answer: DOT_ANSWER });
  expect(res).toMatchObject({ requestId: q.id, status: "answered" });
  const answers = await q.answers;
  await untilAll(sc, fake, "请求转为 resolved、Agent 回到 running", () => sc.get("requests", q.id).status === "resolved" && sc.get("agents", agentId).status === "running");
  expect(sc.get("requests", q.id).answeredBy).toBe("dot");
  expect(sess.responses).toHaveLength(1);
  expect(sess.responses[0]!.requestId).toBe(q.id);
  expect(sess.responses[0]!.response).toMatchObject({ kind: "answer", text: DOT_ANSWER });
  // runner 交给 SDK 的答案按问题原文做键，每个问题都有答案。
  expect(Object.keys(answers).sort()).toEqual([Q_LANG, Q_FILES].sort());
  expect(answers[Q_LANG]).toContain("中文");
  expect(answers[Q_FILES]).toContain("README.md, CHANGELOG.md");
  expect(sess.turns).toHaveLength(1);

  await finish(sc, fake, sess, agentId);
  expect(sc.find("agentTurns", { agentId })).toHaveLength(1);
  expect(sc.deliveries({ kind: "agent_report", agentId })).toHaveLength(1);
  expect(fake.errors).toEqual([]);
});

// 产品缺陷（m4-spec 5.7 "几个问题时，按 q0～q3 编号分别回答"）：Dot 的 agent_answer 只有一段文字，
// 核心回给 runner 的是 {kind: "answer", text}，没有按 q0～q3 拆开的 answers（core/src/handlers/request.ts 的 request.respond）；
// runner 找不到 answers.q0 就把整段文字当成每个问题的答案（claude-runner/src/permissions.ts 的 questionRequest）。
// 结果每个问题拿到的都是整段"q0: …\nq1: …"，多选也没按 ", " 规整。修好后这条会通过，到时把 it.fails 改成 it。
it.fails("场景 94：Dot 按 q0、q1 分别回答，每个问题只拿到自己的那一段答案", async () => {
  const { sc, fake, sess, agentId, q } = await askAndWait(QUESTIONS);
  await sc.dotTool("agent_answer", { requestId: q.id, answer: DOT_ANSWER });
  const answers = await q.answers;
  await finish(sc, fake, sess, agentId);
  expect(answers).toEqual({ [Q_LANG]: "中文", [Q_FILES]: "README.md, CHANGELOG.md" });
});

it("场景 94：只有一个带选项的单选题时直接给选项；Dot 用 agent_answer 写选项原文，runner 收到按问题原文的答案", async () => {
  const { sc, fake, agentId, sess, q, request } = await askAndWait([QUESTIONS[0]!]);
  // 单选题：选项直接给出（opt:0、opt:1），正文不编号。
  expect(request.options).toEqual([
    { id: "opt:0", label: "中文" },
    { id: "opt:1", label: "英文" },
  ]);
  expect(request.body.startsWith(`【语言】${Q_LANG}`)).toBe(true);
  expect(request.body).not.toContain("q0.");
  const asked = sc.one("deliveries", { kind: "agent_question", agentId });
  expect(asked.text).toContain("opt:0=中文");
  expect(asked.text).toContain("opt:1=英文");

  await sc.dotTool("agent_answer", { requestId: q.id, answer: "英文" });
  expect(await q.answers).toEqual({ [Q_LANG]: "英文" });
  await untilAll(sc, fake, "请求转为 resolved", () => sc.get("requests", q.id).status === "resolved");
  expect(sc.get("requests", q.id).answeredBy).toBe("dot");
  await finish(sc, fake, sess, agentId);
  expect(fake.errors).toEqual([]);
});
