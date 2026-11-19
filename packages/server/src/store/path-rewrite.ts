// SPDX-License-Identifier: GPL-3.0-or-later
// 数据目录搬家后改写读模型里的绝对路径（m5-spec 10.6、13.4）。E 块实现；骨架只留入口，投影收到 data_dir.moved 时调它。
// 要改的字段是 contracts 的 ABS_PATH_REWRITE（值等于 from、或以 from 加路径分隔符开头的才换），不改的是 ABS_PATH_KEEP。
// 进程记录、事件、动作载荷都不改。
import type { Db } from "../db/database.ts";

export interface MovedPaths {
  moveId: string;
  from: string;
  to: string;
}

/** 在投影的事务里改写读模型。调用方负责事务。 */
export function rewriteMovedPaths(_db: Db, _move: MovedPaths): void {
  throw new Error("not implemented in skeleton: 搬家后的路径改写（E 块，server/src/store/path-rewrite.ts）");
}
