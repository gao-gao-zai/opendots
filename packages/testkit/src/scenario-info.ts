// SPDX-License-Identifier: GPL-3.0-or-later
// 场景测试里的信息搜集（m2-spec 9.1）：`sc.info`。
// - 假模型 FauxInfoModel、假搜索来源 FakeSearchSource、假解析经 createOpenDots 的 options.info 注入，和 Dot 的模型分开；
// - 抓取打开 allowLoopbackForTests（测 SSRF 本身的场景 56 关掉），网页由 `serve()` 起的本机服务器提供，主机名由假解析指到 127.0.0.1；
//   `serve(routes, { tls: true })` 起 HTTPS，平台经 options.info.tlsCa 只信任测试证书（场景里没有真的 HTTPS 要连）；
// - 假解析只管主机名：IP 字面量的网址不查解析、直接连，场景里别抓公网 IP 字面量（会真的连出去）；
// - 代理：信息搜集按平台的 hostEnv 读代理变量，场景给的 hostEnv 只有 PATH、HOME、LANG，机器上的 HTTPS_PROXY 用不上；
// - 远程 MCP 用 `startMcp()` 起的 FakeMcpServer，`addMcpServer()` 照设置页"列出工具、勾选"的做法写进设置。
// 场景开始时不改设置：要用信息搜集先 `await sc.info.enable()`（M1 的场景事件不变）。
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { InfoLogEntry, InfoMode, InfoTask, McpServerConfig } from "@opendots/contracts";
import type { OpenDotsOptions } from "@opendots/server";
// 设置页"列出工具"用的同一个函数（算勾选时存的哈希）：@opendots/server 不导出 info/mcp，直接从源码取。
import { listMcpServerTools } from "../../server/src/info/mcp/index.ts";
import { FakeMcpServer, type FakeMcpServerOptions } from "./fake-mcp.ts";
import { FakeSearchSource, fakeSearchSources } from "./fake-search.ts";
import { FAKE_WEB_TLS_CA, FakeWebServer, fakeLookup, type FakeRoute, type LookupFn } from "./fake-web.ts";
import { FAUX_INFO_MODEL_REF, FauxInfoModel } from "./faux-info.ts";
import type { ManualClock } from "./manual-clock.ts";
import type { Scenario } from "./scenario.ts";

export type InfoAppOptions = NonNullable<OpenDotsOptions["info"]>;

export interface ScenarioInfoOptions {
  /** 信息搜集的假模型；默认新建一个。 */
  model?: FauxInfoModel;
  /** 抓取放行回环地址（本机测试服务器），默认 true。测 SSRF 本身（场景 56）时设 false。 */
  allowLoopback?: boolean;
}

/** `sc.info.start()` 的结果（info.start 命令的结果）。 */
export interface InfoStartResult {
  infoTaskId: string;
  status: InfoTask["status"];
  deduplicated?: boolean;
}

const SAFE_ID = /^[A-Za-z0-9_-]+$/;

export class ScenarioInfo {
  readonly model: FauxInfoModel;
  /** 默认的搜索来源（编号 fake）：`enable()` 不另给来源时写进设置的就是它。 */
  readonly search = new FakeSearchSource();
  /** 登记过的假搜索来源：编号 → 来源。设置里别的来源一搜就报错，不联网。 */
  readonly sources = new Map<string, FakeSearchSource>();
  /** 假解析的表：主机名（小写）→ 地址。`serve()` 起的服务器的主机名指到 127.0.0.1。 */
  readonly hosts = new Map<string, string[]>();
  /** 注入 options.info.lookup 的假解析；`lookup.calls` 是查过的主机名。 */
  readonly lookup: LookupFn & { calls: string[] };
  readonly allowLoopback: boolean;
  private sc: Scenario | null = null;
  private readonly resources: { close(): Promise<void> }[] = [];

  constructor(opts: ScenarioInfoOptions = {}) {
    this.model = opts.model ?? new FauxInfoModel();
    this.allowLoopback = opts.allowLoopback ?? true;
    this.lookup = fakeLookup(this.hosts);
    this.sources.set(this.search.id, this.search);
  }

