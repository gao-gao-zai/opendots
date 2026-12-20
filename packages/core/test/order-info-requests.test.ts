// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { accept, createOrder, openOrder, setupA, update } from "./m2-a-helpers.ts";
import { infoSetup, infoStart, mutate, task, tryStart } from "./m2-d-helpers.ts";

it("T05 本地搜集逐一检查工作区归属，不能通过去重键跨单取回编号", () => {
  const { s, dotId, projectId, rootWs } = infoSetup();
  const a = openOrder(s, dotId), b = openOrder(s, dotId);
  const { workspaceId } = s.run("dot", { type: "workspace.request", payload: {
    dotId, projectId, kind: "worktree", workOrderId: b,
  } }).result as { workspaceId: string };
  s.succeed(s.one("workspace.create_worktree"), { path: "/private/b", branch: "opendots/b", headCommit: "base1" });
  const query = { mode: "local", workspaceIds: [rootWs, workspaceId], dedupeKey: "local-key" };
  const before = s.state.log.length;
  for (const workOrderId of [a, null, "wo_unknown"]) {
    const denial = tryStart(s, dotId, { ...query, workOrderId });
    expect(denial).toMatchObject({ ok: false, code: "forbidden" });
    expect(JSON.stringify(denial)).not.toContain("/private/b");
  }
  expect(s.state.log).toHaveLength(before);
  expect(s.state.find("infoTasks", {})).toEqual([]);
  expect(s.pending("info.run")).toEqual([]);
  const valid = { ...query, workOrderId: b };
  const first = infoStart(s, dotId, valid);
  expect(task(s, first.infoTaskId).scope.roots).toContain("/private/b");
  expect(infoStart(s, dotId, valid)).toMatchObject({ infoTaskId: first.infoTaskId, deduplicated: true });
  for (const workOrderId of [a, b, null]) {
    expect(tryStart(s, dotId, { ...query, workspaceIds: [rootWs], workOrderId }))
      .toMatchObject({ ok: false, code: "conflict" });
  }
  mutate(s, d => d.update("workspaces", workspaceId, { workOrderId: a }));
  expect(tryStart(s, dotId, valid)).toMatchObject({ ok: false, code: "forbidden" });
  expect(s.state.find("infoTasks", {})).toHaveLength(1);
});

it.each(["rejected", "canceled"] as const)("T23 %s 只撤回本单目录申请，升级前遗留的旧批准也不能登记工作区", status => {
  const { s, chief, spec: dotId, projectId } = setupA();
  const old = createOrder(s, chief, dotId);
  accept(s, dotId, old);
  const other = openOrder(s, dotId);
  const ask = (workOrderId: string, path: string) => (s.run("dot", { type: "workspace.request", payload: {
    dotId, projectId, kind: "existing_dir", path, workOrderId,
  } }).result as { requestId: string }).requestId;
  const approve = (requestId: string) => s.try("user", { type: "request.respond", payload: {
    requestId, optionId: "approve", by: "user",
  } });
  const id = ask(old, "/private/old");
  const pending = s.get("requests", id);
  const valid = ask(other, "/private/other");
  if (status === "rejected") expect(update(s, dotId, old, { status, rejectReason: "需改派" }).ok).toBe(true);
  else s.run("user", { type: "work_order.cancel", payload: { workOrderId: old } });
  expect(s.get("requests", id)).toMatchObject({ status: "cancelled", resolvedAt: s.now });
  expect(approve(id).ok).toBe(false);
  expect(s.get("requests", valid).status).toBe("pending");
  expect(approve(valid).ok).toBe(true);
  expect(s.state.find("workspaces", { path: "/private/other" })).toMatchObject([{ workOrderId: other }]);
  mutate(s, d => d.put("requests", pending));
  const before = s.state.log.length;
  expect(approve(id)).toMatchObject({ ok: false, code: "forbidden" });
  expect(s.state.log).toHaveLength(before);
  expect(s.state.find("workspaces", { path: "/private/old" })).toEqual([]);
});

it.each([
  ["/private/b", "/private/b"],
  ["/private/b", "/private/./b/"],
  ["C:\\Repo\\B", "c:/repo/b/"],
  ["C:\\Repo\\B", "C:\\Repo\\B\\"],
])("T05 目录 %s 已登记给另一单，%s 不能复用或回传其工作区编号", (original, alias) => {
  const { s, spec: dotId, projectId } = setupA();
  const ask = (workOrderId: string, path: string) => (s.run("dot", { type: "workspace.request", payload: {
    dotId, projectId, kind: "existing_dir", path, workOrderId,
  } }).result as { requestId: string }).requestId;
  const a = ask(openOrder(s, dotId), alias);
  const b = ask(openOrder(s, dotId), original);
  s.run("user", { type: "request.respond", payload: { requestId: b, optionId: "approve", by: "user" } });
  const before = s.state.log.length;
  expect(s.try("user", { type: "request.respond", payload: { requestId: a, optionId: "approve", by: "user" } }))
    .toMatchObject({ ok: false, code: "forbidden" });
  expect(s.state.log).toHaveLength(before);
  expect(s.get("requests", a).data).not.toHaveProperty("workspaceId");
});
