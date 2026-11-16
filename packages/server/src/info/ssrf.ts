// SPDX-License-Identifier: GPL-3.0-or-later
// 抓取的 SSRF 防护（m2-spec 4.3 第 2 条、4.7、第 49、56 条意见）：只许连"全球单播"地址。
// 地址分类用 ipaddr.js（MIT），不自己维护一张大表；spec 点名的段另外逐条核一遍，理由写得具体些，
// IPv6 再要求落在 2000::/3（全球单播的分配范围）里，ipaddr.js 当成 unicast 的 ::/96（IPv4 兼容）这类也挡住。
// 除了本机网卡的地址，和本机网卡在同一网段的全球地址也挡住（局域网设备的全球 IPv6 地址是内网）。
import { lookup as dnsLookup } from "node:dns/promises";
import { networkInterfaces } from "node:os";
import ipaddr from "ipaddr.js";

type IPv4 = ipaddr.IPv4;
type IPv6 = ipaddr.IPv6;

export type Verdict = { ok: true } | { ok: false; reason: string };

/** spec 列出的必须挡住的 IPv4 段（m2-spec 4.3 第 2 条）。 */
const BLOCKED_V4: readonly (readonly [string, string])[] = [
  ["0.0.0.0/8", "本网络地址"],
  ["10.0.0.0/8", "私网地址"],
  ["100.64.0.0/10", "运营商 NAT 地址"],
  ["127.0.0.0/8", "回环地址"],
  ["169.254.0.0/16", "链路本地地址"],
  ["172.16.0.0/12", "私网地址"],
  ["192.168.0.0/16", "私网地址"],
  ["198.18.0.0/15", "基准测试地址"],
  ["224.0.0.0/4", "组播地址"],
  // 广播在 240.0.0.0/4 里，放在前面，理由写准一点。
  ["255.255.255.255/32", "广播地址"],
  ["240.0.0.0/4", "保留地址"],
];

/** spec 列出的必须挡住的 IPv6 段。窄的在前（::1 和 :: 都落在 ::/96 里）。 */
const BLOCKED_V6: readonly (readonly [string, string])[] = [
  ["::/128", "未指定地址"],
  ["::1/128", "回环地址"],
  ["::ffff:0:0/96", "IPv4 映射地址"],
  ["::/96", "IPv4 兼容地址"],
  ["64:ff9b::/96", "NAT64 地址"],
  ["64:ff9b:1::/48", "本地 NAT64 地址"],
  ["2001::/32", "Teredo 地址"],
  ["2002::/16", "6to4 地址"],
  ["fc00::/7", "唯一本地地址"],
  ["fe80::/10", "链路本地地址"],
  ["fec0::/10", "站点本地地址"],
  ["ff00::/8", "组播地址"],
];

const V4_RANGES = BLOCKED_V4.map(([cidr, why]) => [ipaddr.IPv4.parseCIDR(cidr), why] as const);
const V6_RANGES = BLOCKED_V6.map(([cidr, why]) => [ipaddr.IPv6.parseCIDR(cidr), why] as const);
const GLOBAL_UNICAST_V6 = ipaddr.IPv6.parseCIDR("2000::/3");

/** 去掉方括号和 IPv6 的区域编号（`fe80::1%eth0`）。 */
export function bareAddress(address: string): string {
  let a = address.trim();
  if (a.startsWith("[") && a.endsWith("]")) a = a.slice(1, -1);
  const pct = a.indexOf("%");
  return pct >= 0 ? a.slice(0, pct) : a;
}

/** 严格解析：只认标准的点分十进制 IPv4 和 IPv6（不认 `0x7f.1` 这类写法，主机名先经 WHATWG URL 规范化）。 */
export function parseAddress(address: string): IPv4 | IPv6 | null {
  const a = bareAddress(address);
  if (ipaddr.IPv4.isValidFourPartDecimal(a)) return ipaddr.IPv4.parse(a);
  if (ipaddr.IPv6.isValid(a)) return ipaddr.IPv6.parse(a);
  return null;
}

/** 规范写法：IPv4 点分十进制，IPv6 按 RFC 5952 压缩（小写）。认不出返回原样的小写。 */
export function normalizeAddress(address: string): string {
  const p = parseAddress(address);
  if (!p) return bareAddress(address).toLowerCase();
  return p.kind() === "ipv4" ? p.toString() : (p as IPv6).toRFC5952String();
}

