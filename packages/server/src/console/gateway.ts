// SPDX-License-Identifier: GPL-3.0-or-later
import { X509Certificate } from "node:crypto";
import { createServer, type Server } from "node:https";
import { isIPv4 } from "node:net";
import { getRequestListener } from "@hono/node-server";
import { conversationIntent, naturalIntent, type ConsoleInfo, ConsoleAdmin, type Delivery } from "@opendots/contracts";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { readCookie, clientOf, readSessionToken, verifyWebSession } from "../http/auth.ts";
import { API_PREFIX, readJsonObject } from "../http/commands.ts";
import type { HttpAppDeps } from "../http/deps.ts";
import { badRequest, HttpError, STATUS_BY_CODE } from "../http/errors.ts";
import { Access, ChatWindow, Intent, Thread, ContinuationAction, type ConsoleDeps } from "./access.ts";
import { Confirmation, Enrollment } from "./passkey.ts";
import { WindowRequest } from "./order-window.ts";
import { HTML, JS, CSS } from "./page.ts";

const WAIT = "__Host-od-console-pair";
const COOKIE = "__Host-od-console";
const attrs = "; Secure; HttpOnly; SameSite=Strict; Path=/";
const Join = z.strictObject({ token: z.string().regex(/^[a-f0-9]{32}$/), label: z.string().trim().min(1).max(40) });
const Action = z.strictObject({ id: z.uuid(), action: Intent });
const Lookup = z.strictObject({ id: z.uuid(), recover: z.literal(true).optional(), forget: z.literal(true).optional() });
export function privateIp(ip: string) {
  if (!isIPv4(ip)) return false;
  const [a, b] = ip.split(".").map(Number);
  return a === 10 || a === 192 && b === 168 || a === 172 && b! >= 16 && b! < 32 || a === 100 && b! >= 64 && b! < 128;
}

