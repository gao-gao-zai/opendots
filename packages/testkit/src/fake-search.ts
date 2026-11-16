// SPDX-License-Identifier: GPL-3.0-or-later
// 假的搜索来源（m2-spec 9.1）：按脚本返回搜索结果，形状照 server/src/info/search 的 SearchSource（id、kind、label、search）。
// 场景测试经 createOpenDots 的 `options.info.searchSource` 把设置里的每个搜索来源都换掉：登记过的换成假的，
// 没登记的一律报错，绝不建内置的来源（那会去连真的 Brave、Tavily、SearXNG，测试不联网）。
import type { SearchHit, SearchSourceConfig } from "@opendots/contracts";
import type { OpenDotsOptions } from "@opendots/server";

type InfoOptions = NonNullable<OpenDotsOptions["info"]>;
/** 替换搜索来源的钩子（`options.info.searchSource`）。 */
export type SearchSourceOverride = NonNullable<InfoOptions["searchSource"]>;
/** server 的 SearchSource（info/search/types.ts）。@opendots/server 不导出这个类型，从 createOpenDots 的选项上取。 */
export type SearchSource = NonNullable<ReturnType<SearchSourceOverride>>;
export type SearchRequest = Parameters<SearchSource["search"]>[0];
export type SearchOutcome = Awaited<ReturnType<SearchSource["search"]>>;

/** 一次搜索的回复：结果列表、带 answer 的完整结果、一个错误（搜索失败），或者看了搜索词再决定。 */
export type SearchReply =
  | SearchHit[]
  | SearchOutcome
  | Error
  | ((q: SearchRequest, signal: AbortSignal) => SearchHit[] | SearchOutcome | Promise<SearchHit[] | SearchOutcome>);

interface Rule {
  match: string | RegExp;
  reply: SearchReply;
}

/** 一条搜索结果（测试里写着方便）。 */
export function hit(title: string, url: string, snippet = ""): SearchHit {
  return { title, url, snippet };
}

export interface FakeSearchSourceOptions {
  /** 设置里的编号，默认 "fake"。 */
  id?: string;
  label?: string;
  /** 设置里写的种类，默认 searxng（不需要密钥）。不影响行为：搜索一律走脚本。 */
  kind?: SearchSourceConfig["kind"];
}

export class FakeSearchSource implements SearchSource {
  readonly id: string;
  readonly kind: SearchSourceConfig["kind"];
  readonly label: string;
  /** 收到的搜索（按顺序）：搜索词和条数。搜索词是外发内容，场景可以核对发出去的是什么。 */
  readonly queries: SearchRequest[] = [];
  private readonly rules: Rule[] = [];
  private readonly queue: SearchReply[] = [];
  /** 没有匹配的脚本时的回复，默认没有结果。 */
  fallback: SearchReply = [];

  constructor(opts: FakeSearchSourceOptions = {}) {
    this.id = opts.id ?? "fake";
    this.kind = opts.kind ?? "searxng";
    this.label = opts.label ?? "测试搜索";
  }

  /** 搜索词里出现这段文字（或匹配这个正则）时的回复，一直有效；先登记的先匹配。 */
  on(match: string | RegExp, reply: SearchReply): this {
    this.rules.push({ match, reply });
    return this;
  }

  /** 接下来几次搜索的回复（不管搜什么，按顺序各用一次），优先于 on。 */
  next(...replies: SearchReply[]): this {
    this.queue.push(...replies);
    return this;
  }

  /** 写进设置的那一项（settings.info.searchSources）。 */
  config(enabled = true): SearchSourceConfig {
    return { id: this.id, kind: this.kind, label: this.label, enabled };
  }

  async search(q: SearchRequest, signal: AbortSignal): Promise<SearchOutcome> {
    this.queries.push({ ...q });
    const reply = this.queue.shift() ?? this.rules.find((r) => matches(r.match, q.query))?.reply ?? this.fallback;
    const out = typeof reply === "function" ? await reply(q, signal) : reply;
    if (out instanceof Error) throw out;
    const outcome = Array.isArray(out) ? { hits: out } : out;
    // 平台的来源最多返回 count 条（web_search 会传 1–20）。
    return { ...outcome, hits: outcome.hits.slice(0, q.count) };
  }
}

function matches(m: string | RegExp, s: string): boolean {
  return typeof m === "string" ? s.includes(m) : new RegExp(m.source, m.flags.replace("g", "")).test(s);
}

/**
 * 建 `options.info.searchSource`：设置里的来源按编号换成登记过的假来源（名字、种类用设置里的），
 * 没登记的换成一个一搜就报错的来源。永远不返回 null（返回 null 平台就会建内置的、去联网）。
 */
export function fakeSearchSources(lookup: (id: string) => FakeSearchSource | undefined): SearchSourceOverride {
  return (cfg) => {
    const fake = lookup(cfg.id);
    return {
      id: cfg.id,
      kind: cfg.kind,
      label: cfg.label,
      search: fake
        ? (q, signal) => fake.search(q, signal)
        : async () => {
            throw new Error(`测试里没有登记搜索来源 ${cfg.id}（FakeSearchSource），不联网`);
          },
    };
  };
}
