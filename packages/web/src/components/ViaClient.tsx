// SPDX-License-Identifier: GPL-3.0-or-later
// "经「名字」"（m5-spec 5.7、7.5、11.2）：外部程序用令牌以你的名义做的事。对话里的话、投递带的是信封属性 via_client（令牌的名字，
// 发的时候记下的）；定时任务、Agent 带的是令牌编号（viaTokenId、createdViaTokenId），按编号查名字。列表还没读到、读不出来时写
// "经外部程序"；读到了却查不到的写"经一个已经不在的令牌"，编号只放进悬停提示（审查 F-SC-7：看到的文字不出现原始编号）。名字只当文字显示。
import { useApiTokens } from "../api/tokens.ts";

/** 经「名字」的那一行字。 */
export function viaClientText(name: string): string {
  return `经「${name}」`;
}

/**
 * 信封里的属性值没有空白（拼信封时空白、">" 换成了 _，core/envelope.ts），名字里有空格的令牌按同样的换法对回原来的名字；
 * 对不上（令牌已删、列表还没读到）照信封里的写。
 */
export function viaClientName(value: string, tokens: readonly { name: string }[]): string {
  if (!/_/.test(value)) return value;
  return tokens.find((t) => t.name.replace(/[\s>]/g, "_") === value)?.name ?? value;
}

/** 对话里你的气泡下面的一行小字。 */
export function ViaClient({ name }: { name: string }) {
  const tokens = useApiTokens();
  return (
    <div className="cv-via" title="外部程序用 API 令牌以你的名义发的">
      {viaClientText(viaClientName(name, tokens.data?.items ?? []))}
    </div>
  );
}

/** 按令牌编号查到的名字：查到了；列表还没读到（或读不出来）；读到了却没有这个令牌。 */
export type TokenNameLookup = { kind: "named"; name: string } | { kind: "loading" } | { kind: "gone" };

/** 按令牌编号查名字。没有编号时为 null。 */
export function useTokenName(tokenId: string | null | undefined): TokenNameLookup | null {
  const tokens = useApiTokens();
  if (!tokenId) return null;
  if (!tokens.data) return { kind: "loading" };
  const name = tokens.data.items.find((t) => t.id === tokenId)?.name;
  return name === undefined ? { kind: "gone" } : { kind: "named", name };
}

/** "经「名字」"那一段：名字查不到时不写编号（审查 F-SC-7）。 */
export function viaTokenText(n: TokenNameLookup, prefix: string, suffix: string): string {
  if (n.kind === "loading") return `${prefix}外部程序${suffix}`;
  if (n.kind === "gone") return `${prefix}一个已经不在的令牌${suffix}`;
  return `${prefix}「${n.name}」${suffix}`;
}

/** 行内的"经「名字」"（定时任务、Agent 的来历："由外部程序「名字」新建"）。没有令牌时不画。 */
export function ViaToken({ tokenId, prefix = "经", suffix = "" }: { tokenId: string | null | undefined; prefix?: string; suffix?: string }) {
  const n = useTokenName(tokenId);
  if (!n) return null;
  const title = n.kind === "gone" ? `外部程序用 API 令牌以你的名义做的（令牌编号 ${tokenId}，已经不在列表里）` : "外部程序用 API 令牌以你的名义做的";
  return (
    <span className="via-token" title={title}>
      {viaTokenText(n, prefix, suffix)}
    </span>
  );
}

/** Agent 详情的"由外部程序「名字」新建"（m5-spec 5.7、11.2）。 */
export function CreatedVia({ tokenId }: { tokenId: string | null | undefined }) {
  return <ViaToken tokenId={tokenId} prefix="由外部程序" suffix="新建" />;
}
