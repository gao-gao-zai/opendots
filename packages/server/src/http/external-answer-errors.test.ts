// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { HttpError } from "./errors.ts";
import { ExternalAnswerError, externalAnswerError } from "./external-answer-errors.ts";

it.each(["startup", "config", "features", "check", "catalog", "thread", "sandbox", "mcp", "account", "send", "response", "cleanup"])(
  "maps %s to fixed local text without forwarding messages or metadata", stage => {
    const error = Object.assign(new Error("PRIVATE_KEY=secret account@example.invalid"), {
      answerStage: stage, metadata: { account: "private" }, cause: new Error("private cause"),
    });
    const safe = externalAnswerError(error);
    expect(safe).toBeInstanceOf(ExternalAnswerError);
    expect(safe.answerFailureReason).toBe(stage);
    expect(safe.details).toBeUndefined();
    expect(JSON.stringify(safe)).not.toMatch(/PRIVATE_KEY|secret|account@|metadata|private cause/);
    expect(safe.message).not.toMatch(/PRIVATE_KEY|secret|account@/);
  });

it("requires an Error and a known stage; arbitrary fields never become public text", () => {
  for (const error of [Object.assign(new Error("private"), { answerStage: "private-stage" }), { answerStage: "config", message: "private" }, null])
    expect(externalAnswerError(error).answerFailureReason).toBe("unknown");
  expect(externalAnswerError(new HttpError("forbidden", "private")).answerFailureReason).toBe("authorization");
  expect(externalAnswerError(new HttpError("conflict", "private")).answerFailureReason).toBe("state");
  expect(externalAnswerError(new HttpError("maintenance", "private")).answerFailureReason).toBe("cancelled");
});

it("describes unverified features without exposing the enabled feature names", () => {
  const safe = externalAnswerError(Object.assign(new Error("fast_mode private config"), { answerStage: "features" }));
  expect(safe.message).toBe("Codex 有尚未核对的选项，请检查启用的特性和版本，本次未发送。");
  expect(safe.message).not.toContain("fast_mode");
});
