// SPDX-License-Identifier: GPL-3.0-or-later
// 多行输入框随内容长高（请求卡里的回答框、附言框）：内容一变，先把高度收回 auto 再按 scrollHeight 撑开；
// 最矮、最高由 CSS 的 min-height、max-height 管，超过最高就在框里滚。scrollHeight 不含边框，要把上下边框加回来。
import { useLayoutEffect, useRef } from "react";

export function useAutoGrow(value: string) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    const border = el.offsetHeight - el.clientHeight;
    el.style.height = `${el.scrollHeight + border}px`;
  }, [value]);
  return ref;
}
