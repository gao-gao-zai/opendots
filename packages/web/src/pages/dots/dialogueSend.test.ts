// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { dialogueSendMode, dialogueUsageHint } from "./dialogueSend.ts";
import type { DialogueItem, DialoguePage } from "./dialogue.ts";

const plain = { reference: false, reviewContext: false, followUp: false };
const answer: DialogueItem = { id: "answer", text: "前一个问题", answer: "已显示的回答", state: "answered", createdAt: 1, updatedAt: 2 };
function page(brain: "api" | "codex" | "claude" = "api"): DialoguePage {
  return { items: [], model: { available: true, revision: "current-model", brain, confirmationRequired: false } };
}

describe("current Dot brain send capability", () => {
  it.each(["api", "codex", "claude"] as const)("directly sends text through the %s brain capability", brain => {
    const current = page(brain);
    expect(dialogueSendMode(current.model, current, plain)).toBe("direct");
    expect(dialogueUsageHint(current.model, "api")).toContain({ api: "API", codex: "Codex", claude: "Claude" }[brain]);
  });
  it("does not silently attach historical answers or one available experience project", () => {
    const current = { ...page(), items: [answer], experienceProjects: [{ id: "project", name: "唯一项目" }] };
    expect(dialogueSendMode(current.model, current, plain)).toBe("direct");
  });
  it("keeps an explicit review for material, references, and deliberate context selection", () => {
    const current = page();
    expect(dialogueSendMode(current.model, current, { ...plain, reference: true })).toBe("review");
    expect(dialogueSendMode(current.model, current, { ...plain, reviewContext: true })).toBe("review");
    expect(dialogueSendMode(current.model, { ...current, items: [answer] }, { ...plain, followUp: true })).toBe("review");
    expect(dialogueSendMode(current.model, current, { ...plain, followUp: true })).toBe("direct");
  });
  it("does not use a failed, pending or referenced answer as implicit follow-up context", () => {
    const current = { ...page(), items: [{ ...answer, state: "answering" as const }, { ...answer, id: "ref", reference: { kind: "reply" as const, id: "other" } }] };
    expect(dialogueSendMode(current.model, current, { ...plain, followUp: true })).toBe("direct");
  });
  it("retains confirmation for old servers and explicit confirmationRequired true", () => {
    const current = page();
    expect(dialogueSendMode(current.model, { ...current, model: { ...current.model, confirmationRequired: true } }, plain)).toBe("review");
    expect(dialogueSendMode(current.model, { ...current, model: { available: true, revision: current.model.revision, brain: "api" } }, plain)).toBe("review");
    expect(dialogueUsageHint(undefined, "codex")).toContain("Codex");
  });
  it("stops after a model or brain change and preserves an unavailable capability", () => {
    const current = page();
    expect(dialogueSendMode({ ...current.model, revision: "old" }, current, plain)).toBe("changed");
    expect(dialogueSendMode({ ...current.model, brain: "claude" }, current, plain)).toBe("changed");
    expect(dialogueSendMode(current.model, { ...current, model: { ...current.model, available: false, reason: "额度不可用" } }, plain)).toBe("unavailable");
    expect(dialogueSendMode(current.model, { ...current, model: { ...current.model, revision: "" } }, plain)).toBe("unavailable");
  });
});
