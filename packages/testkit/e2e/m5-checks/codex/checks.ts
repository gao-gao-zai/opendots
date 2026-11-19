// SPDX-License-Identifier: GPL-3.0-or-later
// 0 核对 Codex 部分的登记表。
import { checkV1 } from "./v01-tools.ts";
import { checkV1Catalog } from "./v01c-catalog.ts";
import { checkV10, checkV3, checkV4, checkV9 } from "./v03-v10-turns.ts";
import { checkV11, checkV12, checkV5, checkV7, checkV8 } from "./v05-v12-threads.ts";
import { checkV13, checkV15, checkV16, checkV49, checkV6 } from "./v06-v49-mcp.ts";
import { checkV14, checkV50, checkV51 } from "./v14-v51-sandbox.ts";
import { checkV41, checkV52 } from "./v41-v52-misc.ts";
import { checkUnseenTool } from "./dot-driver-real.ts";

export interface CheckOptions {
  full: boolean;
  out: string;
}

export interface Check {
  id: string;
  run(o: CheckOptions): Promise<unknown>;
}

export const CHECKS: Check[] = [
  { id: "V1", run: (o) => checkV1(o) },
  { id: "V1C", run: () => checkV1Catalog() },
  { id: "V3", run: () => checkV3() },
  { id: "V4", run: () => checkV4() },
  { id: "V9", run: () => checkV9() },
  { id: "V10", run: () => checkV10() },
  { id: "V5", run: () => checkV5() },
  { id: "V7", run: () => checkV7() },
  { id: "V8", run: () => checkV8() },
  { id: "V11", run: () => checkV11() },
  { id: "V12", run: () => checkV12() },
  { id: "V6", run: () => checkV6() },
  { id: "V13", run: () => checkV13() },
  { id: "V15", run: () => checkV15() },
  { id: "V16", run: () => checkV16() },
  { id: "V49", run: () => checkV49() },
  { id: "V14", run: () => checkV14() },
  { id: "V50", run: () => checkV50() },
  { id: "V51", run: () => checkV51() },
  { id: "V41", run: () => checkV41() },
  { id: "V52", run: () => checkV52() },
  // 不是第 17.1 节的编号：里程碑 5 A 块审查 A-LOCK-1 加的，真的 Dot 驱动接真 codex。
  { id: "UNSEEN", run: () => checkUnseenTool() },
];
