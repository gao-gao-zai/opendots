// SPDX-License-Identifier: GPL-3.0-or-later
// 代理读到的用量按单价算钱（m5-spec 6.1、6.2、6.8）：条目里填了单价（price）就用它，priceRef 是条目编号；
// 否则按 pi-ai 的模型目录（V37：目录里没有 1 小时缓存写入的单价，按输入单价的 2 倍算，和 Anthropic 的价目一致），
// priceRef 是 `catalog:<供应商>/<模型>`。都查不到时花费为 null（单价未知，不计入上限）。
// 只算钱，不求和：求和只在 core/cost.ts（不变量 17）。
import type { AgentRuntime, ModelPrice } from "@opendots/contracts";

/** 算钱要的 token 数。cacheWriteTokens 是 5 分钟缓存写入（不含 1 小时的）。 */
export interface TokenCounts {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheWrite1hTokens: number;
}

export interface PriceChoice {
  price: ModelPrice;
  /** 条目编号或 `catalog:<供应商>/<模型>`。 */
  ref: string;
}

/** 目录里的一个模型（pi-ai 的 Model 只取用得到的几项）。 */
interface CatalogModel {
  id: string;
  provider: string;
  cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
}

export interface ModelCatalog {
  get(provider: string, id: string): CatalogModel | null;
  all(): readonly CatalogModel[];
}

let catalog: ModelCatalog | null = null;
let loading: Promise<ModelCatalog | null> | null = null;

/** 加载 pi-ai 的模型目录（只加载一次）。加载不了的当没有目录：单价都未知。 */
export function loadCatalog(): Promise<ModelCatalog | null> {
  loading ??= import("@earendil-works/pi-ai/providers/all")
    .then((mod) => {
      const getOne = mod.getBuiltinModel as unknown as (p: string, id: string) => CatalogModel | undefined;
      // getAllBuiltinModels 要给供应商（不给是空数组，审查 C-PROXY-2）：整个目录按供应商一个个取。
      const getProviders = mod.getBuiltinProviders as unknown as () => string[];
      const getModels = mod.getBuiltinModels as unknown as (p: string) => CatalogModel[];
      const getAll = () => getProviders().flatMap((p) => getModels(p));
      let everything: CatalogModel[] | null = null;
      catalog = {
        get(provider, id) {
          try {
            return getOne(provider, id) ?? null;
          } catch {
            return null;
          }
        },
        all() {
          if (everything === null) {
            try {
              everything = getAll();
            } catch {
              everything = [];
            }
          }
          return everything;
        },
      };
      return catalog;
    })
    .catch(() => null);
  return loading;
}

/** 已经加载好的目录（没加载好为 null）。代理在 start() 里先加载，记用量时同步取。 */
export function loadedCatalog(): ModelCatalog | null {
  return catalog;
}

/** 上游地址（主机名里的字样）对应目录里的供应商。按顺序查，前面的优先。 */
const HOST_PROVIDERS: readonly [RegExp, readonly string[]][] = [
  [/anthropic/, ["anthropic"]],
  [/deepseek/, ["deepseek"]],
  [/openai/, ["openai"]],
  // 目录里叫 moonshotai（国内站 moonshotai-cn），不是 moonshot（审查 C-PROXY-2）。
  [/moonshot\.cn$/, ["moonshotai-cn", "moonshotai"]],
  [/moonshot/, ["moonshotai"]],
  [/(^|\.)kimi\.com$/, ["kimi-coding", "moonshotai"]],
  [/(^|\.)z\.ai$/, ["zai"]],
  [/bigmodel\.cn$/, ["zai-coding-cn", "zai"]],
];

/** 模型名的前缀对应的原厂（自建网关、转发服务上的同名模型按原厂的单价算）。 */
const FAMILY_PROVIDERS: readonly [RegExp, string][] = [
  [/^claude-/, "anthropic"],
  [/^deepseek-/, "deepseek"],
  [/^kimi-/, "moonshotai"],
  [/^glm-/, "zai"],
  [/^(gpt-|o\d|codex-)/, "openai"],
  [/^gemini-/, "google"],
  [/^grok-/, "xai"],
];

