// SPDX-License-Identifier: GPL-3.0-or-later
// "经「名字」"（m5-spec 5.7、7.5、11.2）：外部程序用令牌以你的名义做的事。对话里的话、投递带的是信封属性 via_client（令牌的名字，
// 发的时候记下的）；定时任务、Agent 带的是令牌编号（viaTokenId、createdViaTokenId），按编号查名字，查不到（吊销后删了、
// 列表还没读到）写编号。名字只当文字显示。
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

/** 按令牌编号查名字。 */
export function useTokenName(tokenId: string | null | undefined): string | null {
  const tokens = useApiTokens();
  if (!tokenId) return null;
  return tokens.data?.items.find((t) => t.id === tokenId)?.name ?? tokenId;
}

/** 行内的"经「名字」"（定时任务、Agent 的来历："由外部程序「名字」新建"）。没有令牌时不画。 */
export function ViaToken({ tokenId, prefix = "经", suffix = "" }: { tokenId: string | null | undefined; prefix?: string; suffix?: string }) {
  const name = useTokenName(tokenId);
  if (!name) return null;
  return (
    <span className="via-token" title="外部程序用 API 令牌以你的名义做的">
      {prefix}「{name}」{suffix}
    </span>
  );
}

/** Agent 详情的"由外部程序「名字」新建"（m5-spec 5.7、11.2）。 */
export function CreatedVia({ tokenId }: { tokenId: string | null | undefined }) {
  return <ViaToken tokenId={tokenId} prefix="由外部程序" suffix="新建" />;
}
