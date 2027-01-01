// SPDX-License-Identifier: GPL-3.0-or-later
import { createHmac, createHash, randomBytes } from "node:crypto";
import { CODEX_RUNTIME_ID, type AgentRuntime, type ModelRef, type PlatformQuota, type ProviderConfig, type QuotaOverview, type QuotaWindow } from "@opendots/contracts";
import { allRuntimes } from "@opendots/core";
import type { Clock, ReadStore } from "../types.ts";
import { UnsupportedQuota } from "./cli.ts";
import { providerProbe } from "./providers.ts";
import { reportedWindows } from "./windows.ts";
import type { ExecutionAccountPin, ExecutionQuotaBinding } from "../execution-selection/select.ts";

const INTERVAL = 600;
const MAX_AGE_MS = 2 * INTERVAL * 1000;
const TIMEOUT_MS = 15_000;
type Dependencies = {
  store: Pick<ReadStore, "get" | "find" | "secretNames" | "settings">;
  clock: Clock;
  open(): boolean;
  redact(text: string): string;
  reveal(name: string): string | null;
  // Stable, non-secret revision metadata only. Never open the vault for a watch.
  credentialRevision?(name: string): string | null;
  runtime(rt: AgentRuntime, signal: AbortSignal): Promise<QuotaWindow[]>;
  /** Must verify the expected login generation before AND after the read on the same app-server. */
  verifiedCodex?(rt: AgentRuntime, signal: AbortSignal): Promise<QuotaWindow[]>;
  request?: typeof fetch;
};
type Target = {
  row: PlatformQuota;
  runtime?: ExecutionAccountPin;
  current?: true;
  subscriptionConfig?: ProviderConfig;
  shared?: string;
  selectionTrusted?: true;
  read?: (signal: AbortSignal) => Promise<QuotaWindow[]>;
};
type Sample = Pick<PlatformQuota, "windows" | "at"> & {
  failed?: "error" | "unsupported";
  attempted: number;
  /** Only identity-bound active reads can authorize selection. Ordinary CLI/report samples cannot. */
  verifiedRevision?: number;
};
const runtimeNames = { codex: "Codex", claude: "Claude", antigravity: "Antigravity", builtin: "内置助手", acp: "ACP" };

function empty(id: string, name: string, platform: string, kind: PlatformQuota["kind"]): PlatformQuota {
  return { id, kind, name, platform, status: "waiting", source: "none", detail: "尚未查询", at: null, windows: [], limitedUntil: null, refreshable: false };
}

function observe(row: PlatformQuota, now: number): PlatformQuota {
  if (!row.at) return row;
  const expired = row.windows.some(w => w.resetsAt && Date.parse(w.resetsAt) <= now);
  if (expired) {
    row.windows = row.windows.map(w => w.resetsAt && Date.parse(w.resetsAt) <= now ? { ...w, remaining: null, unlimited: false } : w);
    row.status = "stale";
    row.detail = "部分窗口已过重置时间，等待新数据";
  } else if (now - Date.parse(row.at) >= MAX_AGE_MS && row.status === "ok") {
    row.status = "stale";
    row.detail = "超过 20 分钟未更新，仅供参考";
  }
  return row;
}

/** Cache only projected numbers in memory. The web and MCP read paths never start a probe. */
export class QuotaService {
  private readonly salt = randomBytes(32);
  private readonly samples = new Map<string, Sample>();
  private readonly versions = new Map<string, number>();
  private timer?: ReturnType<typeof setInterval>;
  private stopped = false;
  private revision = 0;
  private flight?: { controller: AbortController; done: Promise<void>; ids: Set<string>; all: boolean; automatic: boolean };

  private readonly deps: Dependencies;

  constructor(deps: Dependencies) {
    this.deps = deps;
  }

  private id(parts: unknown[]): string {
    return createHmac("sha256", this.salt).update(JSON.stringify(parts)).digest("hex").slice(0, 24);
  }