/** 这里是独立的允许列表。绝不挂载本机应用、MCP、静态目录、转发器和通用命令。 */
export function restrictedApp(origin: string, access: Access) {
  const app = new Hono();
  const host = new URL(origin).host;
  const auth = (c: Context) => {
    const d = access.authenticate(readCookie(c.req.header("cookie"), COOKIE) ?? "");
    const expected = c.req.header("x-od-device");
    if (expected && d.id !== expected) throw new HttpError("unauthorized", "配对设备已更换");
    return d;
  };
  const parse = async <T>(c: Context, schema: z.ZodType<T>): Promise<T> => {
    const body = schema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) throw badRequest("参数不符合受限入口要求");
    return body.data;
  };
  app.onError((e, c) => e instanceof HttpError ? c.json({ error: e.message }, STATUS_BY_CODE[e.code]) : c.json({ error: "请求失败" }, 500));
  app.use("*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    c.header("X-Content-Type-Options", "nosniff");
    c.header("X-Frame-Options", "DENY");
    c.header("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
    const req = c.req;
    if (req.header("host")?.toLowerCase() !== host || new URL(req.url).search ||
        req.header("authorization") || req.header("forwarded") || req.header("x-forwarded-host") ||
        (req.header("origin") && req.header("origin") !== origin)) return c.text("禁止访问", 403);
    if (req.method === "POST" && (req.header("origin") !== origin || req.header("x-od-console") !== "1" ||
        req.header("content-type") !== "application/json" ||
        (req.header("sec-fetch-site") && req.header("sec-fetch-site") !== "same-origin"))) return c.text("请求来源不符", 403);
    return next();
  });
  app.use("*", bodyLimit({ maxSize: 32 * 1024 }));
  app.get("/", c => c.html(HTML));
  app.get("/app.js", c => c.body(JS, 200, { "Content-Type": "text/javascript; charset=utf-8" }));
  app.get("/app.css", c => c.body(CSS, 200, { "Content-Type": "text/css; charset=utf-8" }));
  app.post("/join", async c => {
    const { token, label } = await parse(c, Join);
    const { secret, check } = access.join(token, label);
    c.header("Set-Cookie", WAIT + "=" + secret + attrs + "; Max-Age=180");
    return c.json({ check });
  });
  app.post("/claim", c => {
    const secret = access.claim(readCookie(c.req.header("cookie"), WAIT) ?? "");
    if (!secret) return c.json({ pending: true });
    c.header("Set-Cookie", COOKIE + "=" + secret + attrs + "; Max-Age=604800");
    c.header("Set-Cookie", WAIT + "=" + attrs + "; Max-Age=0", { append: true });
    return c.json({ pending: false });
  });
  app.post("/snapshot", c => c.json(access.snapshot(auth(c))));
  // Read-only, scoped operation preview. Execution still uses /act.
  app.post("/intent", async c => {
    const device = auth(c);
    const { text, current, chosen, preview } = await parse(c, z.strictObject({ preview: z.literal(true).optional(), text: z.string().trim().min(1).max(1500), current: Thread.optional(), chosen: z.literal(true).optional() }));
    // Older pages only understand navigation hints and do not need any task data.
    if (!preview && !current && !chosen) {
      const route = conversationIntent(text, { source: "owner" });
      // Navigation-only compatibility for pages predating semantic previews.
      if (route.kind === "control") return c.json({ kind: naturalIntent(text, "new").kind });
      return c.json(route.kind === "fact" ? { kind: route.operation.action, search: route.operation.address } :
        route.kind === "answer" || route.kind === "config" && route.intent === "help" ? { kind: "query" } :
        route.kind === "proposal" ? { kind: "create" } : { kind: "clarify" });
    }
    return c.json(access.naturalPreview(device, text, current, chosen));
  });
  app.post("/orders", async c => {
    const device = auth(c);
    const view = await access.orderPage(device, await parse(c, WindowRequest), c.req.raw.signal);
    return view === null ? c.json({ error: "已取消筛选" }, 408) : c.json(view);
  });
  app.post("/preference", async c => {
    const device = auth(c);
    const { target } = await parse(c, z.strictObject({ target: z.string().regex(/^[a-f0-9]{64}$/).nullable() }));
    access.prefer(device, target);
    return c.json({ saved: true });
  });
  app.post("/challenge", async c => {
    const device = auth(c);
    const { action } = await parse(c, z.strictObject({ action: z.string().min(1).max(128) }));
    return c.json(access.begin(device, origin, action));
  });
  app.post("/enroll", async c => {
    const device = auth(c);
    access.enroll(device, origin, await parse(c, Enrollment));
    return c.json({ pending: true });
  });
  app.post("/confirm", async c => {
    const device = auth(c);
    return c.json(await access.confirm(device, origin, await parse(c, Confirmation)));
  });
  app.post("/dialogue", async c => {
    const d = auth(c);
    return c.json(access.chatWindow(d, await parse(c, ChatWindow)));
  });
  app.post("/thread", async c => {
    const d = auth(c);
    return c.json(access.thread(d, await parse(c, Thread)));
  });
  app.post("/impact", async c => {
    const d = auth(c);
    return c.json(access.goalImpact(d, await parse(c, Thread)));
  });
  app.post("/continuations", async c => {
    const d = auth(c);
    return c.json(await access.continuations(d, await parse(c, ContinuationAction)));
  });
  app.post("/act", async c => {
    const d = auth(c);
    const { id, action } = await parse(c, Action);
    const result = await access.submit(d, id, action);
    // 等待提交期间可能已清除旧提案，只序列化此刻仍可读取的草案。
    return c.json(action.op === "plan" ? access.receipt(d, id) : result);
  });
  app.post("/receipt", async c => {
    const d = auth(c);
    const input = await parse(c, Lookup);
    if (input.forget) access.forgetAnswer(d, input.id);
    return c.json(access.receipt(d, input.id, input.recover));
  });
  return app;
}

