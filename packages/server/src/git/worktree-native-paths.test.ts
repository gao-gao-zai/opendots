// SPDX-License-Identifier: GPL-3.0-or-later
import path from "node:path";
import { expect, it } from "vitest";
import type { GitRepo } from "./git.ts";
import { listWorktrees } from "./worktree.ts";

it("worktree paths use the executing host's separators, including remote POSIX hosts", async () => {
  for (const [pathApi, raw, expected] of [
    [path.win32, "C:/project/worktrees/one", "C:\\project\\worktrees\\one"],
    [path.posix, "/home/alice/worktrees/one", "/home/alice/worktrees/one"],
  ] as const) {
    const repo = {
      git: { host: { pathApi } },
      out: async () => `worktree ${raw}\0HEAD abc\0branch refs/heads/main\0\0`,
    } as unknown as GitRepo;
    expect(await listWorktrees(repo)).toMatchObject([{ path: expected, branch: "refs/heads/main" }]);
  }
});