  private label(name: string): string {
    const label = this.deps.redact(name);
    if (label !== name || /:\/\/|(?:sk-|Bearer\s|@)/i.test(label)) return "已隐藏名称";
    return label.replace(/[\p{Cc}\p{Cf}]/gu, "").trim().slice(0, 80) || "未命名";
  }

  private targets(dotId?: string): Target[] {
    const { store, clock } = this.deps;
    const { providers, codex, approvalReview, info } = store.settings();
    const modelConfig = (model: ModelRef, label: string): ProviderConfig => {
      const configured = providers.find(p => p.provider === model.provider);
      const baseUrl = model.baseUrl ?? configured?.baseUrl ?? null;
      // A model-level URL override cannot repurpose the original provider's key for balance reads.
      const inherit = configured && baseUrl === configured.baseUrl;
      return { label, provider: model.provider, baseUrl, apiKeySecret: model.apiKeySecret ?? (inherit ? configured.apiKeySecret : null) };
    };
    const names = new Set(store.secretNames());
    const provider = (config: ProviderConfig, row: PlatformQuota): Target => {
      const probe = providerProbe(config, this.deps.request);
      if (!probe) return { row: { ...row, status: "unsupported", detail: "此接口暂无受支持的官方余额查询" } };
      if (row.kind === "provider") row.platform = probe.platform;
      const secret = config.apiKeySecret;
      if (!secret || !names.has(secret)) {
        return { row: { ...row, status: "unavailable", detail: "未配置可用的密钥库引用，不读取环境变量" } };
      }
      row.refreshable = true;
      row.detail = probe.platform + " · 账户查询";
      return {
        row, subscriptionConfig: config, shared: this.id([probe.platform, secret, this.versions.get(secret)]), selectionTrusted: true,
        read: signal => {
          const key = this.deps.reveal(secret);
          if (!key) throw new Error("密钥不可用");
          return probe.read(key, signal);
        },
      };
    };

    const dots = store.find("dots", {});
    const current = dotId ? dots.find(d => d.id === dotId && !d.archivedAt) : undefined;
    const brain = current?.brain;
    const runtimes = allRuntimes(store, clock.now());
    const registered = new Set(store.find("agentRuntimes", {}).map(rt => rt.id));
    const targets: Target[] = runtimes.map((rt): Target => {
      const local = rt.source !== "machine" && !rt.machineId;
      const api = rt.builtin?.model ? modelConfig(rt.builtin.model, rt.name) : rt.modelApi
        ? { label: rt.name, provider: "", baseUrl: rt.modelApi.upstreamUrl, apiKeySecret: rt.modelApi.secretName } : null;
      const secret = api?.apiKeySecret;
      // Include both identity and current configuration, including updatedAt/probedAt. A late
      // result must not become a sample for a different probe, account or configuration.
      // Legacy synthetic builtins receive fresh timestamps on each read; they have no
      // persisted identity probe. Keep their display cache stable without trusting it.
      const identity = registered.has(rt.id) ? rt : { ...rt, createdAt: null, updatedAt: null };
      const id = this.id([identity, api, secret && this.versions.get(secret), rt.id === CODEX_RUNTIME_ID && codex]);
      const row = empty(id, this.label(rt.name), runtimeNames[rt.kind], "runtime");
      if (!rt.enabled) return { row: { ...row, status: "disabled", detail: "执行器已停用" } };
      const { state, probedAt } = rt.status;
      const account = store.get("accounts", rt.accountId);
      // A sample made before reconfiguration or a new login check cannot identify the current account.
      const since = Math.max(Date.parse(rt.updatedAt), probedAt ? Date.parse(probedAt) : 0);
      if (account?.limitedUntil && account.limitObservation && Date.parse(account.limitedUntil) > clock.nowMs()
          && Date.parse(account.limitObservation.at) >= since
          && account.limitObservation.loginGeneration === (rt.status.loginGeneration ?? null)) {
        row.limitedUntil = account.limitedUntil;
      }
      const upstream = local && api ? provider(api, row) : null;
      if (upstream && (upstream.read || rt.kind !== "claude")) return upstream;
      if (state === "not_installed" || state === "needs_auth") {
        return { row: { ...row, status: "unavailable", detail: state === "needs_auth" ? "执行器需要登录" : "未安装执行器" } };
      }
      let read: Target["read"];
      let selectionTrusted: Target["selectionTrusted"];
      if (local && rt.id === CODEX_RUNTIME_ID) {
        row.detail = "Codex 当前登录 · 尚未主动查询";
        const snapshot = structuredClone(rt);
        const verified = this.deps.verifiedCodex;
        if (verified && snapshot.status.loginGeneration) {
          selectionTrusted = true;
          read = signal => verified(snapshot, signal);
        } else read = signal => this.deps.runtime(snapshot, signal);
      } else if (local && rt.kind === "antigravity" && rt.antigravity?.auth === "oauth") {
        row.detail = "本机 agy 登录，可能与隔离会话不同";
        read = signal => this.deps.runtime(rt, signal);
      } else if (rt.kind === "claude" || !local) {
        row.detail = local ? "等待 Claude 在工作会话中上报" : "仅接收远端会话上报";
      } else {
        row.status = "unsupported";
        row.detail = "执行器未提供可读取的额度";
      }
      row.refreshable = !!read;
      const snapshot = account?.lastSnapshot;
      if (snapshot && Date.parse(snapshot.at) >= since && (rt.kind === "codex" || rt.kind === "claude")) {
        const windows = reportedWindows(rt.kind, snapshot, clock.nowMs());
        if (windows.length) {
          Object.assign(row, { windows, status: "ok", at: snapshot.at, source: "reported", detail: "工作会话最近上报，可能只含部分窗口" });
        }
      }
      if (upstream && !row.windows.length) return upstream;
      return { row, ...(read && { read }), ...(selectionTrusted && { selectionTrusted }) };
    }).map((target, index) => ({ ...target, runtime: { runtimeId: runtimes[index]!.id,
      accountId: runtimes[index]!.accountId, loginGeneration: runtimes[index]!.status.loginGeneration ?? null } }));
    if (brain && brain.kind !== "api") {
      const index = runtimes.findIndex(rt => rt.id === brain.runtimeId && rt.kind === brain.kind && rt.source !== "machine" && !rt.machineId);
      if (targets[index]) targets[index].current = true;
    }
    const configured = [...providers];
    const identity = (p: ProviderConfig) => JSON.stringify([p.provider, p.baseUrl, p.apiKeySecret]);
    const seen = new Set(configured.map(identity));
    const addModel = (model: ModelRef | null, label: string) => {
      if (!model) return;
      const config = modelConfig(model, label);
      const key = identity(config);
      if (!seen.has(key)) {
        seen.add(key);
        configured.push(config);
      }
      return key;
    };
    addModel(info.model, "信息搜集");
    if (approvalReview.enabled) addModel(approvalReview.model, "自动审核");
    let currentKey: string | undefined;
    for (const dot of dots) {
      if (dot.archivedAt || dot.brain.kind !== "api") continue;
      const key = addModel(dot.model, dot.name + " · 专用模型");
      if (dot === current) currentKey = key;
    }
    // Use the same credential and endpoint rules as probes. Only the opaque row ID leaves the service.
    const selected = currentKey ? configured.findIndex(config => identity(config) === currentKey) : -1;
    configured.forEach((config, index) => {
      const id = this.id(["provider", index, config.provider, config.baseUrl, config.apiKeySecret, config.apiKeySecret && this.versions.get(config.apiKeySecret)]);
      const target = provider(config, empty(id, this.label(config.label || config.provider), this.label(config.provider), "provider"));
      if (index === selected) target.current = true;
      targets.push(target);
    });
    return targets;
  }

