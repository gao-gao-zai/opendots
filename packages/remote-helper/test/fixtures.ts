// SPDX-License-Identifier: GPL-3.0-or-later
// 测试用：内存里接起来的一对 Mux（本机 ↔ 助手），和合格的 HELLO 样本。
import { once } from "node:events";
import { PassThrough } from "node:stream";
import { type HeartbeatOptions, type HelperHello, LIMITS, type LocalHello, Mux, PROTOCOL_VERSION } from "../src/protocol/index.ts";

export const INSTANCE = "0123456789abcdef0123456789abcdef";
export const NONCE = "fedcba9876543210fedcba9876543210";

export function localHello(over: Partial<LocalHello> = {}): LocalHello {
  return {
    protocol: PROTOCOL_VERSION,
    instanceId: INSTANCE,
    limits: { ...LIMITS },
    settings: { paths: {}, proxy: {}, inheritEnv: [] },
    claudeRunnerHash: null,
    keepTmp: { agents: [], runs: [] },
    ...over,
  };
}

export function helperHello(over: Partial<HelperHello> = {}): HelperHello {
  return {
    protocol: PROTOCOL_VERSION,
    helperVersion: "a".repeat(64),
    bootId: "b".repeat(32),
    identity: { machineIdHash: "c".repeat(64), uid: 1000 },
    isolation: "pgroup",
    forwardPort: null,
    cleanup: { gone: [], stuck: [], unknown: [] },
    ...over,
  };
}

export interface Pair {
  local: Mux;
  helper: Mux;
  /** 本机 → 助手。 */
  l2h: PassThrough;
  /** 助手 → 本机。 */
  h2l: PassThrough;
  logs: string[];
}

export function pair(opts: { localHeartbeat?: HeartbeatOptions | null; helperHeartbeat?: HeartbeatOptions | null } = {}): Pair {
  const l2h = new PassThrough();
  const h2l = new PassThrough();
  const logs: string[] = [];
  const local = new Mux({ role: "local", input: h2l, output: l2h, heartbeat: opts.localHeartbeat ?? null, log: (l) => logs.push(`local: ${l}`) });
  const helper = new Mux({ role: "helper", input: l2h, output: h2l, heartbeat: opts.helperHeartbeat ?? null, log: (l) => logs.push(`helper: ${l}`) });
  return { local, helper, l2h, h2l, logs };
}

/** 两边握手。 */
export async function handshake(p: Pair): Promise<void> {
  p.helper.once("hello", () => p.helper.sendHello(helperHello()));
  const got = once(p.local, "hello");
  p.local.sendHello(localHello());
  await got;
}

/** 等一会儿让流里的数据走完。 */
export const tick = (ms = 5): Promise<void> => new Promise((r) => setTimeout(r, ms));
