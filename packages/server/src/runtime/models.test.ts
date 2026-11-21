// SPDX-License-Identifier: GPL-3.0-or-later
// 供应商条目里填的单价（m5-spec 6.1）：API Dot、信息搜集用的模型按它算 measured 花费。用 pi-ai 内置目录，不联网。
import { describe, expect, it } from "vitest";
import { Settings } from "@opendots/contracts";
import { resolveDotModel } from "./models.ts";

const vault = { reveal: () => null };

function settingsWith(providers: unknown[]): () => Settings {
  const s = Settings.parse({ providers });
  return () => s;
}

describe("resolveDotModel 的单价（m5-spec 6.1）", () => {
  it("供应商条目填了单价：模型的 cost 换成它；没填的照目录", async () => {
    const plain = await resolveDotModel({ provider: "anthropic", modelId: "claude-opus-5-5" } as never, { vault, settings: settingsWith([]) });
    expect(plain.model.cost.input).toBe(4);
    const price = { inputPerM: 1, outputPerM: 5, cacheReadPerM: 0.1, cacheWritePerM: 1.25 };
    const priced = await resolveDotModel({ provider: "anthropic", modelId: "claude-opus-5-5" } as never, {
      vault,
      settings: settingsWith([{ provider: "anthropic", label: "Anthropic", price }]),
    });
    expect(priced.model.cost).toEqual({ input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 });
    // 自定义模型（目录里没有，按 OpenAI 兼容接口）也用条目的单价。
    const custom = await resolveDotModel({ provider: "my-gateway", modelId: "local-x", baseUrl: "http://127.0.0.1:9/v1" } as never, {
      vault,
      settings: settingsWith([{ provider: "my-gateway", label: "我的网关", price }]),
    });
    expect(custom.model.cost).toEqual({ input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 });
  });
});