  overview(dotId?: string): QuotaOverview {
    const { clock, store } = this.deps;
    const active = !this.stopped && this.deps.open();
    let currentId: string | null = null;
    const items = active ? this.targets(dotId).map(({ row, current }) => {
      if (current) currentId = row.id;
      return this.project(row);
    }) : [];
    return { at: clock.now(), automatic: active && store.settings().quotaAutoRefresh, refreshing: !!this.flight, intervalSeconds: INTERVAL, items,
      ...(dotId !== undefined && { currentId }) };
  }

  /** Runtime display IDs deliberately expire on restart. A watch must
   * instead remain bound to the same account, endpoint and login/credential
   * generation. Expose only a digest, never the identity inputs. */
  watchOverview(): PlatformQuota[] {
    if (this.stopped || !this.deps.open()) return [];
    const rows = new Map<string, PlatformQuota>();
    for (const target of this.targets()) {
      const rt = target.runtime;
      const config = target.subscriptionConfig;
      const revision = config?.apiKeySecret && this.deps.credentialRevision?.(config.apiKeySecret);
      // A display-only session without a verified account generation may
      // still be shown on the quota page, but cannot back a persistent rule.
      if (config ? !revision : !rt?.loginGeneration || target.row.status === "unavailable") continue;
      if (target.row.status === "disabled" || target.row.status === "unsupported") continue;
      const identity = rt && this.deps.store.get("agentRuntimes", rt.runtimeId);
      const key = [rt, identity?.kind, identity?.machineId, identity?.createdAt, target.row.platform,
        config?.provider, config?.baseUrl, config?.apiKeySecret, revision];
      const id = createHash("sha256").update(JSON.stringify(key)).digest("hex");
      rows.set(id, { ...this.project(target.row), id });
    }
    return [...rows.values()];
  }