function v4FromParts(hi: number, lo: number): IPv4 {
  return new ipaddr.IPv4([(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff]);
}

/**
 * IPv6 里内嵌的 IPv4（m2-spec 4.3 第 2 条"取出内嵌的地址再判断一遍"）：IPv4 映射、IPv4 兼容、NAT64、6to4、Teredo
 * （Teredo 的客户端地址按位取反存放，服务器地址明文存放，两个都取）。
 */
export function embeddedIPv4(addr: IPv6): IPv4[] {
  const p = addr.parts;
  const head0 = p.slice(0, 5).every((x) => x === 0);
  if (head0 && p[5] === 0xffff) return [v4FromParts(p[6]!, p[7]!)];
  if (head0 && p[5] === 0 && (p[6] !== 0 || p[7]! > 1)) return [v4FromParts(p[6]!, p[7]!)];
  if (p[0] === 0x64 && p[1] === 0xff9b) return [v4FromParts(p[6]!, p[7]!)];
  if (p[0] === 0x2002) return [v4FromParts(p[1]!, p[2]!)];
  if (p[0] === 0x2001 && p[1] === 0) return [v4FromParts(p[2]!, p[3]!), v4FromParts(~p[6]! & 0xffff, ~p[7]! & 0xffff)];
  return [];
}

function classifyV4(a: IPv4): Verdict {
  for (const [range, why] of V4_RANGES) if (a.match(range)) return { ok: false, reason: why };
  const r = a.range();
  if (r !== "unicast") return { ok: false, reason: `不是全球单播地址（${r}）` };
  return { ok: true };
}

/**
 * 地址分类：是不是能抓的"全球单播"地址。不看本机接口和测试开关（见 checkAddress）。
 */
export function classifyAddress(address: string): Verdict {
  const a = parseAddress(address);
  if (!a) return { ok: false, reason: "不是 IP 地址" };
  if (a.kind() === "ipv4") return classifyV4(a as IPv4);
  const v6 = a as IPv6;
  const inner = embeddedIPv4(v6)
    .map((x) => {
      const v = classifyV4(x);
      return v.ok ? x.toString() : `${x.toString()}：${v.reason}`;
    })
    .join("，");
  const withInner = (why: string) => (inner ? `${why}（内嵌 ${inner}）` : why);
  for (const [range, why] of V6_RANGES) if (v6.match(range)) return { ok: false, reason: withInner(why) };
  if (!v6.match(GLOBAL_UNICAST_V6)) return { ok: false, reason: withInner("不是全球单播地址") };
  const r = v6.range();
  if (r !== "unicast") return { ok: false, reason: withInner(`不是全球单播地址（${r}）`) };
  return { ok: true };
}

export function isLoopbackAddress(address: string): boolean {
  const a = parseAddress(address);
  if (!a) return false;
  if (a.kind() === "ipv4") return (a as IPv4).range() === "loopback";
  return (a as IPv6).range() === "loopback";
}

/** 本机所有网卡的地址（规范写法）。每次抓取前取一次（m2-spec 4.3 第 2 条）。 */
export function localInterfaceAddresses(): string[] {
  const out = new Set<string>();
  for (const list of Object.values(networkInterfaces())) {
    for (const i of list ?? []) out.add(normalizeAddress(i.address));
  }
  return [...out];
}

/**
 * 本机网卡所在的网段（`地址/前缀`）。每次抓取前取一次。家里的 IPv6 网络常给局域网里的每台设备分一个全球地址
 * （同一个 /64），路由器、NAS 的管理页用这些地址在局域网里照样能连，从外网却连不到：它们是内网，得挡住。
 */
export function localInterfaceNetworks(): string[] {
  const out = new Set<string>();
  for (const list of Object.values(networkInterfaces())) {
    for (const i of list ?? []) if (i.cidr) out.add(i.cidr);
  }
  return [...out];
}

/** 网段太大（IPv4 短于 /16、IPv6 短于 /48）的不当成"同一网段"：多半是点对点、隧道之类的配置，挡了会误伤整片公网。 */
const MIN_ONLINK_PREFIX = { ipv4: 16, ipv6: 48 } as const;

/** 这个地址和本机某块网卡在同一网段。 */
function onLocalNetwork(addr: IPv4 | IPv6, networks: readonly string[]): string | null {
  for (const cidr of networks) {
    const slash = cidr.lastIndexOf("/");
    if (slash < 0) continue;
    let net: [IPv4 | IPv6, number];
    try {
      // 网卡地址可能带区域编号（fe80::1%eth0/64），先去掉。
      net = ipaddr.parseCIDR(`${bareAddress(cidr.slice(0, slash))}/${cidr.slice(slash + 1)}`);
    } catch {
      continue;
    }
    const [range, bits] = net;
    if (range.kind() !== addr.kind() || bits < MIN_ONLINK_PREFIX[range.kind()]) continue;
    if ((addr as IPv4).match(range as IPv4, bits)) return cidr;
  }
  return null;
}

export interface SsrfPolicy {
  /** 只给测试用：放行回环地址（127.0.0.0/8、::1）。由 createOpenDots 的选项传入，不进设置（m2-spec 9.1）。 */
  allowLoopbackForTests?: boolean;
  /** 本机网卡的地址；默认每次取 os.networkInterfaces()。 */
  localAddresses?: () => readonly string[];
  /** 本机网卡所在的网段（`地址/前缀`）；默认每次取 os.networkInterfaces() 的 cidr。 */
  localNetworks?: () => readonly string[];
  /** OpenDots 自己监听的端口（HTTP 接口、汇报服务）：放行回环时也不许连（m2-spec 4.7"OpenDots 自己的 API 抓不到"）。 */
  ownPorts?: () => readonly number[];
}

/** 抓取要连的一个地址（已解析出来的 IP）能不能连。 */
export function checkAddress(address: string, port: number, policy: SsrfPolicy = {}): Verdict {
  const norm = normalizeAddress(address);
  const parsed = parseAddress(norm);
  if (!parsed) return { ok: false, reason: "不是 IP 地址" };
  if (isLoopbackAddress(norm)) {
    if (!policy.allowLoopbackForTests) return { ok: false, reason: "回环地址" };
    if ((policy.ownPorts?.() ?? []).includes(port)) return { ok: false, reason: "OpenDots 自己的接口" };
    return { ok: true };
  }
  const locals = new Set((policy.localAddresses ?? localInterfaceAddresses)().map(normalizeAddress));
  const mapped = parsed.kind() === "ipv6" && (parsed as IPv6).isIPv4MappedAddress() ? (parsed as IPv6).toIPv4Address().toString() : null;
  if (locals.has(norm) || (mapped && locals.has(mapped))) return { ok: false, reason: "本机网卡的地址" };
  const verdict = classifyAddress(norm);
  if (!verdict.ok) return verdict;
  const lan = onLocalNetwork(parsed, (policy.localNetworks ?? localInterfaceNetworks)());
  if (lan) return { ok: false, reason: `和本机在同一网段（${lan}），是内网地址` };
  return verdict;
}

export interface CheckedUrl {
  url: URL;
  /** 规范化后的主机名，IPv6 去掉方括号。 */
  host: string;
  port: number;
  /** 主机名本身就是 IP 字面量。 */
  literal: boolean;
}

/** 网址的字面检查：只许 http、https，不带用户名密码，主机名经 WHATWG URL 规范化（m2-spec 4.3 第 2 条）。 */
export function checkFetchUrl(raw: string): { ok: true; value: CheckedUrl } | { ok: false; reason: string } {
  if (raw.length > 8192) return { ok: false, reason: "网址太长" };
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "网址格式不对" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return { ok: false, reason: `只能抓 http、https 的网址，不能抓 ${url.protocol}` };
  if (url.username || url.password) return { ok: false, reason: "网址里不能带用户名和密码" };
  const host = bareAddress(url.hostname).toLowerCase();
  if (!host) return { ok: false, reason: "网址没有主机名" };
  const noDot = host.endsWith(".") ? host.slice(0, -1) : host;
  if (noDot === "localhost" || noDot.endsWith(".localhost")) return { ok: false, reason: "本机地址" };
  const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return { ok: false, reason: "端口不对" };
  url.hash = "";
  return { ok: true, value: { url, host, port, literal: parseAddress(host) !== null } };
}

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}
export type LookupFn = (host: string) => Promise<ResolvedAddress[]>;

