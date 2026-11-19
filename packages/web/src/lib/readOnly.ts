// SPDX-License-Identifier: GPL-3.0-or-later
// 只读模式（m5-spec 9.9"先只看看"，审查 F-03）：锁定后选了"先只看看"时主区是只读的。只把会提交命令的控件置灰：
// Button、IconButton、开关、两步确认按钮、菜单里的操作项、发消息默认置灰；筛选、搜索、展开、标签切换这些只是看的
// （原生的 button、input、select，或者标了 viewOnly 的 Button）照常能用。useCommand 在只读时直接报错，不发请求（兜底）。
import { createContext, useContext } from "react";

export const ReadOnlyContext = createContext(false);

/** 现在是不是只读模式（只在主区里为 true）。 */
export function useReadOnly(): boolean {
  return useContext(ReadOnlyContext);
}

/** 置灰的控件悬停时的说明。 */
export const READ_ONLY_TITLE = "只读模式：先解锁才能改";

/** 只读时提交命令的报错（兜底：没置灰的控件也发不出命令）。 */
export class ReadOnlyError extends Error {
  constructor() {
    super("只读模式下不能改：先点顶上的“解锁”。");
    this.name = "ReadOnlyError";
  }
}
