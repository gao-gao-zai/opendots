// SPDX-License-Identifier: GPL-3.0-or-later
// review: delivered{handle} arriving before deliver() resolves (Codex item/completed userMessage read before the turn/start RPC response)
import { expect, test } from "vitest";
import type { DotBrainDeliverHandle, DotBrainDeliverMode, DotBrainOpenInput } from "@opendots/contracts";
import { FakeBrainDriver, type FakeBrainSession } from "../testing/fake-brain.ts";
import { setup, usage } from "./review-a-env.ts";

class EarlyConfirmDriver extends FakeBrainDriver {
  override async open(input: DotBrainOpenInput) {
    const r = await super.open(input);
    const s = r.session as FakeBrainSession;
    const orig = s.deliver.bind(s);
    s.deliver = async (text: string, mode: DotBrainDeliverMode): Promise<DotBrainDeliverHandle> => {
      const h = await orig(text, mode);
      if (h.rejected) return h;
      await new Promise((res) => setTimeout(res, 0));
      s.emit({ type: "turn.started" });
      s.emit({ type: "delivered", handle: h.handle });
      await new Promise((res) => setTimeout(res, 5));
      return h;
    };
    return r;
  }
}

test("delivered before the RPC response: the batch is recorded once and not sent into the model again", async () => {
  const driver = new EarlyConfirmDriver("codex");
  const env = await setup({ driver });
  const id = env.send("hello");
  await env.settle();
  const s = driver.session;
  expect(s.accepted()).toHaveLength(1);
  s.emit({ type: "item", item: { kind: "assistant_text", nativeId: "a1", text: "hi", tool: null, data: null } });
  s.emit(usage(1000));
  s.emit({ type: "turn.ended", status: "completed", errorKind: null, message: null });
  await env.settle();
  await env.settle();
  const withId = s.accepted().filter((d) => d.text.includes(`delivery=${id}`));
  expect({ status: env.delivery(id).status, sentIntoModel: withId.length }).toEqual({ status: "delivered", sentIntoModel: 1 });
  await env.rt.stop();
});
