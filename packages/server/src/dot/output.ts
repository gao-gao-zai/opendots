// SPDX-License-Identifier: GPL-3.0-or-later
import type { DotOutputFrame } from "@opendots/contracts";
import { heldTailStart } from "../secrets/output-redact.ts";

export interface DotOutputSource {
  snapshot(): DotOutputFrame[];
  subscribe(listener: (frame: DotOutputFrame) => void): () => void;
}

export interface DotOutputSink {
  update(frame: Pick<DotOutputFrame, "dotId" | "sessionId" | "streamId" | "text">): void;
  complete(streamId: string, ordinal: number | null): void;
  discard(dotId: string): void;
}

/** 只保留每个 Dot 当前的回答；与正式消息共用脱敏规则，跨片段的密钥前缀暂不发出。 */
export class DotOutputFeed implements DotOutputSource, DotOutputSink {
  private readonly active = new Map<string, DotOutputFrame>();
  private readonly listeners = new Set<(frame: DotOutputFrame) => void>();
  private readonly deps: { redactText(text: string): string; secretValues(): readonly string[] };
  private readonly pending = new Map<string, { timer: ReturnType<typeof setTimeout>; latest: DotOutputFrame | null }>();

  constructor(deps: { redactText(text: string): string; secretValues(): readonly string[] }) {
    this.deps = deps;
  }

  update(input: Pick<DotOutputFrame, "dotId" | "sessionId" | "streamId" | "text">): void {
    const text = this.deps.redactText(input.text);
    // odt_/ods_ 按格式脱敏，不在 secretValues 中；完整令牌到齐以前连它的尾部前缀也暂不发送。
    const platformPrefix = /(?:o|od|od[ts](?:_[A-Za-z0-9_-]{0,42})?)$/.exec(text);
    const cut = Math.min(heldTailStart(text, this.deps.secretValues()), platformPrefix?.index ?? text.length);
    const frame: DotOutputFrame = { ...input, text: text.slice(0, cut).slice(-200_000), status: "streaming", ordinal: null };
    const prev = this.active.get(input.dotId);
    if (prev?.streamId === frame.streamId && prev.text === frame.text) return;
    this.active.set(input.dotId, frame);
    const pending = this.pending.get(input.dotId);
    if (pending) {
      pending.latest = frame;
      return;
    }
    // 首片立即显示，之后最多每 50ms 合并一次，避免每个 token 都发送整段正文。
    const batch = { timer: setTimeout(() => {
      this.pending.delete(input.dotId);
      if (batch.latest) this.publish(batch.latest);
    }, 50), latest: null as DotOutputFrame | null };
    batch.timer.unref();
    this.pending.set(input.dotId, batch);
    this.publish(frame);
  }

  complete(streamId: string, ordinal: number | null): void {
    for (const [dotId, frame] of this.active) {
      if (frame.streamId !== streamId) continue;
      this.active.delete(dotId);
      this.cancelPending(dotId);
      this.publish({ ...frame, status: ordinal === null ? "discarded" : "complete", ordinal });
      return;
    }
  }

  discard(dotId: string): void {
    const frame = this.active.get(dotId);
    if (!frame) return;
    this.active.delete(dotId);
    this.cancelPending(dotId);
    this.publish({ ...frame, text: "", status: "discarded", ordinal: null });
  }

  snapshot(): DotOutputFrame[] {
    return [...this.active.values()];
  }

  subscribe(listener: (frame: DotOutputFrame) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private publish(frame: DotOutputFrame): void {
    for (const listener of this.listeners) {
      try {
        listener(frame);
      } catch {
        // 一个网页断开不能影响 Dot 或其他订阅方。
      }
    }
  }

  private cancelPending(dotId: string): void {
    const pending = this.pending.get(dotId);
    if (pending) clearTimeout(pending.timer);
    this.pending.delete(dotId);
  }
}
