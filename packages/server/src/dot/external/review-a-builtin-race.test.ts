// SPDX-License-Identifier: GPL-3.0-or-later
// review: builtin_tool seen at item start -> interrupt + pause; a parallel MCP call of the same sampling arriving right after
import { expect, test } from "vitest";
import { ids } from "@opendots/contracts";
import { rpcIdHash } from "../../mcp/dot-server.ts";
import { setup } from "./review-a-env.ts";

test("after the runtime has seen a builtin_tool item, a mutating MCP call from the same sampling must not execute", async () => {
  const env = await setup();
  env.send("one");
  await env.settle();
  const s = env.driver.session;
  s.emit({ type: "turn.started" });
  s.confirm();
  await env.settle();
  const b = env.issued[0]!;
  // Codex runs the tool calls of one response in parallel: item/started commandExecution and the opendots MCP call arrive together.
  s.emit({ type: "item", item: { kind: "builtin_tool", nativeId: "x1", text: null, tool: "commandExecution", data: null } });
  expect(s.calls).toContain("interrupt");
  const out = await env.rt.mcpCall(b, "ask_user", { question: "merge?", options: ["yes", "no"] }, ids.dotMcpCommand(b.sessionId, b.generation, 1, rpcIdHash(7)));
  await env.settle();
  expect(env.host.store.get("dots", env.dotId)).toMatchObject({ status: "paused", pauseReason: "builtin_tool" });
  expect({ isError: out.isError, requestsCreated: env.host.store.find("requests", { dotId: env.dotId }).length }).toEqual({ isError: true, requestsCreated: 0 });
  await env.rt.stop();
});
