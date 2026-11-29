// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import {
  evtSchema,
  helperHelloSchema,
  isCanonicalPosixPath,
  localHelloSchema,
  OP_SCHEMAS,
  reqSchema,
  resSchema,
} from "../src/protocol/index.ts";
import { helperHello, localHello } from "./fixtures.ts";

describe("服务器路径校验（3.5 事实校验表）", () => {
  it.each(["/", "/home/u", "/home/u/.nvm/versions/node/v22.1.0/bin/node", "/a b/c'd/$(x)"])("合格：%s", (p) => {
    expect(isCanonicalPosixPath(p)).toBe(true);
  });
  it.each(["", "home/u", "/home/u/", "/home//u", "/home/./u", "/home/../etc", "/a/..", "/a\nb", "/a\0b", "/a\rb", `/${"a".repeat(4096)}`])(
    "不合格：%j",
    (p) => {
      expect(isCanonicalPosixPath(p)).toBe(false);
    },
  );
});

describe("HELLO", () => {
  it("样本合格", () => {
    expect(localHelloSchema.safeParse(localHello()).success).toBe(true);
    expect(helperHelloSchema.safeParse(helperHello()).success).toBe(true);
  });

  it.each([
    ["实例编号不是十六进制", localHello({ instanceId: "XYZ0123456789abc" })],
    ["协议版本不对", { ...localHello(), protocol: 2 }],
    ["多一个字段", { ...localHello(), extra: 1 }],
    ["node 路径带尾斜杠", localHello({ settings: { paths: { node: "/usr/bin/" }, proxy: {}, inheritEnv: [] } })],
    ["环境变量名不合格", localHello({ settings: { paths: {}, proxy: {}, inheritEnv: ["A-B"] } })],
    ["环境变量名超过 512 个", localHello({ settings: { paths: {}, proxy: {}, inheritEnv: Array.from({ length: 513 }, (_, i) => `V${i}`) } })],
    ["代理带换行", localHello({ settings: { paths: {}, proxy: { https: "http://a\nb" }, inheritEnv: [] } })],
    ["临时目录名是 ..", localHello({ keepTmp: { agents: [".."], runs: [] } })],
    ["runner 哈希长度不对", localHello({ claudeRunnerHash: "ab" })],
  ])("本机的 HELLO 不合格：%s", (_n, v) => {
    expect(localHelloSchema.safeParse(v).success).toBe(false);
  });

  it.each([
    ["转发端口小于 1024", helperHello({ forwardPort: 80 })],
    ["转发端口大于 65535", helperHello({ forwardPort: 70000 })],
    ["boot id 带连字符", helperHello({ bootId: "0123abcd-0123-abcd-0123-abcd0123abcd" })],
    ["uid 是负数", helperHello({ identity: { machineIdHash: "c".repeat(64), uid: -1 } })],
    ["uid 不是整数", helperHello({ identity: { machineIdHash: "c".repeat(64), uid: 1.5 } })],
    ["machine-id 哈希是大写", helperHello({ identity: { machineIdHash: "C".repeat(64), uid: 0 } })],
    ["隔离方式不认识", { ...helperHello(), isolation: "docker" }],
    ["清理结果里的编号带空格", helperHello({ cleanup: { gone: ["prc 1"], stuck: [], unknown: [] } })],
    ["多一个字段", { ...helperHello(), home: "/root" }],
  ])("助手的 HELLO 不合格：%s", (_n, v) => {
    expect(helperHelloSchema.safeParse(v).success).toBe(false);
  });
});

describe("REQ / RES / EVT", () => {
  it("REQ：编号从 1 起，op 只认表里的", () => {
    expect(reqSchema.safeParse({ id: 1, op: "proc.spawn", params: {} }).success).toBe(true);
    expect(reqSchema.safeParse({ id: 0, op: "proc.spawn", params: {} }).success).toBe(false);
    expect(reqSchema.safeParse({ id: 1, op: "shell.exec", params: {} }).success).toBe(false);
  });
  it("RES：成功带 result，失败带错误码", () => {
    expect(resSchema.safeParse({ id: 1, ok: true, result: null }).success).toBe(true);
    expect(resSchema.safeParse({ id: 1, ok: false, error: { code: "bad_params", message: "x" } }).success).toBe(true);
    expect(resSchema.safeParse({ id: 1, ok: false, error: { code: "Bad Code", message: "x" } }).success).toBe(false);
    expect(resSchema.safeParse({ id: 1, ok: false, result: 1 }).success).toBe(false);
  });
  it("EVT：事件名合格，其他字段原样留着", () => {
    expect(evtSchema.parse({ event: "proc.exited", code: 0 })).toEqual({ event: "proc.exited", code: 0 });
    expect(evtSchema.safeParse({ event: "Bad name" }).success).toBe(false);
  });
  it("cancel 的参数和结果", () => {
    const s = OP_SCHEMAS.cancel;
    expect(s?.params.safeParse({ id: 3 }).success).toBe(true);
    expect(s?.params.safeParse({ id: "3" }).success).toBe(false);
    expect(s?.result.safeParse({ cancelled: true }).success).toBe(true);
  });
});
