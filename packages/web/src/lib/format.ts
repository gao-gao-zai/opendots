// SPDX-License-Identifier: GPL-3.0-or-later
// 时间、大小、编号的显示格式。

const two = (n: number) => String(n).padStart(2, "0");

/**
 * 给人看的时间（设计稿 README 第 7 条）："今天 09:58""昨天 21:10""11月16日 22:07"，不是今年的带上年份；
 * 只到分钟，不写秒（完整时间放在悬停提示里，见 ui.tsx 的 Time）。都按浏览器的本地时区。
 * 任务单页的 dayTime 也是它。
 */
export function formatTime(iso: string | null | undefined, now: Date = new Date()): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((day(now) - day(d)) / 86_400_000);
  const hm = `${two(d.getHours())}:${two(d.getMinutes())}`;
  if (diff === 0) return `今天 ${hm}`;
  if (diff === 1) return `昨天 ${hm}`;
  if (diff === -1) return `明天 ${hm}`;
  return `${d.getFullYear() === now.getFullYear() ? "" : `${d.getFullYear()}年`}${d.getMonth() + 1}月${d.getDate()}日 ${hm}`;
}

export function formatBytes(n: number | null | undefined): string {
  if (n === null || n === undefined) return "—";
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
}

export function formatTokens(n: number | null | undefined): string {
  if (n === null || n === undefined) return "—";
  if (n < 1000) return String(n);
  return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
}

/** 编号太长：`ag_018f…c3d2e1`。确定性编号（带冒号的）保留末段。 */
export function shortId(id: string | null | undefined): string {
  if (!id) return "—";
  const us = id.indexOf("_");
  if (us > 0 && id.length > us + 10) return `${id.slice(0, us + 1)}…${id.slice(-6)}`;
  if (id.length > 24) return `…${id.slice(-16)}`;
  return id;
}

/** 每行一项的列表（glob、文件名等），去掉空行。 */
export function splitLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
}
