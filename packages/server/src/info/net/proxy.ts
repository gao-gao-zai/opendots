// SPDX-License-Identifier: GPL-3.0-or-later
// 代理设置（m2-spec 4.3 第 2 条、第 11 节第 3 项）：照 curl 的习惯读 https_proxy / HTTPS_PROXY、http_proxy / HTTP_PROXY、
// no_proxy / NO_PROXY。只支持 http:// 的代理（CONNECT 隧道）；别的协议（socks5:// 等）当成配置错误，不悄悄直连。
import ipaddr from "ipaddr.js";
import { bareAddress, parseAddress } from "../ssrf.ts";

export type ProxyEnv = Readonly<Record<string, string | undefined>>;

export type ProxyChoice = { kind: "direct" } | { kind: "proxy"; url: URL } | { kind: "unsupported"; reason: string };

function pick(env: ProxyEnv, ...names: string[]): string | undefined {
  for (const n of names) {
    const v = env[n]?.trim();
    if (v) return v;
  }
  return undefined;
}

/** NO_PROXY 里的一项是否命中这个主机（`*`、域名后缀、IP、CIDR，可带端口）。 */
function noProxyMatches(entry: string, host: string, port: number): boolean {
  let e = entry.trim().toLowerCase();
  if (!e) return false;
  if (e === "*") return true;
  // 端口：`host:port`、`[v6]:port`
  let entryPort: number | null = null;
  const bracket = /^\[([^\]]+)\](?::(\d+))?$/.exec(e);
  if (bracket) {
    e = bracket[1]!;
    entryPort = bracket[2] ? Number(bracket[2]) : null;
  } else if ((e.match(/:/g) ?? []).length === 1) {
    const [h, p] = e.split(":");
    e = h!;
    entryPort = Number(p);
  }
  if (entryPort !== null && entryPort !== port) return false;
  const h = bareAddress(host).toLowerCase();
  if (e.includes("/")) {
    const addr = parseAddress(h);
    if (!addr) return false;
    try {
      const [net, bits] = ipaddr.parseCIDR(e);
      return addr.kind() === net.kind() && addr.match(net, bits);
    } catch {
      return false;
    }
  }
  if (parseAddress(e)) {
    const a = parseAddress(h);
    return a !== null && a.toNormalizedString() === parseAddress(e)!.toNormalizedString();
  }
  const suffix = e.replace(/^\*?\./, "");
  return h === suffix || h.endsWith(`.${suffix}`);
}

/** 这个网址走不走代理、走哪个。 */
export function proxyFor(url: URL, env: ProxyEnv): ProxyChoice {
  const raw = url.protocol === "https:" ? pick(env, "https_proxy", "HTTPS_PROXY") : pick(env, "http_proxy", "HTTP_PROXY");
  if (!raw) return { kind: "direct" };
  const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
  const noProxy = pick(env, "no_proxy", "NO_PROXY");
  if (noProxy && noProxy.split(/[,\s]+/).some((e) => noProxyMatches(e, url.hostname, port))) return { kind: "direct" };
  let proxy: URL;
  try {
    proxy = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`);
  } catch {
    return { kind: "unsupported", reason: "代理地址格式不对" };
  }
  if (proxy.protocol !== "http:") return { kind: "unsupported", reason: `不支持 ${proxy.protocol.replace(/:$/, "")} 代理，只支持 http 代理` };
  return { kind: "proxy", url: proxy };
}

/** 代理的 Proxy-Authorization（代理地址里带了用户名密码时）。 */
export function proxyAuthHeader(proxy: URL): string | null {
  if (!proxy.username && !proxy.password) return null;
  const user = decodeURIComponent(proxy.username);
  const pass = decodeURIComponent(proxy.password);
  return `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;
}

/** CONNECT 的目标：`主机:端口`，IPv6 加方括号。 */
export function authority(host: string, port: number): string {
  const h = bareAddress(host);
  return h.includes(":") ? `[${h}]:${port}` : `${h}:${port}`;
}
