// SPDX-License-Identifier: GPL-3.0-or-later
// 滚动区域贴底：内容变化时，如果你本来就在底部附近，就跟着滚到底；往上翻看时不打扰。
import { useCallback, useRef } from "react";

const NEAR_BOTTOM_PX = 80;

/** 返回一个 ref 回调，挂到可滚动的元素上。 */
export function useStickToBottom<T extends HTMLElement>(): (el: T | null) => void {
  const cleanup = useRef<(() => void) | null>(null);
  return useCallback((el: T | null) => {
    cleanup.current?.();
    cleanup.current = null;
    if (!el) return;
    let stuck = true;
    const onScroll = () => {
      stuck = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
    };
    const observer = new MutationObserver(() => {
      if (stuck) el.scrollTop = el.scrollHeight;
    });
    el.addEventListener("scroll", onScroll, { passive: true });
    observer.observe(el, { childList: true, subtree: true, characterData: true });
    el.scrollTop = el.scrollHeight;
    cleanup.current = () => {
      el.removeEventListener("scroll", onScroll);
      observer.disconnect();
    };
  }, []);
}
