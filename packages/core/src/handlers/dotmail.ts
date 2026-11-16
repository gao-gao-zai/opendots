// SPDX-License-Identifier: GPL-3.0-or-later
// Dot 之间的消息（m2-spec 3.5，D-58）。A 块的文件：第 0 步只放占位。
import type { HandlerMap } from "../decide.ts";
import { reject } from "./helpers.ts";

type H = Pick<HandlerMap, "dot.mail.send">;

export const dotMailHandlers: H = {
  "dot.mail.send"() {
    reject("bad_request", "未实现");
  },
};
