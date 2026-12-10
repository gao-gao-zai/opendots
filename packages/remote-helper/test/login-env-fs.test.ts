// SPDX-License-Identifier: GPL-3.0-or-later
// 服务器的登录环境和 fs.list（m7-spec 3.5、8.2、8.4、9.1，A1 块）。登录 shell 用临时目录里的假脚本，
// 不跑真的 /etc/profile、不读 home；目录都在临时目录里。
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FsOps } from "../src/platform/fs.ts";
import { instanceLayout } from "../src/proc/layout.ts";
import { fillInherited, parseEnv0, readLoginEnv } from "../src/proc/login-env.ts";
import { FS_ERROR, FS_LIST_MAX, type FsListResult, OP_SCHEMAS } from "../src/protocol/schema.ts";
import { isLinux, PATH_ENV, Reaper } from "./proc-fixtures.ts";

const reaper = new Reaper();
afterEach(() => reaper.cleanup());

/** fs.list 只有一份实现（G1 的 FsOps，3.6）；它只读、不看实例目录。 */
const fsList = (params: { path: string; prefix?: string }): Promise<FsListResult> =>
  new FsOps(instanceLayout("/nonexistent-odr-root", "0123456789abcdef"), () => {}).list(params.path, params.prefix);

function fakeShell(body: string): string {
  const dir = reaper.tmp("odr-login-");
  const file = join(dir, "fake-sh");
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
}

describe("parseEnv0", () => {
  it("名字=值\\0 一条接一条；值里能有换行和 =；启动文件打在前面的字切掉；名字不合格的丢掉", () => {
    const env = parseEnv0(Buffer.from("欢迎登录\nA=1\0B=x\ny=z\0bad-name=1\0=v\0noeq\0A=2\0"));
    expect([...env]).toEqual([
      ["A", "2"],
      ["B", "x\ny=z"],
    ]);
  });
});

describe.runIf(isLinux)("readLoginEnv", () => {
  const cwd = () => reaper.tmp("odr-login-cwd-");

  it("跑 $SHELL -lc 'env -0'：读出变量", async () => {
    const shell = fakeShell(`[ "$1" = "-lc" ] && [ "$2" = "env -0" ] || exit 9\nprintf 'banner\\nHTTPS_PROXY=http://p:1\\0LANG=C.UTF-8\\0'`);
    const r = await readLoginEnv({ shell, env: { PATH: PATH_ENV }, cwd: cwd() });
    expect(r.problem).toBeNull();
    expect(r.env.get("HTTPS_PROXY")).toBe("http://p:1");
    expect(r.env.get("LANG")).toBe("C.UTF-8");
  });

  it("读不出来（没有 SHELL、不是绝对路径、退出码不是 0、超时、太大）：空的，只有原因，不抛错", async () => {
    expect((await readLoginEnv({ shell: undefined, env: {}, cwd: cwd() })).problem).toMatch(/SHELL/);
    expect((await readLoginEnv({ shell: "bash", env: {}, cwd: cwd() })).problem).toMatch(/SHELL/);
    const bad = await readLoginEnv({ shell: fakeShell("printf 'A=1\\0'; exit 3"), env: { PATH: PATH_ENV }, cwd: cwd() });
    expect(bad.env.size).toBe(0);
    expect(bad.problem).toMatch(/退出码 3/);
    const slow = await readLoginEnv({ shell: fakeShell("exec sleep 30"), env: { PATH: PATH_ENV }, cwd: cwd(), timeoutMs: 200 });
    expect(slow.problem).toMatch(/200 毫秒/);
    const big = await readLoginEnv({ shell: fakeShell("printf 'A=%s\\0' 0123456789012345678901234567890123456789"), env: { PATH: PATH_ENV }, cwd: cwd(), maxBytes: 16 });
    expect(big.problem).toMatch(/太大/);
    expect(big.env.size).toBe(0);
    // 原因里不带输出
    expect(bad.problem).not.toContain("A=1");
  });
});

