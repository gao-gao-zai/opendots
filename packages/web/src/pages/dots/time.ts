// SPDX-License-Identifier: GPL-3.0-or-later
// 给人看的时间（设计稿 README 第 7 条）：今天的写"今天 14:05"，别的日子写"11月16日 09:30"，不是今年的带年份。
// 对话按天分隔（"今天"、"11月17日"），同一天里的事件只写时分。都按浏览器的本地时区。
// 收件箱的请求卡、通知行（components/RequestCard.tsx、NotificationCard.tsx）也用这里的写法。

function parse(iso: string | null | undefined): Date | null {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

const two = (n: number) => String(n).padStart(2, "0");

function sameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/** 本地日期的键（yyyy-mm-dd），按天分组用。 */
export function dayKey(iso: string | null | undefined): string {
  const d = parse(iso);
  return d ? `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}` : "";
}

/** "09:13"。 */
export function clockTime(iso: string | null | undefined): string {
  const d = parse(iso);
  return d ? `${two(d.getHours())}:${two(d.getMinutes())}` : "—";
}

/** "今天"、"11月17日"、"2025年11月17日"。 */
export function dayLabel(iso: string | null | undefined, now: Date = new Date()): string {
  const d = parse(iso);
  if (!d) return "—";
  if (sameDay(d, now)) return "今天";
  const md = `${d.getMonth() + 1}月${d.getDate()}日`;
  return d.getFullYear() === now.getFullYear() ? md : `${d.getFullYear()}年${md}`;
}

/** "今天 09:13"、"11月17日 21:40"。 */
export function friendlyTime(iso: string | null | undefined, now: Date = new Date()): string {
  if (!parse(iso)) return "—";
  return `${dayLabel(iso, now)} ${clockTime(iso)}`;
}

/** 截止时间离现在：还有 2 天、明天到期、今天到期、已过 1 天。 */
export function deadlineHint(iso: string | null | undefined, now: Date = new Date()): string | null {
  const d = parse(iso);
  if (!d) return null;
  const startOf = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((startOf(d) - startOf(now)) / 86_400_000);
  if (d.getTime() < now.getTime()) return days === 0 ? "已过截止" : `已过 ${-days} 天`;
  if (days === 0) return "今天到期";
  if (days === 1) return "明天到期";
  return `还有 ${days} 天`;
}

/** 完整的本地时间，放在悬停提示里。 */
export function fullTime(iso: string | null | undefined): string | undefined {
  const d = parse(iso);
  return d ? d.toLocaleString("zh-CN") : undefined;
}
