// SPDX-License-Identifier: GPL-3.0-or-later
// 复制到剪贴板（设置里的工作区路径、API 令牌页的命令）。

/** 写剪贴板；不是安全上下文（局域网 http）时退回 execCommand。 */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  }
}
