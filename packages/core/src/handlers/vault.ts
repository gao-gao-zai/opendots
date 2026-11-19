// SPDX-License-Identifier: GPL-3.0-or-later
// 密钥库（m5-spec 第 9 节）：轮换主密钥（vault.rekey）、忘了口令重置（vault.reset）、记下模式（vault.record）、解锁（vault.unlocked）。
// 都是平台内部的命令，不进 HTTP 的命令路由。E 块的文件；骨架只留入口。
import type { HandlerMap } from "../decide.ts";
import { notImplemented } from "./helpers.ts";

type H = Pick<HandlerMap, "vault.rekey" | "vault.reset" | "vault.record" | "vault.unlocked">;

const todo = (what: string) => () => notImplemented(`${what}（E 块，core/src/handlers/vault.ts）`);

export const vaultHandlers: H = {
  "vault.rekey": todo("vault.rekey"),
  "vault.reset": todo("vault.reset"),
  "vault.record": todo("vault.record"),
  "vault.unlocked": todo("vault.unlocked"),
};
