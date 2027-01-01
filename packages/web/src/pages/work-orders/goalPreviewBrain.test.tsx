// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import type { Dot } from "@opendots/contracts";
import { qk } from "../../api/keys.ts";
import { dot } from "../../test/fixtures.ts";
import { emptyPage, ssr } from "../../test/ssr.ts";
import { GoalEditor } from "./GoalButton.tsx";

describe("full task planner uses the configured chief brain", () => {
  it.each(["api", "codex", "claude"] as const)("keeps the division-of-work entry for a %s chief", kind => {
    const chief = dot({ role: "chief", brain: kind === "api" ? { kind } : {
      kind, runtimeId: "synthetic-runtime", model: null, effort: null, contextWindow: null, readOnlyCommandsAck: false,
    } } satisfies Partial<Dot>);
    const html = ssr(qc => {
      qc.setQueryData(qk.dots(), { items: [chief], nextCursor: null });
      for (const key of [qk.projects(), qk.workspaces(), qk.machines(), qk.runtimes()]) qc.setQueryData(key, emptyPage);
    })(<GoalEditor owner="" scope={null} request="帮我给项目加一个登录页" close={() => {}} />);
    expect(html).toContain("请总 Dot 建议分工");
    expect(html).toContain("帮我给项目加一个登录页");
    expect(html).not.toContain("总 Dot 的 API 模型");
  });
});