  /** Same passive cache as web/MCP. Identity joins stay server-side; no probe or secret read. */
  selectionOverview(): ExecutionQuotaBinding[] {
    if (this.stopped || !this.deps.open()) return [];
    return this.targets().flatMap(target => target.runtime ? [{ ...target.runtime,
      sharedAccountKey: target.shared ?? this.id(["runtime-account", target.runtime.accountId, target.runtime.loginGeneration]),
      quota: this.selectionQuota(target),
    }] : []);
  }

  private selectionQuota(target: Target): PlatformQuota {
    const cached = this.samples.get(target.row.id);
    // Passive notifications lack an originating account/generation. Their timestamp does
    // not prove identity, even when it is newer than the current login probe. Display them
    // normally in overview(), but never relabel them as this runtime's selection evidence.
    const row: PlatformQuota = { ...target.row, at: null, windows: [], source: "none" };
    if (target.selectionTrusted && cached && !cached.failed && cached.verifiedRevision === this.revision && cached.at) {
      Object.assign(row, { at: cached.at, windows: cached.windows, source: "official", status: "ok", detail: "当前账户与配置核验通过的官方主动样本" });
    } else if (!["disabled", "unavailable", "unsupported"].includes(row.status)) {
      row.status = "waiting";
      row.detail = "尚无可证明当前账户与登录代次的官方主动样本；会话上报和未核验 CLI 读数仅供展示";
    }
    return structuredClone(observe(row, this.deps.clock.nowMs()));
  }

  private project(row: PlatformQuota): PlatformQuota {
      const cached = this.samples.get(row.id);
      if (row.refreshable && cached) {
        // Passive notifications may be sparse and lack stable bucket identifiers. A newer
        // observation wins as a whole rather than silently mixing windows from different reads.
        const newer = row.at && cached.at && row.at > cached.at;
        if (cached.at && !newer) {
          Object.assign(row, { at: cached.at, windows: cached.windows, status: "ok", source: "official",
            detail: row.platform === "Antigravity" ? "本机 agy 登录，可能与隔离会话不同" : "官方接口最近返回" });
        }
        if (cached.failed && (!row.at || Date.parse(row.at) <= cached.attempted)) {
          row.status = row.at ? "stale" : cached.failed;
          row.detail = cached.failed === "unsupported" ? "当前 CLI 不支持独立额度查询" :
            row.at ? "刷新失败，保留上次结果" : "未能读取额度，请检查登录、网络与接口权限";
        }
      }
      return structuredClone(observe(row, this.deps.clock.nowMs()));
  }