describe("fillInherited", () => {
  const login = new Map([
    ["HTTPS_PROXY", "http://login:1"],
    ["https_proxy", "http://login:1"],
    ["ANTHROPIC_API_KEY", "k"],
    ["PATH", "/login/bin"],
    ["NO_PROXY", "corp.lan"],
  ]);

  it("只填名单里的和前缀匹配的；本机给了的不覆盖", () => {
    const r = fillInherited({ PATH: "/usr/bin" }, { names: ["HTTPS_PROXY", "PATH", "NOPE"], prefixes: ["ANTHROPIC_"] }, login);
    expect(r.env).toEqual({ PATH: "/usr/bin", HTTPS_PROXY: "http://login:1", ANTHROPIC_API_KEY: "k" });
    expect(r.filled).toEqual(["ANTHROPIC_API_KEY", "HTTPS_PROXY"]);
  });

  it("NO_PROXY：本机给的、登录环境里的、回环地址并起来；不在名单里、本机也没给的不加", () => {
    expect(fillInherited({}, { names: ["NO_PROXY"], prefixes: [] }, login).env).toEqual({ NO_PROXY: "127.0.0.1,localhost,::1,corp.lan" });
    expect(fillInherited({ NO_PROXY: "a.lan" }, { names: [], prefixes: [] }, login).env).toEqual({ NO_PROXY: "127.0.0.1,localhost,::1,a.lan" });
    expect(fillInherited({ NO_PROXY: "a.lan" }, { names: ["NO_PROXY"], prefixes: [] }, login).env.NO_PROXY).toBe("127.0.0.1,localhost,::1,a.lan,corp.lan");
    expect(fillInherited({}, { names: ["HTTPS_PROXY"], prefixes: [] }, login).env).toEqual({ HTTPS_PROXY: "http://login:1" });
    expect(fillInherited({ A: "1" }, null, login)).toEqual({ env: { A: "1" }, filled: [] });
  });
});

describe("fs.list", () => {
  it("只列一层：名字排序、带类型；里面的符号链接不跟随", async () => {
    const d = reaper.tmp("odr-fslist-");
    writeFileSync(join(d, "b.sqlite"), "");
    mkdirSync(join(d, "a-dir"));
    symlinkSync(join(d, "b.sqlite"), join(d, "c-link"));
    mkdirSync(join(d, "a-dir", "deep"));
    expect(await fsList({ path: d })).toEqual({
      entries: [
        { name: "a-dir", type: "dir" },
        { name: "b.sqlite", type: "file" },
        { name: "c-link", type: "symlink" },
      ],
      truncated: false,
    });
  });

  it("不存在、不是目录：not_found、not_directory；最后一段是指向目录的符号链接照样列（CODEX_HOME 是链接时 sqlite 也要进拒绝读取清单）；参数不合格由 schema 拒", async () => {
    const d = reaper.tmp("odr-fslist-");
    writeFileSync(join(d, "f"), "");
    symlinkSync(d, join(d, "link"));
    await expect(fsList({ path: join(d, "nope") })).rejects.toMatchObject({ code: FS_ERROR.notFound });
    await expect(fsList({ path: join(d, "f") })).rejects.toMatchObject({ code: FS_ERROR.notDirectory });
    expect((await fsList({ path: join(d, "link") })).entries.map((e) => e.name)).toEqual(["f", "link"]);
    expect(OP_SCHEMAS["fs.list"]!.params.safeParse({ path: "relative" }).success).toBe(false);
  });

  it(`超过 ${FS_LIST_MAX} 个：只给前 ${FS_LIST_MAX} 个，truncated`, async () => {
    const d = reaper.tmp("odr-fslist-");
    for (let i = 0; i <= FS_LIST_MAX; i++) writeFileSync(join(d, `f${String(i).padStart(5, "0")}`), "");
    const r = await fsList({ path: d });
    expect(r.entries).toHaveLength(FS_LIST_MAX);
    expect(r.truncated).toBe(true);
    expect(r.entries[0]!.name).toBe("f00000");
  });

  it(`prefix：在截到 ${FS_LIST_MAX} 个之前筛（/tmp 有上万个条目时也找得全 ssh-*，m7-spec 8.4）；schema 收合格的名字`, async () => {
    const d = reaper.tmp("odr-fslist-");
    for (let i = 0; i <= FS_LIST_MAX; i++) writeFileSync(join(d, `a${String(i).padStart(5, "0")}`), "");
    mkdirSync(join(d, "ssh-AbC"));
    mkdirSync(join(d, "ssh-zz"));
    writeFileSync(join(d, "xssh-no"), "");
    expect((await fsList({ path: d })).entries.some((e) => e.name.startsWith("ssh-"))).toBe(false);
    expect(await fsList({ path: d, prefix: "ssh-" })).toEqual({
      entries: [
        { name: "ssh-AbC", type: "dir" },
        { name: "ssh-zz", type: "dir" },
      ],
      truncated: false,
    });
    const schema = OP_SCHEMAS["fs.list"]!.params;
    expect(schema.safeParse({ path: "/remote/tmp", prefix: "ssh-" }).success).toBe(true);
    expect(schema.safeParse({ path: "/remote/tmp", prefix: "a/b" }).success).toBe(false);
    expect(schema.safeParse({ path: "/remote/tmp", prefix: "" }).success).toBe(false);
  });
});
