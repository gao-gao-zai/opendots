// SPDX-License-Identifier: GPL-3.0-or-later
// 时间：显示"今天 09:13"这样的写法，悬停看完整时间（pages/dots/time.ts）。clock 只写时分（同一天里的事件）。
import { clockTime, friendlyTime, fullTime } from "./time.ts";

export function When({ iso, clock, className }: { iso: string | null | undefined; clock?: boolean; className?: string }) {
  if (!iso) return <span className="muted">—</span>;
  return (
    <time className={className} dateTime={iso} title={fullTime(iso)}>
      {clock ? clockTime(iso) : friendlyTime(iso)}
    </time>
  );
}
