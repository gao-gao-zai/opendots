// SPDX-License-Identifier: GPL-3.0-or-later
// 事实校验表（m7-spec 3.5）：每一项不合格都抛 FactError，说清是哪一项；不退回默认值。
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { FactError, factPath, loginFacts, parseSemver, unsupportedReason, validateHelloFacts, validateProbeFields, type ProbeFacts } from "./facts.ts";
import type { HelperHello } from "@opendots/remote-helper/protocol";

const NODE = "/home/me/.nvm/versions/node/v24.1.0/bin/node";

function base(): Record<string, string | Buffer> {
  return {
    kernel: "Linux",
    arch: "x86_64",
    libc: "glibc",
    uid: "1000",
    user_name: "me",
    os_id: "ubuntu",
    os_id_like: "debian",
    os_version_id: "24.04",
    os_pretty: "Ubuntu 24.04.3 LTS",
    passwd_home: "/home/me",
    env_home: "/home/me",
    cwd: "/home/me",
    env_path: "/usr/local/bin:/usr/bin:/bin",
    env_user: "me",
    env_shell: "/bin/bash",
    env_lang: "C.UTF-8",
    codex_home: "",
    boot_id: "3f2b6a1e-1d2c-4e5f-8a9b-0c1d2e3f4a5b",
    machine_id_hash: "a".repeat(64),
    env_names: "PATH\nHOME\nhttps_proxy\nNO_PROXY",
    proxies: "https_proxy\t*.example.com\nNO_PROXY\t-",
    node_src: "dir",
    node_path: NODE,
    node_ver: "v24.1.0",
    git_src: "path",
    git_path: "/usr/bin/git",
    git_ver: "git version 2.43.0",
    codex_src: "path",
    codex_path: "/usr/lib/node_modules/@openai/codex/bin/codex.js",
    codex_ver: "codex-cli 0.169.0",
    claude_src: "",
    claude_path: "",
    claude_ver: "",
    bwrap_src: "path",
    bwrap_path: "/usr/bin/bwrap",
    bwrap_ver: "bubblewrap 0.9.0",
    npm_src: "node_dir",
    npm_path: "/home/me/.nvm/versions/node/v24.1.0/lib/node_modules/npm/bin/npm-cli.js",
    npm_ver: "10.9.0",
    codex_login: "chatgpt",
    systemd_user: "no",
    systemd_system: "yes",
    cgroup2: "yes",
    disk_free_kib: "123456",
    helper_installed: "no",
    runsh_installed: "no",
    runner_installed: "none",
    claude_sdk_dir: "",
    claude_sdk_ver: "",
    node_link: NODE,
  };
}

function run(over: Record<string, string | Buffer | undefined> = {}): ProbeFacts {
  const m = new Map<string, Buffer>();
  for (const [k, v] of Object.entries({ ...base(), ...over })) if (v !== undefined) m.set(k, Buffer.from(v));
  return validateProbeFields(m);
}

function factOf(over: Record<string, string | Buffer | undefined>): string {
  try {
    run(over);
  } catch (e) {
    if (e instanceof FactError) return e.fact;
    throw e;
  }
  return "(passed)";
}

