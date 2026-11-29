// SPDX-License-Identifier: GPL-3.0-or-later
// review helper (copied from runtime.test.ts setup)
import type { Delivery, DotMessage, DotSession } from "@opendots/contracts";
import { CoreHost, codexReady, createCodexDot } from "../testing/core-host.ts";
import { CollectingLogger } from "../testing/faux.ts";
import { FakeBrainDriver, StepTimers } from "../testing/fake-brain.ts";
import { ExternalDotRuntime, type DotMcpBinding, type ExternalRuntimeDeps } from "./runtime.ts";

export interface Env {
  host: CoreHost;
  dotId: string;
  driver: FakeBrainDriver;
  timers: StepTimers;
  logger: CollectingLogger;
  rt: ExternalDotRuntime;
  issued: DotMcpBinding[];
  revoked: string[];
  deps: ExternalRuntimeDeps;
  send(text: string): string;
  settle(): Promise<void>;
  session(): DotSession;
  messages(): DotMessage[];
  delivery(id: string): Delivery;
  restart(): Promise<ExternalDotRuntime>;
}

export async function setup(opts: { driver?: FakeBrainDriver; deps?: Partial<ExternalRuntimeDeps>; settings?: Record<string, unknown> } = {}): Promise<Env> {
  const host = new CoreHost();
  codexReady(host);
  if (opts.settings) host.run("user", { type: "settings.update", payload: { patch: opts.settings } } as never);
  const dotId = createCodexDot(host);
  const driver = opts.driver ?? new FakeBrainDriver("codex");
  const timers = new StepTimers();
  const logger = new CollectingLogger();
  const issued: DotMcpBinding[] = [];
  const revoked: string[] = [];
  let bytes = 0;
  const deps: ExternalRuntimeDeps = {
    sink: host,
    store: host.store,
    clock: host.clock,
    ids: host.ids,
    randomBytes: (n) => new Uint8Array(n).fill(++bytes),
    driver: (kind) => (kind === driver.kind ? driver : null),
    tools: { workspaceRead: async () => "", docDiff: async () => ({ text: "", nextOffset: null }), readTextFile: async () => "" },
    mcp: {
      url: () => "http://127.0.0.1:7999/dot-mcp",
      issue: (b) => {
        issued.push(b);
        return `tok${issued.length}`;
      },
      revoke: (id) => {
        revoked.push(id);
      },
    },
    dirs: async (id, kind) => ({ cwd: `/data/dots/${id}/${kind}/work`, stateDir: `/data/dots/${id}/${kind}`, tmpDir: `/data/dots/${id}/${kind}/tmp` }),
    denyRead: () => ["/data/secrets"],
    dotCommands: (sessionId, since) => host.dotCommands(sessionId, since),
    timers,
    logger,
    retryDelaysMs: [1000, 2000],
    ...opts.deps,
  };
  const env: Env = {
    host,
    dotId,
    driver,
    timers,
    logger,
    rt: new ExternalDotRuntime(dotId, deps),
    issued,
    revoked,
    deps,
    send(text) {
      const out = host.run("user", { type: "dot.message.send", payload: { dotId, text } } as never);
      return (out.result as { deliveryId: string }).deliveryId;
    },
    async settle() {
      for (let i = 0; i < 4; i++) {
        await new Promise((r) => setTimeout(r, 1));
        await Promise.race([env.rt.whenSettled(), new Promise((r) => setTimeout(r, 20))]);
      }
    },
    session() {
      const d = host.store.get("dots", dotId)!;
      return host.store.get("dotSessions", d.currentSessionId!)!;
    },
    messages() {
      return host.store.find("dotMessages", { sessionId: env.session().id }, { orderBy: "ordinal" });
    },
    delivery(id) {
      return host.store.get("deliveries", id)!;
    },
    async restart() {
      await env.rt.stop({ crash: true });
      env.rt = new ExternalDotRuntime(dotId, deps);
      return env.rt;
    },
  };
  host.subscribe((e) => {
    if (e.body.type === "dot.updated" && e.body.payload.id === dotId) void env.rt.reconcile();
    if (e.body.type === "delivery.updated" && e.body.payload.dotId === dotId && e.body.payload.status === "pending") env.rt.deliver();
  });
  await env.rt.rotate(null);
  await env.settle();
  return env;
}

export function usage(contextTokens: number) {
  return { type: "usage", quality: "exact", contextTokens, inputTokens: 100, outputTokens: 20, cacheReadTokens: 5, cacheWriteTokens: 0, window: 200_000, autoCompactLimit: 180_000 } as const;
}
