// SPDX-License-Identifier: GPL-3.0-or-later
// 主题：默认跟随系统（prefers-color-scheme）；在“设置 · 外观”里可以手动选浅色、深色，选择存在 localStorage 的 opendots-theme。
// 手动选的主题写在 <html data-theme="light|dark"> 上，tokens.css 的 light-dark() 跟着 color-scheme 走。
// 首次绘制前由 public/theme-init.js 先套上（CSP 不允许内联脚本），这里管之后的切换。
import { useSyncExternalStore } from "react";

export type ThemeChoice = "system" | "light" | "dark";
export type ResolvedTheme = "light" | "dark";

export const THEME_KEY = "opendots-theme";
export const THEME_CHOICES: readonly ThemeChoice[] = ["system", "light", "dark"];

function parse(v: string | null): ThemeChoice {
  return v === "light" || v === "dark" ? v : "system";
}

/** 存着的选择；没存过、存的不认识、读不了（隐私模式）都按跟随系统。 */
export function readThemeChoice(): ThemeChoice {
  try {
    return parse(window.localStorage.getItem(THEME_KEY));
  } catch {
    return "system";
  }
}

/** 把选择套到 <html> 上（不存）。 */
export function applyThemeChoice(choice: ThemeChoice): void {
  const root = document.documentElement;
  if (choice === "light" || choice === "dark") root.setAttribute("data-theme", choice);
  else root.removeAttribute("data-theme");
}

const listeners = new Set<() => void>();
let current: ThemeChoice | null = null;

function getChoice(): ThemeChoice {
  current ??= readThemeChoice();
  return current;
}

function emit(): void {
  for (const l of Array.from(listeners)) l();
}

/** 换主题：存下来（system、light、dark 三种之一）、套上、通知用到的组件。 */
export function setThemeChoice(choice: ThemeChoice): void {
  try {
    window.localStorage.setItem(THEME_KEY, choice);
  } catch {
    // 隐私模式下存不了，只在这一页生效
  }
  current = choice;
  applyThemeChoice(choice);
  emit();
}

let storageBound = false;
function subscribeChoice(cb: () => void): () => void {
  listeners.add(cb);
  if (!storageBound && typeof window !== "undefined") {
    storageBound = true;
    // 别的标签页换了主题，这一页跟着换
    window.addEventListener("storage", (e) => {
      if (e.key !== THEME_KEY && e.key !== null) return;
      current = readThemeChoice();
      applyThemeChoice(current);
      emit();
    });
  }
  return () => listeners.delete(cb);
}

/** 设置页的“外观”用：[当前选择, 换主题]。 */
export function useThemeChoice(): [ThemeChoice, (choice: ThemeChoice) => void] {
  const choice = useSyncExternalStore(subscribeChoice, getChoice, (): ThemeChoice => "system");
  return [choice, setThemeChoice];
}

const DARK_QUERY = "(prefers-color-scheme: dark)";

function subscribeSystem(cb: () => void): () => void {
  const mq = window.matchMedia(DARK_QUERY);
  mq.addEventListener("change", cb);
  const unsubChoice = subscribeChoice(cb);
  return () => {
    mq.removeEventListener("change", cb);
    unsubChoice();
  };
}

function getResolved(): ResolvedTheme {
  const c = getChoice();
  if (c !== "system") return c;
  return window.matchMedia(DARK_QUERY).matches ? "dark" : "light";
}

/** 实际用的是浅色还是深色（跟随系统时看系统）。一般用不到：颜色都在 CSS 令牌里自己切。 */
export function useResolvedTheme(): ResolvedTheme {
  return useSyncExternalStore(subscribeSystem, getResolved, (): ResolvedTheme => "light");
}
