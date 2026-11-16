// SPDX-License-Identifier: GPL-3.0-or-later
// 压缩（m3-spec 第 7 节、8.2）：发起、阶段推进、换上新会话、失败。
// 归 D 块。第 0 步只登记命令，处理函数一律拒绝，D 块再填。
import type { HandlerMap } from "../decide.ts";
import { reject } from "./helpers.ts";

type H = Pick<HandlerMap, "dot.compact" | "dot.compaction.update" | "dot.session.compacted" | "dot.compaction.fail">;

const notYet = (): never => reject("bad_request", "未实现（里程碑 3 第 1 步）");

export const compactionHandlers: H = {
  "dot.compact": notYet,
  "dot.compaction.update": notYet,
  "dot.session.compacted": notYet,
  "dot.compaction.fail": notYet,
};
