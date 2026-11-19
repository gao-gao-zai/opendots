// SPDX-License-Identifier: GPL-3.0-or-later
// 倒计时：服务端说"还要等 ms 毫秒"（m5-spec 9.10 的 retryAfterMs），从拿到的那一刻起倒数，到 0 停。
// stamp 变了（重新拿到一次）就从新的 ms 起算。
import { useEffect, useState } from "react";

const TICK_MS = 250;

export function useCountdown(ms: number, stamp: unknown): number {
  const [until, setUntil] = useState(() => Date.now() + Math.max(0, ms));
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = Date.now();
    setUntil(t + Math.max(0, ms));
    setNow(t);
  }, [ms, stamp]);
  const left = Math.max(0, until - now);
  const running = left > 0;
  useEffect(() => {
    if (!running) return;
    const h = window.setInterval(() => setNow(Date.now()), TICK_MS);
    return () => window.clearInterval(h);
  }, [running, until]);
  return left;
}