export class PrivateConsole {
  private origin: string | null = null;
  private access?: Access;
  private server?: Server;
  private deps: ConsoleDeps;
  constructor(deps: ConsoleDeps) { this.deps = deps; }
  private async start(input: Extract<ConsoleAdmin, { action: "start" }>) {
    if (this.server) throw new HttpError("conflict", "请先关闭现有入口");
    const { address, port, host, label, key, cert } = input;
    if (!privateIp(address) || !/^[a-z0-9.-]+$/i.test(host) || !host || (isIPv4(host) && host !== address))
      throw badRequest("仅支持明确的内网 IPv4 地址和证书对应的主机名");
    const origin = "https://" + host.toLowerCase() + ":" + port;
    const access = new Access(this.deps, label);
    let server: Server;
    try {
      const leaf = new X509Certificate(cert);
      if (!(isIPv4(host) ? leaf.checkIP(host) : leaf.checkHost(host)) || Date.parse(leaf.validTo) <= Date.now() ||
          Date.parse(leaf.validFrom) > Date.now() || new URL(origin).origin !== origin) throw new Error();
      const listener = getRequestListener(restrictedApp(origin, access).fetch);
      const rates = new Map<string, { at: number; count: number }>();
      server = createServer({ cert, key, minVersion: "TLSv1.2", handshakeTimeout: 6000,
        headersTimeout: 10000, requestTimeout: 15000, maxHeaderSize: 8192 }, (req, res) => {
        const peer = req.socket.remoteAddress ?? "";
        if (!privateIp(peer) || !this.deps.open() || this.access !== access || !this.origin) {
          res.writeHead(403).end(); return;
        }
        const now = Date.now();
        for (const [k, v] of rates) if (v.at < now - 60000) rates.delete(k);
        const bucket = rates.get(peer) ?? { count: 0, at: now };
        if (++bucket.count > 100 || rates.size >= 512) { res.writeHead(429).end(); return; }
        rates.set(peer, bucket);
        void listener(req, res);
      });
      server.maxConnections = 64;
    } catch { throw badRequest("证书、有效期、主机名或私钥不匹配"); }
    this.server = server;
    this.access = access;
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen({ host: address, port, exclusive: true }, () => resolve());
      });
      if (this.server !== server || !this.deps.open()) throw new Error();
      this.origin = origin;
    } catch {
      server.close();
      if (this.server === server) this.stop();
      throw new HttpError("conflict", "无法监听此内网地址和端口");
    }
  }
  stop() {
    this.origin = null;
    this.access?.close();
    this.server?.close();
    this.server?.closeAllConnections();
    this.server = undefined;
  }
  invalidateContent() {
    this.access?.invalidateContent();
  }
  permitCurrent(commandId: string, dotId: string): boolean {
    return !!this.origin && !!this.access?.permitCurrent(commandId, dotId);
  }
  questionSignal(commandId: string, dl: Delivery) {
    return this.origin ? this.access?.questionSignal(commandId, dl) : undefined;
  }
  info(): ConsoleInfo {
    return (this.access ??= new Access(this.deps, "")).info(this.origin);
  }
  async change(input: ConsoleAdmin, session: () => boolean) {
    if (!this.deps.open() || !session()) throw new HttpError("unauthorized", "本机配对已失效");
    if (input.action === "stop") this.stop();
    else if (input.action === "start") await this.start(input);
    else {
      const access = this.access;
      if (!this.origin || !access) throw new HttpError("conflict", "请先开启入口");
      if (input.action === "invite") return { ...this.info(), invitation: access.issue() };
      if (input.action === "approve") access.approve(input);
      if (input.action === "revoke") access.revoke(input.id);
      if (input.action === "trust") await access.trust(input, session);
      if (input.action === "verify") await access.verify(input.id, input.passphrase, session);
    }
    if (!this.deps.open() || !session()) throw new HttpError("unauthorized", "本机配对已失效");
    return this.info();
  }
}

export function registerConsoleSettings(app: Hono, deps: HttpAppDeps) {
  const path = API_PREFIX + "/private-console";
  const control = (c: Context) => {
    if (clientOf(c) || deps.gate?.() !== "open" || !deps.privateConsole) throw new HttpError("web_only", "仅限本机已配对网页");
    return deps.privateConsole;
  };
  app.get(path, c => c.json(control(c).info()));
  app.post(path, async c => {
    const result = ConsoleAdmin.safeParse(await readJsonObject(c));
    if (!result.success) throw badRequest("请检查证书、授权和有效期");
    const token = readSessionToken(c.req.header("cookie"));
    return c.json(await control(c).change(result.data, () => !c.req.raw.signal.aborted && verifyWebSession(deps.sessions, deps.clock, token)));
  });
}
