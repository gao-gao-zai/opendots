// SPDX-License-Identifier: GPL-3.0-or-later
import { defineConfig } from "vitest/config";
import root from "./vitest.config.ts";

// Keep the root HOME and process isolation. CI has no model credentials or native agent CLIs.
export default defineConfig({
  test: {
    ...root.test,
    maxWorkers: 2,
    include: [
      "scripts/package/**/*.test.ts",
      "packages/contracts/test/**/*.test.ts",
      "packages/core/{src,test}/**/*.test.ts",
      "packages/adapter-{acp,antigravity,claude,codex}/{src,test}/**/*.test.ts",
      "packages/server/src/{approval-review,bus,db,dot,http,memory,secrets,store}/**/*.test.ts",
      "packages/server/src/remote/install-hints.test.ts",
      "packages/server/src/{console,managed-context,messaging}/**/*.test.ts",
      "packages/server/src/{agent-guide,config-changes}/**/*.test.ts",
      "packages/server/src/mcp/report-server.test.ts",
      "packages/server/src/git/merge.test.ts",
      "packages/testkit/test/managed*.test.ts",
      "packages/testkit/test/reported-spend-restart.test.ts",
      "packages/testkit/test/goals.test.ts",
      "packages/testkit/test/s05-approval-inbox.test.ts",
      "packages/testkit/test/s33-codex-probe-status.test.ts",
      "packages/testkit/test/s40-work-order-lifecycle.test.ts",
      "packages/testkit/test/s61-upgrade-from-m1.test.ts",
      "packages/testkit/test/s87-migration-006.test.ts",
      "packages/testkit/test/s104-legacy-events-codex.test.ts",
      "packages/testkit/test/s68-memory-write-cycle.test.ts",
      "packages/testkit/test/s86-purge-leak-memory.test.ts",
      "packages/testkit/test/s130-api-token-claim.test.ts",
      "packages/testkit/test/s140-budget-monthly-restart.test.ts",
      "packages/testkit/test/s169-host-agent.test.ts",
      "packages/testkit/test/s170-skills-workflow.test.ts",
    ],
  },
});
