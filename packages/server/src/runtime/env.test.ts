// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolvePaths } from "./basics.ts";
import { agentEnvFrom, denyReadEntries, denyReadFilesToCreate, denyReadPaths, ensureFilesExist } from "./env.ts";
import { legacyMasterKeyFile } from "./master-key.ts";

const HOST = {
  OS: "Windows_NT",
  NUMBER_OF_PROCESSORS: "8",
  PROCESSOR_ARCHITECTURE: "AMD64",
  PSModulePath: "C:\\Windows\\system32\\WindowsPowerShell\\v1.0\\Modules",
  ALLUSERSPROFILE: "C:\\ProgramData",
  PUBLIC: "C:\\Users\\Public",
  HTTPS_PROXY: "http://127.0.0.1:1080",
  OPENAI_API_KEY: "sk-should-not-pass",
};

it("Windows 上不联网的 Agent 也补上 D-167 那六个系统变量，但没有代理变量", () => {
  const env = agentEnvFrom(HOST, false, "win32");
  expect(Object.keys(env).sort()).toEqual(["ALLUSERSPROFILE", "NUMBER_OF_PROCESSORS", "OS", "PROCESSOR_ARCHITECTURE", "PSModulePath", "PUBLIC"]);
});

it("联网的 Agent 再加上代理变量；密钥一律不带", () => {
  const env = agentEnvFrom(HOST, true, "win32");
  expect(env.OS).toBe("Windows_NT");
  expect(env.HTTPS_PROXY).toBe("http://127.0.0.1:1080");
  expect(env.OPENAI_API_KEY).toBeUndefined();
});

it("别的系统上只有联网时的代理变量", () => {
  expect(agentEnvFrom(HOST, false, "linux")).toEqual({});
  expect(agentEnvFrom(HOST, true, "linux")).toEqual({ HTTPS_PROXY: "http://127.0.0.1:1080" });
});

describe("拒绝读取列表里的文件（elevated 会把不存在的文件建成同名目录，docs/spikes/windows.md 4.1）", () => {
  let dir: string;
  beforeEach(() => (dir = mkdtempSync(join(tmpdir(), "od-denyread-"))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const input = () => {
    const home = join(dir, "home");
    return { paths: resolvePaths(join(dir, "data"), join(dir, "keys", "master.key")), home, codexHome: join(dir, "codex-home") };
  };

  it("每条标出文件还是目录；denyReadPaths 还是原来那份列表", () => {
    const i = input();
    const entries = denyReadEntries(i);
    expect(denyReadPaths(i)).toEqual(entries.map((e) => e.path));
    const kindOf = (p: string) => entries.find((e) => e.path === p)?.kind;
    expect(kindOf(join(i.home, ".npmrc"))).toBe("file");
    expect(kindOf(join(i.home, ".docker", "config.json"))).toBe("file");
    expect(kindOf(join(i.codexHome, "auth.json"))).toBe("file");
    expect(kindOf(join(i.home, ".ssh"))).toBe("dir");
    expect(kindOf(i.paths.outputsDir)).toBe("dir");
    // 记忆和用户档案的 git 仓库（m3-spec 3.2）：整个目录拒绝读取，Agent 读不到 Dot 的记忆和你的档案。
    expect(entries).toContainEqual({ path: join(i.paths.dataDir, "memory"), kind: "dir" });
    expect(kindOf(i.paths.memoryDir)).toBe("dir");
  });

  it("要先建的文件：不含主密钥（新旧位置都不建）和目录；.json 写 {}，Codex 的 auth.json 留空", () => {
    const i = input();
    const files = denyReadFilesToCreate(i);
    const paths = files.map((f) => f.path);
    expect(paths).not.toContain(i.paths.masterKeyFile);
    expect(paths).not.toContain(legacyMasterKeyFile(i.paths.dataDir));
    expect(paths).not.toContain(join(i.home, ".ssh"));
    expect(paths).toEqual(
      expect.arrayContaining([
        join(i.home, ".netrc"),
        join(i.home, ".git-credentials"),
        join(i.home, ".npmrc"),
        join(i.home, ".pypirc"),
        join(i.home, ".kube", "config"),
        join(i.home, ".docker", "config.json"),
        join(i.home, ".claude", ".credentials.json"),
      ]),
    );
    const content = (p: string) => files.find((f) => f.path === p)?.content;
    expect(content(join(i.home, ".docker", "config.json"))).toBe("{}\n");
    expect(content(join(i.home, ".claude", ".credentials.json"))).toBe("{}\n");
    expect(content(join(i.codexHome, "auth.json"))).toBe("");
    expect(content(join(i.home, ".npmrc"))).toBe("");
  });

  it("不存在的建成空文件（父目录一起建），已有的一个字节都不动", () => {
    const i = input();
    mkdirSync(i.home, { recursive: true });
    writeFileSync(join(i.home, ".npmrc"), "registry=https://example.com/\n");
    const created = ensureFilesExist(denyReadFilesToCreate(i));
    expect(created).not.toContain(join(i.home, ".npmrc"));
    expect(created).toContain(join(i.home, ".git-credentials"));
    expect(readFileSync(join(i.home, ".npmrc"), "utf8")).toBe("registry=https://example.com/\n");
    expect(statSync(join(i.home, ".git-credentials")).isFile()).toBe(true);
    expect(readFileSync(join(i.home, ".docker", "config.json"), "utf8")).toBe("{}\n");
    if (process.platform !== "win32") expect(statSync(join(i.home, ".netrc")).mode & 0o777).toBe(0o600);
    // 再跑一次什么都不建
    expect(ensureFilesExist(denyReadFilesToCreate(i))).toEqual([]);
  });

  it("那里已经是个目录：抛错（不能带着缺口用 elevated），其余的照样建", () => {
    const i = input();
    mkdirSync(join(i.home, ".git-credentials"), { recursive: true });
    expect(() => ensureFilesExist(denyReadFilesToCreate(i))).toThrow(`没能先建好拒绝读取的文件：${join(i.home, ".git-credentials")} 不是文件`);
    expect(statSync(join(i.home, ".npmrc")).isFile()).toBe(true);
  });
});
