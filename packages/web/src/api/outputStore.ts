// SPDX-License-Identifier: GPL-3.0-or-later
// 命令输出等流式增量（D-145）：只走内存和 SSE，不入库，断线不补发。
// 按条目编号攒起来给正在看的页面；每条只留最后一段，条目数量也有上限。
import { useSyncExternalStore } from "react";

export interface OutputFrame {
  agentId: string;
  itemId: string;
  chunk: string;
  stream: string;
}

export interface OutputStoreOptions {
  /** 每条条目最多保留的字符数。 */
  maxChars?: number;
  /** 最多保留多少条条目（按最近更新淘汰）。 */
  maxItems?: number;
}

export class OutputStore {
  private readonly texts = new Map<string, string>();
  private readonly listeners = new Map<string, Set<() => void>>();
  private readonly maxChars: number;
  private readonly maxItems: number;

  constructor(opts: OutputStoreOptions = {}) {
    this.maxChars = opts.maxChars ?? 200_000;
    this.maxItems = opts.maxItems ?? 64;
  }

  append(frame: OutputFrame): void {
    const prev = this.texts.get(frame.itemId) ?? "";
    let next = prev + frame.chunk;
    if (next.length > this.maxChars) next = next.slice(next.length - this.maxChars);
    // 重新插入，让 Map 的顺序就是最近更新的顺序。
    this.texts.delete(frame.itemId);
    this.texts.set(frame.itemId, next);
    while (this.texts.size > this.maxItems) {
      const oldest = this.texts.keys().next().value;
      if (oldest === undefined) break;
      this.texts.delete(oldest);
      this.notify(oldest);
    }
    this.notify(frame.itemId);
  }

  get(itemId: string): string {
    return this.texts.get(itemId) ?? "";
  }

  clear(): void {
    const ids = [...this.texts.keys()];
    this.texts.clear();
    for (const id of ids) this.notify(id);
  }

  subscribe(itemId: string, listener: () => void): () => void {
    let set = this.listeners.get(itemId);
    if (!set) {
      set = new Set();
      this.listeners.set(itemId, set);
    }
    set.add(listener);
    return () => {
      const s = this.listeners.get(itemId);
      if (!s) return;
      s.delete(listener);
      if (s.size === 0) this.listeners.delete(itemId);
    };
  }

  private notify(itemId: string): void {
    const set = this.listeners.get(itemId);
    if (set) for (const l of Array.from(set)) l();
  }
}

export function useLiveOutput(store: OutputStore, itemId: string): string {
  return useSyncExternalStore(
    (cb) => store.subscribe(itemId, cb),
    () => store.get(itemId),
    () => "",
  );
}
