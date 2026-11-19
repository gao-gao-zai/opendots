// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import type { AgentTurn } from "@opendots/contracts";
import { groupByTurn } from "./timeline.ts";
import { item } from "../test/fixtures.ts";

function turn(id: string, ordinal: number): AgentTurn {
  return {
    id,
    agentId: "ag_1",
    ordinal,
    kind: "message",
    status: "completed",
    nativeTurnId: null,
    input: "",
    answerRequestIds: [],
    checkpointCommit: null,
    checkpointError: null,
    report: null,
    reportFile: null,
    scope: null,
    checkRunId: null,
    endKind: "normal",
    failure: null,
    lastAgentMessage: null,
    startedAt: "2026-11-15T10:00:00Z",
    completedAt: null,
    toolCalls: 0,
    repeat: null,
    dotId: null,
    workOrderId: null,
    spend: null,
  };
}

describe("groupByTurn", () => {
  it("按轮次分组排序，不认识的轮次放进最前面那组", () => {
    const groups = groupByTurn(
      [turn("agt_2", 1), turn("agt_1", 0)],
      [
        item({ id: "c", ordinal: 3, turnId: "agt_2" }),
        item({ id: "a", ordinal: 1, turnId: "agt_1" }),
        item({ id: "x", ordinal: 2, turnId: "agt_9" }),
        item({ id: "b", ordinal: 0, turnId: "agt_1" }),
      ],
    );
    expect(groups.map((g) => [g.turn?.id ?? null, g.index, g.items.map((i) => i.id)])).toEqual([
      [null, 0, ["x"]],
      ["agt_1", 1, ["b", "a"]],
      ["agt_2", 2, ["c"]],
    ]);
  });
});