/** 默认的解析：系统解析器，全部结果，保持顺序。 */
export const systemLookup: LookupFn = async (host) => {
  const list = await dnsLookup(host, { all: true, order: "verbatim" });
  return list.map((x) => ({ address: x.address, family: x.family === 6 ? 6 : 4 }));
};

/**
 * 解析主机名，逐个检查解析结果（m2-spec 4.3 第 2 条"解析出的每个地址都必须是全球单播"）。有一个不行就整个拒绝：
 * 一个主机名同时解析到公网和内网地址，多半是在试探。IP 字面量不查 DNS，按同样的规则检查。
 * 返回检查过的地址，连接时只用它们（钉住，防 DNS 重绑定）。
 */
export async function resolveChecked(
  target: CheckedUrl,
  policy: SsrfPolicy,
  lookup: LookupFn = systemLookup,
): Promise<{ ok: true; addresses: ResolvedAddress[] } | { ok: false; reason: string }> {
  let list: ResolvedAddress[];
  if (target.literal) {
    const p = parseAddress(target.host)!;
    list = [{ address: normalizeAddress(target.host), family: p.kind() === "ipv4" ? 4 : 6 }];
  } else {
    try {
      list = await lookup(target.host);
    } catch (e) {
      return { ok: false, reason: `解析不了主机名 ${target.host}：${(e as NodeJS.ErrnoException).code ?? (e as Error).message}` };
    }
  }
  if (list.length === 0) return { ok: false, reason: `主机名 ${target.host} 没有解析出地址` };
  for (const a of list) {
    const v = checkAddress(a.address, target.port, policy);
    if (!v.ok) {
      const what = target.literal ? `地址 ${a.address}` : `主机名 ${target.host} 解析到 ${a.address}`;
      return { ok: false, reason: `${what}，${v.reason}，不能抓取` };
    }
  }
  return { ok: true, addresses: list.map((a) => ({ address: normalizeAddress(a.address), family: a.family })) };
}
