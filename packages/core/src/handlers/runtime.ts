// SPDX-License-Identifier: GPL-3.0-or-later
// 外部智能体条目（m4-spec 第 2、7 节、13.1）：新建、修改、删除、检测、安装、补齐内置条目、记下检测和安装的结果。
// 归 A 块。骨架只登记命令，处理函数一律拒绝，A 块再填。
import type { HandlerMap } from "../decide.ts";
import { reject } from "./helpers.ts";

type H = Pick<
  HandlerMap,
  | "runtime.create"
  | "runtime.update"
  | "runtime.delete"
  | "runtime.probe"
  | "runtime.install"
  | "runtime.ensure_builtin"
  | "runtime.probe_result"
  | "runtime.install_result"
>;

const notYet = (): never => reject("invalid_state", "未实现（里程碑 4 骨架）");

export const runtimeHandlers: H = {
  "runtime.create": notYet,
  "runtime.update": notYet,
  "runtime.delete": notYet,
  "runtime.probe": notYet,
  "runtime.install": notYet,
  "runtime.ensure_builtin": notYet,
  "runtime.probe_result": notYet,
  "runtime.install_result": notYet,
};
