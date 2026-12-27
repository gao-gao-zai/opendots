// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { dot } from "../../test/fixtures.ts";
import { workOrder } from "../../test/m2-f-fixtures.ts";
import { ssr } from "../../test/ssr.ts";
import { CoordinationWorkspace, nextCoordinationRequest } from "./CoordinationWorkspace.tsx";
import { RetainedCoordinationDraft, remainingCoordinationText } from "./CoordinationDraft.tsx";

const origin = { dotId: "chief", sessionId: "session" };
const chief = dot({ id: "chief", role: "chief", currentSessionId: "session", contextGeneration: 1 });
const order = workOrder({ id: "a", managed: { goalId: "g", goalTitle: "原目标", revision: 2, members: ["a"],
  dependsOn: [], scope: { kind: "materials" }, paused: false, history: [], criteria: [{ id: "c", title: "依据", status: "pending" }],
  coordination: { origin, coordinatorId: "chief", consents: [] } } });
const d = { dots: [chief], projects: [], machines: [], runtimes: [], workspaces: [] };

it("C75 directly seeds remaining edits into a fresh request at the current vector, without old receipt authority", () => {
  const text = remainingCoordinationText({ result: "private response", basis: "a".repeat(64), draft: { kind: "extend", additions: [
    { title: "采用项", description: "已办", criteria: ["已办"] },
    { title: "剩余项", description: "原要求", criteria: ["原验收"] },
  ] } }, 0, new Map([[1, { title: "最近编辑", description: "禁止发布", criteria: ["保留出处"] }]]))!;
  const next = nextCoordinationRequest("g", origin, 1, [order], text)!;
  expect(next.prompt).toBe(text);
  expect(next.revisions).toEqual([{ workOrderId: "a", revision: 2 }]);
  expect(next.commandId).not.toBe(nextCoordinationRequest("g", origin, 1, [order], text)!.commandId);
  expect(next).not.toHaveProperty("basis");
  expect(next).not.toHaveProperty("confirmed");
  expect(text).not.toContain("采用项");
  expect(text).toContain("最近编辑");
  expect(text).not.toContain("private response");
});

it("C75 incomplete, foreign, paused or source-changed goals cannot seed a next round", () => {
  expect(nextCoordinationRequest("g", origin, 1, [], "核对")).toBeNull();
  expect(nextCoordinationRequest("other", origin, 1, [order], "核对")).toBeNull();
  expect(nextCoordinationRequest("g", { ...origin, dotId: "replacement" }, 1, [order], "核对")).toBeNull();
  expect(nextCoordinationRequest("g", origin, 1, [order], "x".repeat(6001))).toBeNull();
  expect(nextCoordinationRequest("g", origin, 1, [{ ...order, managed: { ...order.managed!, paused: true } }], "核对")).toBeNull();
  expect(nextCoordinationRequest("g", origin, 1, [{ ...order, managed: { ...order.managed!, members: ["a", "missing"] } }], "核对")).toBeNull();
});

it("C75 production workspace exposes encrypted recovery, current-input review and explicit request; render performs no adoption", () => {
  const html = ssr()(<CoordinationWorkspace goalId="g" origin={origin} generation={1} orders={[order]} d={d}
    initialPrompt="核对剩余项" disconnected={false} done={() => { throw Error("no action during render"); }} />);
  for (const part of ["恢复本目标协调草稿", "下一轮协调输入", "确认请求总 Dot 一次", "采用票据", "最长七天", "可能再次计费"])
    expect(html).toContain(part);
  const retained = ssr()(<RetainedCoordinationDraft text="剩余建议" resumable />);
  expect(retained).toContain("无需复制");
  expect(retained).toContain("原采用票据和批准不能恢复");
  for (const props of [{ disconnected: true }, { d: { ...d, dots: [{ ...chief, currentSessionId: "new-session" }] } }]) {
    const blocked = ssr()(<CoordinationWorkspace goalId="g" origin={origin} generation={1} orders={[order]} d={d}
      initialPrompt="核对" disconnected={false} done={() => {}} {...props} />);
    expect(blocked).toContain("不能展示或续用原建议");
    expect(blocked).not.toContain("下一轮协调输入");
  }
});