  /** 内部用：注入 createOpenDots 的 options.info。重启后接着用同一份（脚本、来源、解析表不变）。 */
  appOptions(clock: ManualClock | null): InfoAppOptions {
    return {
      resolveModel: this.model.resolveModel,
      streamSimple: this.model.streamSimple,
      searchSource: fakeSearchSources((id) => this.sources.get(id)),
      allowLoopbackForTests: this.allowLoopback,
      lookup: this.lookup,
      // 只信任测试证书：`serve(…, { tls: true })` 起的 HTTPS 服务器用它（tls 的 ca 会替换掉系统的根证书）。
      tlsCa: FAKE_WEB_TLS_CA,
      retryDelaysMs: [0, 0, 0],
      ...(clock ? { timers: clock } : {}),
    };
  }

  /** 内部用：绑到（重启后的）场景上。 */
  attach(sc: Scenario): void {
    this.sc = sc;
  }

  /** 现在绑着的场景（重启后是新场景）：起的服务器归它关。 */
  get owner(): Scenario | null {
    return this.sc;
  }

  /** 内部用：场景关掉时关掉起的服务器。 */
  async closeResources(): Promise<void> {
    for (const r of this.resources.splice(0)) await r.close().catch(() => {});
  }

  private get scenario(): Scenario {
    if (!this.sc) throw new Error("ScenarioInfo 还没有绑到场景上");
    return this.sc;
  }

  // ---------- 设置 ----------

  /**
   * 打开信息搜集：`settings.info.model` 设成假模型，搜索来源写成 sources（默认只有 `this.search`；给空数组就没有搜索来源，
   * 只能抓取），默认不用你批准（approval 为 true 时联网任务进 awaiting_approval）。settings 是 settings.info 的其他字段。
   */
  async enable(opts: { approval?: boolean; sources?: FakeSearchSource[]; settings?: Record<string, unknown> } = {}): Promise<void> {
    const sources = opts.sources ?? [this.search];
    for (const s of sources) this.sources.set(s.id, s);
    await this.settings({
      model: FAUX_INFO_MODEL_REF,
      webRequiresApproval: opts.approval ?? false,
      searchSources: sources.map((s) => s.config()),
      ...opts.settings,
    });
  }

  /** 改 settings.info 的一部分（数组整个替换）。 */
  async settings(patch: Record<string, unknown>): Promise<void> {
    await this.scenario.run("user", { type: "settings.update", payload: { patch: { info: patch } } });
  }

  /** 再登记一个搜索来源，追加到设置里（同编号的替换掉）。 */
  async addSource(src: FakeSearchSource, enabled = true): Promise<void> {
    this.sources.set(src.id, src);
    const cur = this.scenario.app.store.settings().info.searchSources.filter((s) => s.id !== src.id);
    await this.settings({ searchSources: [...cur, src.config(enabled)] });
  }

  // ---------- 网页、解析、MCP ----------

  /** 假解析：这个主机名解析到这些地址（比如场景 56 的私网地址）。 */
  resolve(host: string, ...addresses: string[]): this {
    this.hosts.set(host.toLowerCase(), addresses);
    return this;
  }

  /**
   * 起一个本机网页服务器，主机名（默认 docs.example.test，HTTPS 默认 fetch.test）解析到 127.0.0.1；场景关掉时一起关。
   * tls 为 true 时起 HTTPS（主机名只能是 fetch.test、other.test）。
   */
  async serve(routes: Record<string, FakeRoute> = {}, opts: { host?: string; tls?: boolean } = {}): Promise<FakeWebServer> {
    const w = await FakeWebServer.start({ routes, ...(opts.host ? { host: opts.host } : {}), ...(opts.tls ? { tls: true } : {}) });
    this.resources.push(w);
    this.resolve(w.host, "127.0.0.1");
    return w;
  }

  /** 起一个假 MCP 服务；场景关掉时一起关。 */
  async startMcp(opts: FakeMcpServerOptions = {}): Promise<FakeMcpServer> {
    const m = await FakeMcpServer.start(opts);
    this.resources.push({ close: () => m.stop() });
    return m;
  }

