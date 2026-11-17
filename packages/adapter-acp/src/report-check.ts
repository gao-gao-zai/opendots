// SPDX-License-Identifier: GPL-3.0-or-later
// 开会话前先连一次汇报服务（m4-spec 4.3）：dsh 的 session/new 失败统一回 -32603，分不出"连不上"和"令牌错"。
// 发一个不带会话编号的 JSON-RPC ping：令牌不对回 401/403；令牌对了，汇报服务回 400（没有会话），不消耗会话名额。
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { McpServerSpec } from "@opendots/contracts";

export type ReportCheck = { ok: true } | { ok: false; reason: "unreachable" | "unauthorized"; message: string };

export function checkReportServer(spec: McpServerSpec, timeoutMs = 5_000): Promise<ReportCheck> {
  return new Promise<ReportCheck>((resolve) => {
    let url: URL;
    try {
      url = new URL(spec.url);
    } catch {
      resolve({ ok: false, reason: "unreachable", message: `汇报服务的地址不对：${spec.url}` });
      return;
    }
    const body = JSON.stringify({ jsonrpc: "2.0", id: 0, method: "ping" });
    const req = (url.protocol === "https:" ? httpsRequest : httpRequest)(
      url,
      {
        method: "POST",
        // 不经过任何 HTTP 代理：汇报服务在本机（m4-spec 9.3）。
        agent: false,
        headers: {
          Authorization: `Bearer ${spec.bearerToken}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "Content-Length": String(Buffer.byteLength(body)),
        },
        timeout: timeoutMs,
      },
      (res) => {
        res.resume();
        const status = res.statusCode ?? 0;
        req.destroy();
        if (status === 401 || status === 403) resolve({ ok: false, reason: "unauthorized", message: `汇报服务拒绝了这一代的令牌（HTTP ${status}）` });
        else resolve({ ok: true });
      },
    );
    req.on("timeout", () => {
      req.destroy();
      resolve({ ok: false, reason: "unreachable", message: `连不上汇报服务（${timeoutMs} 毫秒没有响应）：${spec.url}` });
    });
    req.on("error", (e) => resolve({ ok: false, reason: "unreachable", message: `连不上汇报服务：${e.message}` }));
    req.end(body);
  });
}
