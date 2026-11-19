// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 5 场景 148～151（m5-spec 第 9 节）共用：测试用的 Argon2 小参数（不吃 64 MiB），配对过的浏览器（解锁、切换都走网页接口，
// m5-spec 9.10"测试和验收脚本走这个接口"），能卡住的 Argon2（证明"切换过程中"的事）。
import type { OpenDotsOptions } from "@opendots/server";
import { TEST_KDF, TEST_KDF_LIMITS, nodeArgon2id, type Argon2Fn } from "@opendots/server";
import type { Scenario } from "../src/index.ts";
import { pairedFetch } from "./m4-rules-helpers.ts";

export const PASS = "seven quiet herons over the reservoir";
export const PASS2 = "copper bells beneath the winter bridge";
export const WRONG = "not-the-passphrase-at-all-4417";

/** 给 Scenario.create、restart 的 app：起 HTTP（重启时 http 不跟着传，要写在这里）、Argon2 用小参数。 */
export function vaultApp(o: { argon2?: Argon2Fn; rename?: (from: string, to: string) => void; extra?: Partial<OpenDotsOptions> } = {}): Partial<OpenDotsOptions> {
  return {
    ...o.extra,
    port: 0,
    vault: { kdf: { params: TEST_KDF, limits: TEST_KDF_LIMITS, ...(o.argon2 ? { argon2: o.argon2 } : {}) }, ...(o.rename ? { rename: o.rename } : {}) },
  };
}

export type Web = (method: string, path: string, body?: unknown) => Promise<Response>;

/** 配对一个浏览器（带 Cookie 和 Origin 调 /api/v1）。 */
export function web(sc: Scenario): Promise<Web> {
  return pairedFetch(sc);
}

export async function jsonOf(res: Response): Promise<Record<string, unknown>> {
  return (await res.json()) as Record<string, unknown>;
}

/** 错误响应里的错误码和 details。 */
export async function errorOf(res: Response): Promise<{ code: string; message: string; details?: Record<string, unknown> }> {
  return ((await res.json()) as { error: { code: string; message: string; details?: Record<string, unknown> } }).error;
}

/** 能卡住的 Argon2：hold() 之后的调用等 release() 才算；started 在第一次被卡住时 resolve。 */
export function holdableArgon2(): { argon2: Argon2Fn; hold(): Promise<void>; release(): void } {
  let gate: Promise<void> | null = null;
  let open: (() => void) | null = null;
  let entered: (() => void) | null = null;
  let enteredP: Promise<void> | null = null;
  return {
    argon2: async (p) => {
      if (gate) {
        entered?.();
        await gate;
      }
      return nodeArgon2id(p);
    },
    hold() {
      gate = new Promise<void>((r) => (open = r));
      enteredP = new Promise<void>((r) => (entered = r));
      return enteredP;
    },
    release() {
      open?.();
      gate = null;
      open = null;
    },
  };
}