  /**
   * 把一个 MCP 服务写进 settings.info.mcpServers（同编号的替换掉），照设置页的做法：连上去列出工具，
   * 勾选 tools 里的那几个（默认全部），存它们的 name、description、inputSchema 和哈希。
   * 服务要令牌时，令牌存进密钥库（密钥名默认 `mcp_<编号>_token`），设置里只写密钥名。返回写进设置的那一项。
   */
  async addMcpServer(server: FakeMcpServer, opts: { id: string; label?: string; tools?: string[]; tokenSecret?: string; enabled?: boolean }): Promise<McpServerConfig> {
    const sc = this.scenario;
    let tokenSecret: string | null = null;
    if (server.token !== null) {
      tokenSecret = opts.tokenSecret ?? `mcp_${opts.id}_token`;
      await sc.putSecret(tokenSecret, server.token);
    }
    const listed = await listMcpServerTools({ url: server.url }, server.token);
    const want = opts.tools ?? listed.map((t) => t.name);
    for (const name of want) if (!listed.some((t) => t.name === name)) throw new Error(`MCP 服务上没有工具 ${name}`);
    const cfg: McpServerConfig = {
      id: opts.id,
      label: opts.label ?? opts.id,
      url: server.url,
      tokenSecret,
      enabled: opts.enabled ?? true,
      allowedTools: listed.filter((t) => want.includes(t.name)).map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, hash: t.hash })),
    };
    const cur = sc.app.store.settings().info.mcpServers.filter((s) => s.id !== opts.id);
    await this.settings({ mcpServers: [...cur, cfg] });
    return cfg;
  }

  // ---------- 任务 ----------

  /** 以 Dot 的身份直接提交 info.start（不经 Dot 的模型，命令编号照 Dot 的工具调用补）。不指定 Dot 时用 `sc.dotId`。被拒绝就抛错。 */
  async start(
    question: string,
    opts: { dotId?: string; mode?: InfoMode; workspaceIds?: string[]; paths?: string[]; workOrderId?: string; dedupeKey?: string } = {},
  ): Promise<InfoStartResult> {
    const sc = this.scenario;
    return (await sc.run("dot", {
      type: "info.start",
      payload: {
        dotId: opts.dotId ?? sc.dotId,
        mode: opts.mode ?? "web",
        question,
        workspaceIds: opts.workspaceIds ?? [],
        paths: opts.paths ?? [],
        workOrderId: opts.workOrderId ?? null,
        dedupeKey: opts.dedupeKey ?? null,
      },
    })) as InfoStartResult;
  }

  task(infoTaskId: string): InfoTask {
    return this.scenario.get("infoTasks", infoTaskId);
  }

  tasks(where: Record<string, unknown> = {}): InfoTask[] {
    return this.scenario.find("infoTasks", where);
  }

  /** 你批准（或不批准）一个等批准的联网任务（info_approval 请求）。 */
  async approve(infoTaskId: string, approve = true, text: string | null = null): Promise<void> {
    const t = this.task(infoTaskId);
    if (!t.approvalRequestId) throw new Error(`信息搜集任务 ${infoTaskId} 没有批准请求`);
    await this.scenario.run("user", { type: "request.respond", payload: { requestId: t.approvalRequestId, by: "user", optionId: approve ? "approve" : "reject", text } });
  }

  /** 你在网页上停止一个任务（info.stop）。 */
  async stop(infoTaskId: string): Promise<void> {
    await this.scenario.run("user", { type: "info.stop", payload: { infoTaskId } });
  }

  // ---------- 任务文件（<数据目录>/info/<编号>/） ----------

  /** 任务的目录。 */
  dir(infoTaskId: string): string {
    if (!SAFE_ID.test(infoTaskId)) throw new Error(`不像任务编号：${infoTaskId}`);
    return join(this.scenario.dataDir, "info", infoTaskId);
  }

  /** 工具调用记录（log.jsonl）；还没有时为空。 */
  log(infoTaskId: string): InfoLogEntry[] {
    const file = join(this.dir(infoTaskId), "log.jsonl");
    if (!existsSync(file)) return [];
    return readFileSync(file, "utf8")
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as InfoLogEntry);
  }

  /** 抓到的第 n 个网页（pages/<n>.md 和 pages/<n>.json）；没有时为 null。 */
  page(infoTaskId: string, n: number): { markdown: string; meta: Record<string, unknown> } | null {
    const base = join(this.dir(infoTaskId), "pages", String(n));
    if (!existsSync(`${base}.md`)) return null;
    const meta = existsSync(`${base}.json`) ? (JSON.parse(readFileSync(`${base}.json`, "utf8")) as Record<string, unknown>) : {};
    return { markdown: readFileSync(`${base}.md`, "utf8"), meta };
  }

  /** 结果全文（result.md）和 result.json；还没结束时为 null。 */
  resultFiles(infoTaskId: string): { text: string; json: Record<string, unknown> } | null {
    const dir = this.dir(infoTaskId);
    if (!existsSync(join(dir, "result.json"))) return null;
    const text = existsSync(join(dir, "result.md")) ? readFileSync(join(dir, "result.md"), "utf8") : "";
    return { text, json: JSON.parse(readFileSync(join(dir, "result.json"), "utf8")) as Record<string, unknown> };
  }
}
