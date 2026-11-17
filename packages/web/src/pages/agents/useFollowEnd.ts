// SPDX-License-Identifier: GPL-3.0-or-later
// Agent 页的滚动区（样稿 agent.html "顶部是概况"）：打开时停在顶上，看得到概况和等你批准的请求；
// 你自己翻到底以后才贴底，新的时间线条目进来跟着滚到底；往上翻就不再跟。
// 和对话页的 lib/useStickToBottom.ts 不同：那边一打开就在底部。这里不主动滚，读进来的内容再多也停在顶上。
import { useCallback, useRef } from "react";

const NEAR_BOTTOM_PX = 80;

/** 返回一个 ref 回调，挂到可滚动的元素上。 */
export function useFollowEnd<T extends HTMLElement>(): (el: T | null) => void {
  const cleanup = useRef<(() => void) | null>(null);
  return useCallback((el: T | null) => {
    cleanup.current?.();
    cleanup.current = null;
    if (!el) return;
    // 只在滚动事件里改：打开时不贴底；内容一开始放得下（没有滚动条）也不算到了底
    let following = false;
    const onScroll = () => {
      following = el.scrollHeight > el.clientHeight && el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
    };
    const observer = new MutationObserver(() => {
      if (following) el.scrollTop = el.scrollHeight;
    });
    el.addEventListener("scroll", onScroll, { passive: true });
    observer.observe(el, { childList: true, subtree: true, characterData: true });
    el.scrollTop = 0;
    cleanup.current = () => {
      el.removeEventListener("scroll", onScroll);
      observer.disconnect();
    };
  }, []);
}
