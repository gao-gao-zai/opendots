// SPDX-License-Identifier: GPL-3.0-or-later
// 模型接口代理的令牌（m4-spec 9.2 第 1、5 条，D-269）：每代进程一个，绑定 owner（Agent，或者外部大脑的 Dot 会话）、这一代和所在条目，
// 只在内存里（第 13.2 节：不落库）。外部智能体拿到的是令牌，真密钥只在代理转发时从密钥库取。
import { createHash, randomBytes } from "node:crypto";

/**
 * 里程碑 5（m5-spec 4.11）：代理令牌绑定的对象推广到外部大脑的 Dot。Dot 会话结束、Dot 暂停或删除时作废；
 * 代理按 owner 记用量、计数和挡请求（第 2.15、6.5 节）。Claude 的 Dot 驱动（B 块）用 issueFor 发令牌，会话结束时 revokeOwner，
 * Dot 删除、换大脑时 revokeDot。
 */
export type ProxyOwner = { owner: "agent"; agentId: string } | { owner: "dot"; dotId: string; dotSessionId: string };

/** 按 owner 的绑定：哪一代进程、所在条目（Dot 的是大脑条目）。 */
export type ProxyOwnerBinding = ProxyOwner & { generation: number; runtimeId: string };

/** 代理令牌的绑定（就是 ProxyOwnerBinding；Agent 的带 agentId，Dot 的带 dotId、dotSessionId）。 */
export type ProxyBinding = ProxyOwnerBinding;

/** 同一个 owner 的令牌归在一起：Agent 按编号，Dot 按会话（dotId 另外核对）。 */
export function ownerKey(o: ProxyOwner): string {
  return o.owner === "agent" ? `agent:${o.agentId}` : `dot:${o.dotSessionId}`;
}

type Entry = ProxyOwnerBinding & { key: string; token: string; hash: string };

function bindingOf(e: Entry): ProxyOwnerBinding {
  return e.owner === "agent"
    ? { owner: "agent", agentId: e.agentId, generation: e.generation, runtimeId: e.runtimeId }
    : { owner: "dot", dotId: e.dotId, dotSessionId: e.dotSessionId, generation: e.generation, runtimeId: e.runtimeId };
}

/** 作废过的令牌再留多少个给脱敏用（令牌作废后没用了，只是别让它出现在日志和事件里）。 */
const REVOKED_KEEP = 64;

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export class ProxyTokens {
  readonly #byHash = new Map<string, Entry>();
  readonly #revoked: string[] = [];
  readonly #onRevoke = new Set<(hash: string) => void>();
  readonly #random: (n: number) => Uint8Array;
  #version = 0;

  constructor(opts: { randomBytes?: (n: number) => Uint8Array } = {}) {
    this.#random = opts.randomBytes ?? ((n) => new Uint8Array(randomBytes(n)));
  }

  /**
   * 给一个 Agent 的一代进程发令牌（32 字节随机数的十六进制）。同一个 Agent、同一代、同一个条目重复调用返回同一个；
   * 新的一代作废这个 Agent 以前各代的令牌。就是 issueFor 的 Agent 写法。
   */
  issue(agentId: string, generation: number, runtimeId: string): string {
    return this.issueFor({ owner: "agent", agentId, generation, runtimeId });
  }

  /**
   * 按 owner 发令牌（m5-spec 4.11）：和 issue 一样，推广到 owner。同一个 owner、同一代、同一个条目重复调用返回同一个；
   * 作废同一个 owner 里代数不比它大的旧令牌。Dot 的"同一个 owner"指同一个 dotId 加同一个 dotSessionId。
   */
  issueFor(binding: ProxyOwnerBinding): string {
    const key = ownerKey(binding);
    const { generation, runtimeId } = binding;
    for (const e of this.#byHash.values()) {
      if (e.key !== key || (e.owner === "dot" && binding.owner === "dot" && e.dotId !== binding.dotId)) continue;
      if (e.generation === generation && e.runtimeId === runtimeId) return e.token;
      if (e.generation <= generation) this.#revoke(e);
    }
    const token = Buffer.from(this.#random(32)).toString("hex");
    const hash = hashToken(token);
    const owner: ProxyOwnerBinding =
      binding.owner === "agent"
        ? { owner: "agent", agentId: binding.agentId, generation, runtimeId }
        : { owner: "dot", dotId: binding.dotId, dotSessionId: binding.dotSessionId, generation, runtimeId };
    this.#byHash.set(hash, { ...owner, key, token, hash });
    this.#version += 1;
    return token;
  }

  /** 按令牌找绑定；作废了或不认识返回 null。 */
  lookup(token: string): (ProxyOwnerBinding & { hash: string }) | null {
    if (!token) return null;
    const e = this.#byHash.get(hashToken(token));
    return e ? { ...bindingOf(e), hash: e.hash } : null;
  }

  /** 这代进程结束了：作废它的令牌。 */
  revokeGeneration(agentId: string, generation: number): void {
    const key = ownerKey({ owner: "agent", agentId });
    for (const e of this.#byHash.values()) if (e.key === key && e.generation === generation) this.#revoke(e);
  }

  /** Agent 停止、归档、关闭空闲进程：作废它所有的令牌。 */
  revokeAgent(agentId: string): void {
    const key = ownerKey({ owner: "agent", agentId });
    for (const e of this.#byHash.values()) if (e.key === key) this.#revoke(e);
  }

  /** 作废这个 owner 的所有令牌（Dot 的：这个 dotId 加这个 dotSessionId；Dot 会话结束时用，m5-spec 4.11、2.12）。 */
  revokeOwner(owner: ProxyOwner): void {
    const key = ownerKey(owner);
    for (const e of this.#byHash.values()) {
      if (e.key !== key || (e.owner === "dot" && owner.owner === "dot" && e.dotId !== owner.dotId)) continue;
      this.#revoke(e);
    }
  }

  /** 作废一个 Dot 所有会话的令牌（Dot 删除、换大脑，m5-spec 4.11）。 */
  revokeDot(dotId: string): void {
    for (const e of this.#byHash.values()) if (e.owner === "dot" && e.dotId === dotId) this.#revoke(e);
  }

  /** 令牌作废时通知（代理据此断开用这个令牌的、还在进行的请求）。 */
  onRevoke(listener: (hash: string) => void): () => void {
    this.#onRevoke.add(listener);
    return () => this.#onRevoke.delete(listener);
  }

  /** 还有效的令牌个数（测试用）。 */
  get size(): number {
    return this.#byHash.size;
  }

  /** 每次发出或作废令牌加一：脱敏器按它判断要不要重建。 */
  get version(): number {
    return this.#version;
  }

  /** 要脱敏的值：还有效的令牌，加上最近作废的一些。 */
  values(): string[] {
    return [...[...this.#byHash.values()].map((e) => e.token), ...this.#revoked];
  }

  #revoke(e: Entry): void {
    if (!this.#byHash.delete(e.hash)) return;
    this.#revoked.push(e.token);
    if (this.#revoked.length > REVOKED_KEEP) this.#revoked.splice(0, this.#revoked.length - REVOKED_KEEP);
    this.#version += 1;
    for (const l of this.#onRevoke) {
      try {
        l(e.hash);
      } catch {
        // 一个监听出错不影响作废（令牌已经删掉了），也不影响别的监听
      }
    }
  }
}
