// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { AgentRuntime } from "@opendots/contracts";
import { choosePrice, loadCatalog } from "./pricing.ts";

const NOW = "2026-11-18T00:00:00.000Z";
function acp(upstreamUrl: string): AgentRuntime {
  return AgentRuntime.parse({
    id: "rt:acp:custom", kind: "acp", name: "custom", source: "local", enabled: true, accountId: "acc:x",
    modelApi: { upstreamUrl, secretName: "k", useProxy: true },
    status: { state: "ready" }, createdAt: NOW, updatedAt: NOW,
  });
}

it("all() of real catalog non-empty", async () => {
  const cat = await loadCatalog();
  expect(cat).not.toBeNull();
  expect(cat!.get("deepseek", "deepseek-v4-pro")?.cost?.input).toBeGreaterThan(0);
  expect(cat!.all().length).toBeGreaterThan(0);
});

it("gateway deepseek-v4-pro unique by name", async () => {
  const cat = await loadCatalog();
  expect(choosePrice(acp("https://llm-gateway.example.com/anthropic"), "deepseek-v4-pro", cat)?.ref).toBe("catalog:deepseek/deepseek-v4-pro");
});

it("moonshot kimi-k3", async () => {
  const cat = await loadCatalog();
  expect(cat!.get("moonshotai", "kimi-k3")?.cost?.input).toBe(3);
  expect(choosePrice(acp("https://api.moonshot.cn/anthropic"), "kimi-k3", cat)).not.toBeNull();
});

// 下面几条是修好后补的核对（真实目录）：z.ai、Kimi 编程版的上游；目录里单价是 0 的（订阅套餐、没填的）不当单价用。
it("api.z.ai 上的 glm-5.3、api.kimi.com 上的 k3 查得到", async () => {
  const cat = await loadCatalog();
  expect(choosePrice(acp("https://api.z.ai/api/anthropic"), "glm-5.3", cat)?.ref).toBe("catalog:zai/glm-5.3");
  expect(choosePrice(acp("https://open.bigmodel.cn/api/anthropic"), "glm-5.3", cat)?.ref).toBe("catalog:zai-coding-cn/glm-5.3");
  expect(choosePrice(acp("https://api.kimi.com/coding"), "k3", cat)?.ref).toBe("catalog:kimi-coding/k3");
  expect(choosePrice(acp("https://api.moonshot.ai/anthropic"), "kimi-k3", cat)?.ref).toBe("catalog:moonshotai/kimi-k3");
});

it("单价是 0 的目录项不用：只在套餐里有 0 价的模型算单价未知", async () => {
  const cat = await loadCatalog();
  expect(cat!.get("zai", "glm-5.2-highspeed")?.cost?.input).toBe(0);
  expect(choosePrice(acp("https://api.z.ai/api/anthropic"), "glm-5.2-highspeed", cat)).toBeNull();
  // 网关上的 deepseek-v4-pro：套餐里的 0 价不会被选上。
  expect(choosePrice(acp("https://llm-gateway.example.com/anthropic"), "deepseek-v4-pro", cat)?.price.inputPerM).toBeGreaterThan(0);
});
