// SPDX-License-Identifier: GPL-3.0-or-later
// Dot 的模型配置 → pi-ai 的模型和密钥（3.1）。
import type { Model } from "@earendil-works/pi-ai";
import type { ModelRef, Settings } from "@opendots/contracts";
import type { SecretVault } from "../types.ts";

export interface ResolveModelDeps {
  vault: Pick<SecretVault, "reveal">;
  settings: () => Settings;
}

/**
 * 内置目录里找模型；找不到、但给了 baseUrl 的，当成 OpenAI 兼容接口（比如本机的 Ollama）。
 * 密钥：模型配置里的密钥名 → 供应商配置里的密钥名 → 不给（pi-ai 自己读供应商默认的环境变量）。
 */
export async function resolveDotModel(ref: ModelRef, deps: ResolveModelDeps): Promise<{ model: Model<any>; apiKey?: string }> {
  const all = await import("@earendil-works/pi-ai/providers/all");
  const provider = deps.settings().providers.find((p) => p.provider === ref.provider) ?? null;
  const baseUrl = ref.baseUrl ?? provider?.baseUrl ?? null;
  let model: Model<any> | undefined;
  try {
    model = (all.getBuiltinModel as (p: string, id: string) => Model<any> | undefined)(ref.provider, ref.modelId);
  } catch {
    model = undefined;
  }
  if (!model) {
    if (!baseUrl) throw new Error(`找不到模型 ${ref.provider}/${ref.modelId}，自定义模型需要给 baseUrl`);
    model = {
      id: ref.modelId,
      name: ref.modelId,
      api: "openai-completions",
      provider: ref.provider,
      baseUrl,
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: ref.contextWindow ?? 128_000,
      maxTokens: 16_384,
    } as unknown as Model<any>;
  } else if (baseUrl) {
    model = { ...model, baseUrl };
  }
  if (ref.contextWindow) model = { ...model, contextWindow: ref.contextWindow };
  // 供应商条目里填了单价（m5-spec 6.1）：优先用它，API Dot 每一轮、信息搜集的 measured 花费都按它算。
  // pi-ai 的单价里没有 1 小时缓存写入这一项，cacheWrite1hPerM 在这里用不上。
  const price = provider?.price ?? null;
  if (price) model = { ...model, cost: { input: price.inputPerM, output: price.outputPerM, cacheRead: price.cacheReadPerM, cacheWrite: price.cacheWritePerM } };
  const secretName = ref.apiKeySecret ?? provider?.apiKeySecret ?? null;
  if (!secretName) return { model };
  const apiKey = deps.vault.reveal(secretName);
  if (apiKey === null) throw new Error(`密钥 ${secretName} 不存在`);
  return { model, apiKey };
}
