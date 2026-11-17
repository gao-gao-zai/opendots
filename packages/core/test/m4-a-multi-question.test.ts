// SPDX-License-Identifier: GPL-3.0-or-later
// 一次问几个问题的提问（m4-spec 5.7）：按 q0～q3 编号分别回答。拆回答、拒绝说明、网页按问题给的 answers、
// 只有一个问题的照旧，以及 Claude（can_use_tool）和 Codex（item/tool/requestUserInput）两种原生参数都数得出问题。
import type { CommandBodyInput } from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import { parseAnswers, questionsOf } from "../src/handlers/questions.ts";
import type { CoreSim } from "../src/testing.ts";
import { boot, deliveries, question, setup, spawn } from "./regress/helpers.ts";

const Q_LANG = "README 用中文还是英文？";
const Q_FILES = "要整理哪些文件？";

/** Claude 的 AskUserQuestion 转成的提问（claude-runner 的 questionRequest）。 */
function claudeQuestion(id: string, questions: string[]) {
  return question(id, {
    nativeMethod: "can_use_tool",
    nativeParams: { toolName: "AskUserQuestion", input: { questions: questions.map((q) => ({ question: q, options: [] })) } },
    body: questions.map((q, i) => (questions.length > 1 ? `q${i}. ${q}` : q)).join("\n\n"),
    isBlocking: true,
  });
}

/** Codex 的 requestUserInput 转成的提问（adapter-codex 的 onUserInput）：正文不编号。 */
function codexQuestion(id: string, questions: string[]) {
  return question(id, { nativeParams: { questions: questions.map((q, i) => ({ id: `native_${i}`, question: q, header: "" })) }, body: questions.join("\n\n") });
}

function ask(s: CoreSim, agentId: string, request: ReturnType<typeof question>) {
  const a = s.get("agents", agentId);
  s.ingest(agentId, { type: "request.updated", turnId: a.currentTurnId, request });
  return request.id;
}

function answer(s: CoreSim, requestId: string, body: Record<string, unknown>) {
  return s.try("dot", { type: "request.respond", payload: { requestId, by: "dot", ...body } } as CommandBodyInput);
}

function started() {
  const x = setup();
  const { agentId } = spawn(x.s, x.dotId, x.rootWs);
  boot(x.s, agentId);
  return { ...x, agentId };
}

const respondOf = (s: CoreSim) => s.one("agent.respond").body.payload as { response: { kind: string; text: string; answers?: Record<string, string> } };

describe("拆回答（parseAnswers）", () => {
  it("认 q0: / q0：/ q0. / q0 空格；回答可以占几行，直到下一个编号；第一个编号前的文字不算；大写也认", () => {
    expect(parseAnswers("q0: 中文\nq1: README.md, CHANGELOG.md", 2)).toEqual({ answers: { q0: "中文", q1: "README.md, CHANGELOG.md" }, missing: [], invalid: [] });
    expect(parseAnswers("两个都答一下：\nQ0：中文\n第二行\n\nq1 README.md\nCHANGELOG.md\n", 2).answers).toEqual({ q0: "中文\n第二行", q1: "README.md\nCHANGELOG.md" });
    expect(parseAnswers("q0. 是\n  q1) 否\nq2、也许", 3).answers).toEqual({ q0: "是", q1: "否", q2: "也许" });
  });

  it("没写、写了空的算没回答；超出个数、写两遍的编号不对；q 后面不是编号的不算编号", () => {
    expect(parseAnswers("q0: 中文", 2)).toMatchObject({ missing: [1], invalid: [] });
    expect(parseAnswers("q0:\nq1: x", 2)).toMatchObject({ answers: { q1: "x" }, missing: [0] });
    expect(parseAnswers("q0: a\nq1: b\nq2: c\nq0: d", 2)).toMatchObject({ answers: { q0: "a", q1: "b" }, invalid: ["q2", "q0"] });
    expect(parseAnswers("q0: quick\nqueue 的问题\nq1x: y\nq1: z", 2).answers).toEqual({ q0: "quick\nqueue 的问题\nq1x: y", q1: "z" });
    expect(parseAnswers("中文", 2)).toMatchObject({ answers: {}, missing: [0, 1] });
  });

  it("问题从原生参数里数：Claude 最多 4 个；Codex 照原样；别的、审批都当没有", () => {
    const five = ["a", "b", "c", "d", "e"];
    expect(questionsOf({ ...claudeQuestion("r1", five), kind: "agent_question" })).toEqual(["a", "b", "c", "d"]);
    expect(questionsOf({ ...codexQuestion("r2", five), kind: "agent_question" })).toEqual(five);
    expect(questionsOf({ kind: "agent_question", nativeMethod: "session/request_permission", nativeParams: { questions: [{ question: "x" }] } })).toEqual([]);
    expect(questionsOf({ ...claudeQuestion("r3", ["a", "b"]), kind: "agent_approval" })).toEqual([]);
  });
});