/** 按条目种类、上游地址、模型名猜供应商（目录里按供应商查）。 */
function providersOf(rt: AgentRuntime | null, names: readonly string[]): string[] {
  const out: string[] = [];
  if (rt?.kind === "claude") out.push("anthropic");
  if (rt?.kind === "antigravity") out.push("google", "anthropic");
  const url = rt?.modelApi?.upstreamUrl ?? "";
  let host = "";
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    host = "";
  }
  if (host !== "") for (const [re, ps] of HOST_PROVIDERS) if (re.test(host)) out.push(...ps);
  for (const n of names) for (const [re, p] of FAMILY_PROVIDERS) if (re.test(n.toLowerCase())) out.push(p);
  return [...new Set(out)];
}

/** 目录里的单价。没给、或者输入输出都是 0 的（订阅套餐里的、目录没填的）当作没有单价：按 0 算会让上限永远到不了。 */
function fromCatalog(m: CatalogModel): PriceChoice | null {
  const c = m.cost;
  if (!c || typeof c.input !== "number" || typeof c.output !== "number") return null;
  if (c.input <= 0 && c.output <= 0) return null;
  return {
    price: { inputPerM: c.input, outputPerM: c.output, cacheReadPerM: c.cacheRead ?? 0, cacheWritePerM: c.cacheWrite ?? 0 },
    ref: `catalog:${m.provider}/${m.id}`,
  };
}

function samePrice(a: ModelPrice, b: ModelPrice): boolean {
  return a.inputPerM === b.inputPerM && a.outputPerM === b.outputPerM && a.cacheReadPerM === b.cacheReadPerM && a.cacheWritePerM === b.cacheWritePerM;
}

/**
 * 这个条目、这个模型用哪份单价：条目里填了的优先；否则目录里按供应商找（上游地址猜的、模型名前缀对应的原厂），
 * 找不到去掉日期后缀（-20251101）再找；还找不到时在整个目录里找同名的：有单价的只有一个、或者几个的单价都一样，用它
 * （按供应商名排第一个的当 priceRef）。查不到返回 null（单价未知）。
 */
export function choosePrice(rt: AgentRuntime | null, model: string | null, cat: ModelCatalog | null = loadedCatalog()): PriceChoice | null {
  if (rt?.price) return { price: rt.price, ref: rt.id };
  if (!model || !cat) return null;
  const names = [model, model.replace(/-\d{8}$/, "")].filter((v, i, a) => v !== "" && a.indexOf(v) === i);
  for (const p of providersOf(rt, names)) {
    for (const n of names) {
      const m = cat.get(p, n);
      const choice = m ? fromCatalog(m) : null;
      if (choice) return choice;
    }
  }
  for (const n of names) {
    const hits = cat
      .all()
      .filter((m) => m.id === n)
      .map(fromCatalog)
      .filter((c): c is PriceChoice => c !== null)
      .sort((a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0));
    if (hits.length > 0 && hits.every((c) => samePrice(c.price, hits[0]!.price))) return hits[0]!;
  }
  return null;
}

/**
 * API 大脑、信息搜集的模型（ModelRef）用哪份单价：设置里这个供应商填了单价的用它（priceRef `provider:<供应商>`），
 * 否则查目录。只给粗估用（定时任务的预览）；API Dot 的真实花费由 DotRuntime 按回应算。
 */
export function priceForModelRef(ref: { provider: string; modelId: string }, providerPrice: ModelPrice | null | undefined, cat: ModelCatalog | null = loadedCatalog()): PriceChoice | null {
  if (providerPrice) return { price: providerPrice, ref: `provider:${ref.provider}` };
  const m = cat?.get(ref.provider, ref.modelId) ?? null;
  return m ? fromCatalog(m) : null;
}

/** 1 小时缓存写入的单价：条目里填了的用它，否则按输入单价的 2 倍（Anthropic 的价目，V37）。 */
export function cacheWrite1hPerM(price: ModelPrice): number {
  return price.cacheWrite1hPerM ?? price.inputPerM * 2;
}

/** 按单价算钱（美元）。 */
export function costOf(t: TokenCounts, price: ModelPrice): number {
  return (
    (t.inputTokens * price.inputPerM +
      t.outputTokens * price.outputPerM +
      t.cacheReadTokens * price.cacheReadPerM +
      t.cacheWriteTokens * price.cacheWritePerM +
      t.cacheWrite1hTokens * cacheWrite1hPerM(price)) /
    1_000_000
  );
}