describe("探测事实", () => {
  it("合格的一份", () => {
    const f = run();
    expect(f.home).toBe("/home/me");
    expect(f.bootId).toBe("3f2b6a1e1d2c4e5f8a9b0c1d2e3f4a5b");
    expect(f.osRelease).toEqual({ id: "ubuntu", idLike: ["debian"], versionId: "24.04", prettyName: "Ubuntu 24.04.3 LTS" });
    expect(f.programs.node.version).toBe("24.1.0");
    expect(f.programs.claude).toEqual({ source: null, path: null, versionText: null, version: null });
    expect(f.nodeLink).toEqual({ path: NODE, sha256: createHash("sha256").update(NODE).digest("hex") });
    expect(f.proxies).toEqual([
      { name: "https_proxy", host: "*.example.com" },
      { name: "NO_PROXY", host: null },
    ]);
    expect(f.installed).toEqual({ helper: false, runSh: false, runner: null });
    expect(f.diskFreeKiB).toBe(123456);
    expect(f.claudeSdk).toBeNull();
    expect(f.codexHome).toBeNull();
  });

  it("服务器环境里的 CODEX_HOME（8.4）：记下规范化的路径，不规范的不合格", () => {
    expect(run({ codex_home: "/data/codex-home" }).codexHome).toBe("/data/codex-home");
    expect(factOf({ codex_home: "/data/../codex" })).toBe("codex_home");
    expect(factOf({ codex_home: "rel/codex" })).toBe("codex_home");
    expect(factOf({ codex_home: undefined })).toBe("codex_home");
  });

  it("服务器自己装的 SDK（8.2）：目录和版本都有时记下", () => {
    const f = run({ claude_sdk_dir: "/home/me/.opendots-remote/claude-sdk/0.3.326", claude_sdk_ver: "0.3.326" });
    expect(f.claudeSdk).toEqual({ dir: "/home/me/.opendots-remote/claude-sdk/0.3.326", version: "0.3.326" });
  });

  it.each([
    ["passwd 的 home 带尾斜杠（脚本 realpath 过不会这样，到了就拒绝）", { env_home: "/home/me/", passwd_home: "/home/me/" }, "passwd_home"],
    ["HOME 含 ..", { env_home: "/home/x/../me", passwd_home: "/home/x/../me" }, "passwd_home"],
    ["HOME 含换行", { env_home: "/home/me\n", passwd_home: "/home/me\n" }, "passwd_home"],
    ["HOME 不是这个 uid 的 home", { env_home: "/tmp/fake" }, "env_home"],
    ["HOME 没设", { env_home: "" }, "env_home"],
    ["HOME 是相对路径", { env_home: "me" }, "env_home"],
    ["HOME 有双斜杠", { env_home: "//home/me" }, "env_home"],
    ["路径太长", { cwd: `/${"a".repeat(4096)}` }, "cwd"],
    ["工作目录不是 home（home 进不去，sshd 退到 /）", { cwd: "/" }, "cwd"],
    ["工作目录是 home 下的子目录", { cwd: "/home/me/sub" }, "cwd"],
    ["程序路径不规范", { git_path: "/usr/bin/./git" }, "git_path"],
    ["程序路径含 NUL", { git_path: "/usr/bin/git\u0000x" }, "git_path"],
    ["不是 UTF-8", { git_path: Buffer.from([0x2f, 0xff, 0xfe]) }, "git_path"],
    ["来源和路径对不上", { claude_src: "path" }, "claude_path"],
    ["来源不认识", { git_src: "magic" }, "git_src"],
    ["uid 是负数", { uid: "-1" }, "uid"],
    ["uid 不是数字", { uid: "root" }, "uid"],
    ["uid 太大", { uid: "4294967296" }, "uid"],
    ["boot id 长度不对", { boot_id: "abc" }, "boot_id"],
    ["machine-id 哈希不是十六进制", { machine_id_hash: "z".repeat(64) }, "machine_id_hash"],
    ["PATH 有相对的一段", { env_path: "/usr/bin:bin" }, "env_path"],
    ["PATH 有空的一段", { env_path: "/usr/bin::/bin" }, "env_path"],
    ["PATH 含换行", { env_path: "/usr/bin\n/bin" }, "env_path"],
    ["SHELL 含换行", { env_shell: "/bin/sh\n" }, "env_shell"],
    ["LANG 含 NUL", { env_lang: "C\u0000" }, "env_lang"],
    ["环境变量名不合格", { env_names: "PATH\nBAD-NAME" }, "env_names"],
    ["环境变量名超过 512 个", { env_names: Array.from({ length: 513 }, (_, i) => `V${i}`).join("\n") }, "env_names"],
    ["node 链接指向别处", { node_link: "/usr/bin/node" }, "node_link"],
    ["找到了 node 却没链接", { node_link: "" }, "node_link"],
    ["yes/no 不合格", { cgroup2: "maybe" }, "cgroup2"],
    ["磁盘不是数字", { disk_free_kib: "lots" }, "disk_free_kib"],
    ["代理一栏混进别的变量", { proxies: "OPENAI_API_KEY\tsk" }, "proxies"],
    ["缺一项", { kernel: undefined }, "kernel"],
    ["libc 不认识", { libc: "bionic" }, "libc"],
    ["SDK 只有目录没有版本", { claude_sdk_dir: "/home/me/.opendots-remote/claude-sdk/0.3.326" }, "claude_sdk_dir"],
    ["SDK 只有版本没有目录", { claude_sdk_ver: "0.3.326" }, "claude_sdk_dir"],
    ["SDK 版本不是 x.y.z", { claude_sdk_dir: "/home/me/.opendots-remote/claude-sdk/x", claude_sdk_ver: "0.3.326-beta" }, "claude_sdk_ver"],
    ["SDK 目录不规范", { claude_sdk_dir: "/home/me/.opendots-remote/claude-sdk/../x", claude_sdk_ver: "0.3.326" }, "claude_sdk_dir"],
    ["codex 的登录状态不认识（不收原文）", { codex_login: "Logged in using an API key - sk-***abc" }, "codex_login"],
    ["codex 的登录状态退出码太长", { codex_login: "error:1234" }, "codex_login"],
    ["缺 codex 的登录状态", { codex_login: undefined }, "codex_login"],
  ])("%s", (_name, over, fact) => {
    expect(factOf(over)).toBe(fact);
  });

  it("版本解析不了记版本未知", () => {
    expect(run({ git_ver: "git (weird build)" }).programs.git).toMatchObject({ versionText: "git (weird build)", version: null });
    expect(parseSemver("2.1.326 (Claude Code)")).toBe("2.1.326");
    expect(parseSemver("v26.13.1")).toBe("26.13.1");
  });

  it("登录状态（2.3、9.2）：只存状态和本机写的说明；claude 照实标未知", () => {
    const f = run();
    expect(f.codexLogin).toBe("chatgpt");
    expect(loginFacts(f)).toEqual({
      codex: { state: "logged_in", detail: "已登录（ChatGPT）" },
      claude: { state: "unknown", detail: "没找到 claude，没检查登录状态" },
    });
    const withClaude = run({ claude_src: "path", claude_path: "/usr/bin/claude", claude_ver: "2.1.326 (Claude Code)" });
    expect(loginFacts(withClaude).claude).toEqual({ state: "unknown", detail: expect.stringContaining("登录状态未知") });
    const codex = (t: string) => loginFacts(run({ codex_login: t })).codex;
    expect(codex("api_key")).toEqual({ state: "logged_in", detail: "已登录（API 密钥）" });
    expect(codex("logged_in").state).toBe("logged_in");
    expect(codex("not_logged_in")).toMatchObject({ state: "not_logged_in" });
    expect(codex("timeout")).toMatchObject({ state: "unknown", detail: expect.stringContaining("没结束") });
    expect(codex("no_timeout")).toMatchObject({ state: "unknown", detail: expect.stringContaining("timeout") });
    expect(codex("error:2")).toMatchObject({ state: "unknown", detail: expect.stringContaining("退出码 2") });
    expect(loginFacts(run({ codex_login: "", codex_src: "", codex_path: "", codex_ver: "" })).codex).toMatchObject({ state: "unknown", detail: expect.stringContaining("没找到 codex") });
  });

  it("打码后的主机字符不对就换成 ***", () => {
    expect(run({ proxies: "HTTPS_PROXY\t<script>" }).proxies).toEqual([{ name: "HTTPS_PROXY", host: "***" }]);
  });

  it("factPath 给别的块用", () => {
    expect(factPath("codexHome", "/home/me/.codex")).toBe("/home/me/.codex");
    expect(() => factPath("codexHome", "/home/me/.codex/")).toThrow(FactError);
  });

  it("能不能用：不是 Linux、架构不对、没有 Node 22", () => {
    expect(unsupportedReason(run())).toBeNull();
    expect(unsupportedReason(run({ kernel: "Darwin" }))).toMatch(/不是 Linux/);
    expect(unsupportedReason(run({ arch: "riscv64" }))).toMatch(/架构/);
    expect(unsupportedReason(run({ node_ver: "v20.11.0" }))).toMatch(/低于 22/);
    expect(unsupportedReason(run({ node_ver: "node??" }))).toMatch(/版本未知/);
    expect(unsupportedReason(run({ node_src: "", node_path: "", node_ver: "", node_link: "" }))).toMatch(/没有 Node/);
    expect(unsupportedReason(run({ node_src: "setting_bad", node_path: "", node_ver: "", node_link: "" }))).toMatch(/机器设置/);
  });
});

describe("HELLO 里的事实", () => {
  const hello: HelperHello = {
    protocol: 1,
    helperVersion: "b".repeat(64),
    bootId: "c".repeat(32),
    identity: { machineIdHash: "d".repeat(64), uid: 0 },
    isolation: "systemd-system",
    forwardPort: 40123,
    cleanup: { gone: [], stuck: [], unknown: [] },
  };
  it("转发端口在 fetch 禁用表里不行", () => {
    expect(() => validateHelloFacts(hello)).not.toThrow();
    expect(() => validateHelloFacts({ ...hello, forwardPort: null })).not.toThrow();
    expect(() => validateHelloFacts({ ...hello, forwardPort: 6000 })).toThrow(expect.objectContaining({ fact: "forwardPort" }));
  });
  it("助手版本和传过去的不一样不行", () => {
    expect(() => validateHelloFacts(hello, "b".repeat(64))).not.toThrow();
    expect(() => validateHelloFacts(hello, "e".repeat(64))).toThrow(expect.objectContaining({ fact: "helperVersion" }));
  });
});
