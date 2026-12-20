// SPDX-License-Identifier: GPL-3.0-or-later
import { symlinkSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { createEffectHandlers, type EffectRegistryDeps } from "../effects/registry.ts";
import { resolvePaths } from "../runtime/basics.ts";
import { fx } from "../store/fixtures.ts";
import { commitAll, initRepo, makeTestEnv, rawGit, write } from "./test-helpers.ts";

it("T05 已有目录没有登记分支时，起点、合并和执行前复核都按实际签出目录判断归属", async () => {
  const env = makeTestEnv();
  try {
    const root = initRepo(env);
    const checkout = path.join(env.dir, "private");
    rawGit(env, root, ["worktree", "add", "-b", "topic", checkout, "main"]);
    const before = rawGit(env, checkout, ["rev-parse", "HEAD"]);
    write(root, "add.txt", "new");
    const head = commitAll(env, root, "move main");
    const alias = path.join(env.dir, "alias");
    symlinkSync(checkout, alias, process.platform === "win32" ? "junction" : "dir");
    const orders = ["wo_a", "wo_b"].map(id => fx.workOrder({ id, status: "working" }));
    const owned = fx.workspace({ path: alias, kind: "existing_dir", workOrderId: "wo_b", branch: null });
    const next = fx.workspace({ id: "ws_new", kind: "worktree", status: "creating", path: "pending:ws_new",
      branch: null, baseRef: "topic", workOrderId: "wo_a" });
    const merge = fx.merge({ workOrderId: "wo_a", status: "preparing", sourceBranch: "main", targetBranch: "topic" });
    const rows: Record<string, { id: string }[]> = {
      workOrders: orders, projects: [fx.project({ rootPath: root })], workspaces: [owned, next], merges: [merge],
    };
    const handlers = createEffectHandlers({
      store: {
        get: (c: string, id: string) => rows[c]?.find(row => row.id === id) ?? null,
        find: (c: string, where: Record<string, unknown>) => (rows[c] ?? []).filter(row =>
          Object.entries(where).every(([k, value]) => Reflect.get(row, k) === value)),
      },
      paths: resolvePaths(env.dir, path.join(env.dir, "key")),
      supervisor: { handlers: () => ({}) }, dots: {}, processes: {}, sandbox: () => ({}),
      gitFor: () => env.git, hostFor: () => env.git.host,
    } as unknown as EffectRegistryDeps);
    const ctx = { attempt: 1, signal: new AbortController().signal };
    const create = () => handlers["workspace.create_worktree"]({ body: { payload: { workspaceId: next.id } } } as never, ctx);
    const action = { body: { payload: { mergeId: merge.id } }, attemptCount: 1 } as never;
    const prepare = () => handlers["merge.prepare"](action, ctx);
    const denied = /签出目录与当前任务单不匹配/;
    await expect(create()).rejects.toThrow(denied);
    await expect(prepare()).rejects.toThrow(denied);
    Object.assign(merge, { sourceBranch: "topic", targetBranch: "main", workOrderId: null });
    await expect(prepare()).rejects.toThrow(denied);
    Object.assign(merge, { sourceBranch: "main", targetBranch: "topic", workOrderId: "wo_a",
      status: "checking", oldTarget: before.trim(), mergeCommit: head, checkedOutAt: checkout });
    await expect(handlers["merge.check"](action, ctx)).rejects.toThrow(denied);
    merge.status = "applying";
    await expect(handlers["merge.apply"](action, ctx)).rejects.toThrow(denied);
    expect(rawGit(env, checkout, ["rev-parse", "HEAD"])).toBe(before);
    // The original owner can use the same branch. Moving the checkout away also frees topic for A.
    merge.status = "preparing";
    merge.workOrderId = "wo_b";
    await expect(prepare()).resolves.toMatchObject({ conflicted: false });
    rawGit(env, checkout, ["checkout", "-b", "moved"]);
    await expect(create()).resolves.toMatchObject({ headCommit: before.trim() });
    next.baseRef = "moved";
    await expect(create()).rejects.toThrow(denied);
  } finally { env.cleanup(); }
});
