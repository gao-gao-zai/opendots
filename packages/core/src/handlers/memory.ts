// SPDX-License-Identifier: GPL-3.0-or-later
// 记忆和用户档案（m3-spec 第 3、4、6 节、8.2）：新建、修改、删除、撤销、使用次数、改写档案。
// 归 A 块。第 0 步只登记命令，处理函数一律拒绝，A 块再填。
import type { HandlerMap } from "../decide.ts";
import { reject } from "./helpers.ts";

type H = Pick<
  HandlerMap,
  "memory.create" | "memory.update" | "memory.delete" | "memory.revert" | "memory.usage" | "user_profile.update"
>;

const notYet = (): never => reject("bad_request", "未实现（里程碑 3 第 1 步）");

export const memoryHandlers: H = {
  "memory.create": notYet,
  "memory.update": notYet,
  "memory.delete": notYet,
  "memory.revert": notYet,
  "memory.usage": notYet,
  "user_profile.update": notYet,
};
