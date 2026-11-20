// SPDX-License-Identifier: GPL-3.0-or-later
// 已知的启动失败对应的 fatal code（m6-spec 4.5 的表）：每一种错误认得出来；不认识的返回 null（照旧打调用栈）；bad_env 退出码 2。
import type { ControlFatalCode } from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import { KeyPlacementConflict } from "../runtime/data-dir/keys.ts";
import { DataDirStartupError } from "../runtime/data-dir/location.ts";
import { InstanceLockedError } from "../runtime/instance-lock.ts";
import { MasterKeyConflictError, MasterKeyMissingError } from "../runtime/master-key.ts";
import { StartupCheckError } from "../runtime/self-check.ts";
import { VaultStateError } from "../secrets/errors.ts";
import { VaultKeyMismatchError } from "../secrets/index.ts";
import { badEnvFailure, fatalExitCode, startupFailure } from "./fatal.ts";

/** 和 B 块的 runtime/layout.ts 同名的错误（这里不 import 它：按 name 认）。 */
class InstallIncompleteError extends Error {
  readonly missing: string;
  constructor(missing: string) {
    super(`安装不完整：缺 ${missing}，请重新安装`);
    this.name = "InstallIncompleteError";
    this.missing = missing;
  }
}

describe("startupFailure：第 4.5 节的表", () => {
  const cases: [string, () => unknown, ControlFatalCode][] = [
    ["实例锁被占", () => new InstanceLockedError("/data", { pid: 77, startedAt: "2026-11-21T00:00:00.000Z" }), "instance_locked"],
    ["自检没过", () => new StartupCheckError(["git 没装"]), "self_check"],
    ["主密钥冲突", () => new MasterKeyConflictError("/a/master.key", "/b/master.key"), "master_key"],
    ["主密钥不见了", () => new MasterKeyMissingError("/a/master.key", 2, []), "master_key"],
    ["数据目录", () => new DataDirStartupError("数据目录已经搬到 /b 了"), "data_dir"],
    ["新位置已经有一把不一样的主密钥", () => new KeyPlacementConflict("/a/master.key", "/b/master.key"), "key_placement"],
    ["密钥库的状态不对", () => new VaultStateError("invalid_state", "密钥库的状态不对"), "vault_state"],
    ["主密钥编号对不上（VaultStateError 的子类，先认它）", () => new VaultKeyMismatchError("/a/master.key", "k1", "k2", 1, []), "vault_key_mismatch"],
    ["打包版缺文件（按 name 认）", () => new InstallIncompleteError("app/web/index.html"), "install_incomplete"],
    ["端口被占", () => Object.assign(new Error("listen EADDRINUSE: address already in use 127.0.0.1:7787"), { code: "EADDRINUSE", port: 7787 }), "port_in_use"],
  ];
  for (const [name, err, code] of cases) {
    it(`${name} → ${code}，message 是给人看的话`, () => {
      const f = startupFailure(err());
      expect(f?.code).toBe(code);
      expect(f?.message.length).toBeGreaterThan(0);
      expect(fatalExitCode(code)).toBe(1);
    });
  }

  it("端口被占的原因带端口号，不带调用栈", () => {
    const f = startupFailure(Object.assign(new Error("listen EADDRINUSE: address already in use 127.0.0.1:7787"), { code: "EADDRINUSE", port: 7787 }));
    expect(f?.message).toContain("端口 7787 已经被别的程序占用了");
    expect(f?.message).not.toContain(" at ");
  });

  it("不认识的错误返回 null（照旧打调用栈）", () => {
    expect(startupFailure(new Error("别的"))).toBeNull();
    expect(startupFailure(Object.assign(new Error("x"), { code: "EACCES" }))).toBeNull();
    expect(startupFailure("字符串")).toBeNull();
    expect(startupFailure(null)).toBeNull();
  });

  it("bad_env：原因和以前终端里打的一样，退出码 2", () => {
    expect(badEnvFailure("abc")).toEqual({ code: "bad_env", message: "OPENDOTS_PORT 不是有效的端口：abc" });
    expect(fatalExitCode("bad_env")).toBe(2);
  });
});
