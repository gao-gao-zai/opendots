// SPDX-License-Identifier: GPL-3.0-or-later
// 数据目录（m5-spec 第 10 节）：第一次记下、搬家之后、旧目录删了（data_dir.record）。平台内部的命令，不进 HTTP 的命令路由。
// E 块的文件；骨架只留入口。
import type { HandlerMap } from "../decide.ts";
import { notImplemented } from "./helpers.ts";

type H = Pick<HandlerMap, "data_dir.record">;

export const dataDirHandlers: H = {
  "data_dir.record"() {
    notImplemented("data_dir.record（E 块，core/src/handlers/data-dir.ts）");
  },
};