  /** Called only after a committed settings change or when the startup gate opens. */
  sync(): void {
    if (this.stopped || !this.deps.open()) return;
    if (!this.deps.store.settings().quotaAutoRefresh) {
      clearInterval(this.timer);
      this.timer = undefined;
      if (this.flight?.automatic) this.flight.controller.abort();
    } else if (!this.timer) {
      const poll = () => { void this.refresh(undefined, true).catch(() => {}); };
      this.timer = setInterval(poll, INTERVAL * 1000).unref();
      poll();
    }
  }

  changed(secret?: string): void {
    this.revision++;
    if (secret) this.versions.set(secret, (this.versions.get(secret) ?? 0) + 1);
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.timer);
    this.flight?.controller.abort();
    this.samples.clear();
    this.versions.clear();
  }

  async refresh(id?: string, automatic = false): Promise<void> {
    if (this.stopped || !this.deps.open() || (automatic && !this.deps.store.settings().quotaAutoRefresh)) return;
    const previous = this.flight;
    if (previous) {
      await previous.done;
      if (!previous.controller.signal.aborted && (id ? previous.ids.has(id) : previous.all)) return;
      return this.refresh(id, automatic);
    }
    const targets = this.targets();
    const present = new Set(targets.map(t => t.row.id));
    for (const key of this.samples.keys()) if (!present.has(key)) this.samples.delete(key);
    const queue = targets.filter(t => t.read && (!id || id === t.row.id));
    if (!queue.length) return;
    const controller = new AbortController();
    const ids = new Set(queue.map(t => t.row.id));
    const reads = new Map<string, { promise: Promise<QuotaWindow[]>; revision: number }>();
    const worker = async () => {
      while (queue.length && !controller.signal.aborted) {
        const key = queue.shift()!.row.id;
        const previous = this.samples.get(key);
        if (previous && !previous.failed && this.deps.clock.nowMs() - previous.attempted < 10_000) continue;
        // Re-resolve just before reading: settings, login and secret may change while queued.
        const target = this.targets().find(t => t.row.id === key);
        if (!target?.read || !this.deps.open()) continue;
        const startedRevision = this.revision;
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(TIMEOUT_MS)]);
        try {
          const pending = target.shared && reads.get(target.shared);
          const read = pending || { promise: target.read(signal), revision: startedRevision };
          if (target.shared) reads.set(target.shared, read);
          const windows = await read.promise;
          signal.throwIfAborted();
          if (!windows.some(w => w.remaining !== null || w.unlimited)) throw new Error("无有效数据");
          const current = this.targets().find(t => t.row.id === key);
          const verified = target.selectionTrusted && current?.selectionTrusted &&
            read.revision === startedRevision && this.revision === startedRevision && this.deps.open();
          this.samples.set(key, { windows: structuredClone(windows), at: this.deps.clock.now(), attempted: this.deps.clock.nowMs(),
            ...(verified && { verifiedRevision: startedRevision }) });
        } catch (error) {
          if (!controller.signal.aborted) this.samples.set(key, {
            at: previous?.at ?? null, windows: previous?.windows ?? [], attempted: this.deps.clock.nowMs(),
            failed: error instanceof UnsupportedQuota ? "unsupported" : "error",
          });
        }
      }
    };
    const done = Promise.all(Array.from({ length: Math.min(3, queue.length) }, () => Promise.resolve().then(worker))).then(() => {}).finally(() => {
      this.flight = undefined;
    });
    this.flight = { done, controller, ids, automatic, all: !id };
    await done;
  }
}