describe("回答几个问题的提问（5.7）", () => {
  it("Dot 一段文字按编号回答：回 Agent 的 answers 按 q0、q1 分开，text 照原样；投给 Dot 的提问写明格式", () => {
    const { s, dotId, agentId } = started();
    const id = ask(s, agentId, claudeQuestion("req:claude:q:1:1", [Q_LANG, Q_FILES]));
    const asked = deliveries(s, dotId, "agent_question").at(-1)!.text;
    expect(asked).toContain("一共 2 个问题，按顺序编号 q0～q1");
    expect(asked).toContain("q1: 第 2 个问题的回答");
    expect(asked).toContain(`requestId=${id}`);
    expect(answer(s, id, { text: "q0: 中文\nq1: README.md, CHANGELOG.md" }).ok).toBe(true);
    expect(respondOf(s).response).toEqual({ kind: "answer", text: "q0: 中文\nq1: README.md, CHANGELOG.md", answers: { q0: "中文", q1: "README.md, CHANGELOG.md" } });
    expect(s.get("requests", id)).toMatchObject({ status: "answered", response: { text: "q0: 中文\nq1: README.md, CHANGELOG.md", answers: { q0: "中文", q1: "README.md, CHANGELOG.md" } } });
  });

  it("有问题没回答、编号不对：拒绝（bad_request），写明哪个没答和格式，请求不动，Dot 能重答", () => {
    const { s, agentId } = started();
    const id = ask(s, agentId, codexQuestion("req:codex:q:1:2", [Q_LANG, Q_FILES]));
    const r = answer(s, id, { text: "中文" }) as { ok: false; code: string; message: string };
    expect(r).toMatchObject({ ok: false, code: "bad_request" });
    expect(r.message).toContain(`没有回答 q0（${Q_LANG}）、q1（${Q_FILES}）`);
    expect(r.message).toContain("一共 2 个问题，按顺序编号 q0～q1");
    expect(r.message).toContain("q0: 第 1 个问题的回答\nq1: 第 2 个问题的回答");
    const bad = answer(s, id, { text: "q0: 中文\nq1: README.md\nq2: 多的" }) as { ok: false; message: string };
    expect(bad.message).toContain("编号 q2 不对");
    expect(s.get("requests", id).status).toBe("pending");
    expect(s.pending("agent.respond")).toHaveLength(0);
    expect(answer(s, id, { text: "q1: README.md\nq0: 中文" }).ok).toBe(true);
    expect(respondOf(s).response.answers).toEqual({ q0: "中文", q1: "README.md" });
  });

  it("网页按问题给的 answers：直接用，存档的 text 拼成一行一个；缺了、多了的拒绝；审批不收 answers", () => {
    const { s, agentId } = started();
    const id = ask(s, agentId, claudeQuestion("req:claude:q:1:3", [Q_LANG, Q_FILES]));
    const user = (body: Record<string, unknown>) => s.try("user", { type: "request.respond", payload: { requestId: id, by: "user", ...body } } as CommandBodyInput);
    expect(user({ answers: { q0: "中文" } })).toMatchObject({ ok: false, code: "bad_request", message: expect.stringContaining(`还没有回答 q1（${Q_FILES}）`) });
    expect(user({ answers: { q0: "中文", q1: "README.md", q2: "x" } })).toMatchObject({ ok: false, code: "bad_request", message: expect.stringContaining("只有 2 个问题，没有 q2") });
    expect(user({ answers: { q0: " 中文 ", q1: "README.md, CHANGELOG.md" } }).ok).toBe(true);
    expect(respondOf(s).response).toEqual({ kind: "answer", text: "q0: 中文\nq1: README.md, CHANGELOG.md", answers: { q0: "中文", q1: "README.md, CHANGELOG.md" } });
    const appr = question("req:codex:a:1:4", { kind: "agent_approval", options: [{ id: "approve", label: "批准" }] });
    ask(s, agentId, appr);
    expect(s.try("user", { type: "request.respond", payload: { requestId: appr.id, by: "user", optionId: "approve", answers: { q0: "x" } } } as CommandBodyInput)).toMatchObject({
      ok: false,
      code: "bad_request",
    });
  });

  it("只有一个问题的照旧：整段文字原样回，不带 answers，不要求编号", () => {
    const { s, agentId } = started();
    const id = ask(s, agentId, claudeQuestion("req:claude:q:1:5", [Q_LANG]));
    expect(answer(s, id, { text: "英文" }).ok).toBe(true);
    expect(respondOf(s).response).toEqual({ kind: "answer", text: "英文" });
  });

  it("用新消息回答（回调已失效）的照旧整段发过去，不要求编号", () => {
    const { s, agentId } = started();
    const req = codexQuestion("req:codex:q:1:6", [Q_LANG, Q_FILES]);
    const id = ask(s, agentId, req);
    // Agent 那边不再等了：有完整问题文本的提问改为"用新消息回答"（D-155）。
    ask(s, agentId, { ...req, status: "expired" });
    expect(s.get("requests", id).responseCapability).toBe("message");
    expect(answer(s, id, { text: "都用中文，只整理 README" }).ok).toBe(true);
    expect(s.pending("agent.respond")).toHaveLength(0);
    expect(s.get("requests", id).response).toEqual({ optionId: null, text: "都用中文，只整理 README" });
  });
});
