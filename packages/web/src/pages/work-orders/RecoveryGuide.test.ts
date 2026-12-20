// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import type { AgentTurn, CheckRun } from "@opendots/contracts";
import { recoverySteps } from "./RecoveryGuide.tsx";

it("按证据分别提示中断、费用与检查失败，已通过的检查不提示重跑", () => {
  const turn = { status: "interrupted", checkpointError: "lost" } as AgentTurn;
  const run = { status: "timed_out" } as CheckRun;
  expect(recoverySteps({ turn, run }, 2).join(" ")).toMatch(/勿重发.*越界.*2 轮费用.*复验/);
  expect(recoverySteps({ turn: undefined, run: { status: "passed" } as CheckRun }, 0)).toEqual([]);
});
