// SPDX-License-Identifier: GPL-3.0-or-later
// Dot 回答的临时快照：不拼接增量，重连快照替换旧内容；正式消息仍由查询缓存负责。
import { useSyncExternalStore } from "react";
import type { DotOutputFrame, DotOutputUpdate } from "@opendots/contracts";

const EMPTY: readonly DotOutputFrame[] = Object.freeze([]);
const sessionKey = (dotId: string, sessionId: string) => JSON.stringify([dotId, sessionId]);
const streamKey = (item: DotOutputFrame) => JSON.stringify([item.dotId, item.sessionId, item.streamId]);
const sameFrame = (a: DotOutputFrame, b: DotOutputFrame) =>
  a.dotId === b.dotId && a.sessionId === b.sessionId && a.streamId === b.streamId && a.text === b.text && a.status === b.status && a.ordinal === b.ordinal;

export interface DotOutputStoreOptions {
  maxChars?: number;
  maxStreams?: number;
}

export class DotOutputStore {
  private readonly items = new Map<string, DotOutputFrame>();
  private readonly sessions = new Map<string, readonly DotOutputFrame[]>();
  private readonly listeners = new Map<string, Set<() => void>>();
  private readonly maxChars: number;
  private readonly maxStreams: number;

  constructor(opts: DotOutputStoreOptions = {}) {
    this.maxChars = Math.max(1, opts.maxChars ?? 200_000);
    this.maxStreams = Math.max(1, opts.maxStreams ?? 64);
  }

  apply(update: DotOutputUpdate): void {
    const affected = new Set<string>();
    if (update.type === "snapshot") {
      for (const item of this.items.values()) affected.add(sessionKey(item.dotId, item.sessionId));
      this.items.clear();
    }
    for (const item of update.type === "snapshot" ? update.items : [update.item]) {
      const key = streamKey(item);
      if (item.status === "discarded") {
        if (this.items.delete(key)) affected.add(sessionKey(item.dotId, item.sessionId));
        continue;
      }
      const next = { ...item, text: item.text.slice(-this.maxChars) };
      const previous = this.items.get(key);
      if (previous && sameFrame(previous, next)) continue;
      // Map 保留初次出现的顺序，更新前面的回复不会把它移动到后面的回复之后。
      this.items.set(key, next);
      affected.add(sessionKey(item.dotId, item.sessionId));
    }
    while (this.items.size > this.maxStreams) {
      const oldest = this.items.entries().next().value;
      if (!oldest) break;
      this.items.delete(oldest[0]);
      affected.add(sessionKey(oldest[1].dotId, oldest[1].sessionId));
    }
    for (const key of affected) {
      const next = [...this.items.values()].filter((item) => sessionKey(item.dotId, item.sessionId) === key);
      const previous = this.sessions.get(key) ?? EMPTY;
      if (previous.length === next.length && previous.every((item, i) => sameFrame(item, next[i]!))) continue;
      if (next.length) this.sessions.set(key, next);
      else this.sessions.delete(key);
      for (const listener of this.listeners.get(key) ?? []) listener();
    }
  }

  get(dotId: string, sessionId: string): readonly DotOutputFrame[] {
    return this.sessions.get(sessionKey(dotId, sessionId)) ?? EMPTY;
  }

  /** Counts only: lifecycle evidence must not expose conversation bodies/IDs. */
  diagnostics(): { streams: number; sessions: number; subscribedSessions: number; listeners: number; chars: number } {
    return {
      streams: this.items.size,
      sessions: this.sessions.size,
      subscribedSessions: this.listeners.size,
      listeners: [...this.listeners.values()].reduce((sum, listeners) => sum + listeners.size, 0),
      chars: [...this.items.values()].reduce((sum, item) => sum + item.text.length, 0),
    };
  }

  subscribe(dotId: string, sessionId: string, listener: () => void): () => void {
    const key = sessionKey(dotId, sessionId);
    let listeners = this.listeners.get(key);
    if (!listeners) {
      listeners = new Set();
      this.listeners.set(key, listeners);
    }
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.listeners.delete(key);
    };
  }
}

export function useDotOutput(store: DotOutputStore, dotId: string, sessionId: string): readonly DotOutputFrame[] {
  return useSyncExternalStore(
    (listener) => store.subscribe(dotId, sessionId, listener),
    () => store.get(dotId, sessionId),
    () => store.get(dotId, sessionId),
  );
}
