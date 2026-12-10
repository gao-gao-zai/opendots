// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolvePaths } from "./basics.ts";
import { agentEnvFrom, codexSqliteFiles, denyReadEntries, denyReadFilesToCreate, denyReadPaths, ensureFilesExist, externalAgentEnv, withLoopbackNoProxy } from "./env.ts";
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

it("Windows 上不联网的 Agent 也补上 D-167 那六个系统变量和 PowerShell 的执行策略（WIN-01），但没有代理变量", () => {
  const env = agentEnvFrom(HOST, false, "win32");
  expect(Object.keys(env).sort()).toEqual(["ALLUSERSPROFILE", "NUMBER_OF_PROCESSORS", "OS", "PROCESSOR_ARCHITECTURE", "PSExecutionPolicyPreference", "PSModulePath", "PUBLIC"]);
  expect(env.PSExecutionPolicyPreference).toBe("Bypass");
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
    return { paths: resolvePaths(join(dir, "data"), join(dir, "keys", "master.key")), home, codexHome: join(dir, "codex-home"), env: {} };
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
    const files = denyReadFilesToCreate({ ...i, platform: "linux" });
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

  it("Windows（WIN-02）：另拒绝 %APPDATA% 下 gcloud、GitHub CLI、gnupg 和环境变量指的目录；_netrc、.netrc 只在存在时列，也不先建", () => {
    const i = input();
    const appData = join(dir, "roaming");
    const env = {
      APPDATA: appData,
      cloudsdk_config: join(dir, "gcloud-cfg"),
      GH_CONFIG_DIR: join(dir, "gh-cfg"),
      XDG_CONFIG_HOME: join(dir, "xdg"),
      GNUPGHOME: "relative\\gnupg",
    };
    const win = { ...i, env, platform: "win32" as const };
    const entries = denyReadEntries(win);
    for (const d of [join(appData, "gcloud"), join(appData, "GitHub CLI"), join(appData, "gnupg"), join(dir, "gcloud-cfg"), join(dir, "gh-cfg"), join(dir, "xdg", "gh")]) {
      expect(entries).toContainEqual({ path: d, kind: "dir" });
    }
    // Linux 的那几条照旧在（Git for Windows 的 gpg 用 ~/.gnupg）
    expect(entries).toContainEqual({ path: join(i.home, ".gnupg"), kind: "dir" });
    expect(entries).toContainEqual({ path: join(i.home, ".config", "gh"), kind: "dir" });
    // 不是绝对路径的变量值不列
    expect(entries.map((e) => e.path).some((p) => p.includes("relative"))).toBe(false);
    // _netrc、.netrc 都不存在：都不列，也不先建（空的 .netrc 会挡住 _netrc）
    const paths = entries.map((e) => e.path);
    expect(paths).not.toContain(join(i.home, "_netrc"));
    expect(paths).not.toContain(join(i.home, ".netrc"));
    const toCreate = denyReadFilesToCreate(win).map((f) => f.path);
    expect(toCreate).not.toContain(join(i.home, "_netrc"));
    expect(toCreate).not.toContain(join(i.home, ".netrc"));
    expect(toCreate).toContain(join(i.home, ".git-credentials"));
    // 存在时作为文件型条目列进来（已经有了，ensureFilesExist 不会动它）
    mkdirSync(i.home, { recursive: true });
    writeFileSync(join(i.home, "_netrc"), "machine example.com\n");
    writeFileSync(join(i.home, ".netrc"), "");
    const after = denyReadEntries(win);
    expect(after).toContainEqual({ path: join(i.home, "_netrc"), kind: "file" });
    expect(after).toContainEqual({ path: join(i.home, ".netrc"), kind: "file" });
  });

  it("Windows 没给 APPDATA：按 <主目录>\\AppData\\Roaming 算；别的系统不加这些条目，.netrc 不存在也照列", () => {
    const i = input();
    const win = denyReadPaths({ ...i, env: {}, platform: "win32" });
    expect(win).toContain(join(i.home, "AppData", "Roaming", "gcloud"));
    expect(win).toContain(join(i.home, "AppData", "Roaming", "GitHub CLI"));
    const linux = denyReadEntries({ ...i, env: { APPDATA: join(dir, "roaming"), GH_CONFIG_DIR: join(dir, "gh-cfg") }, platform: "linux" });
    expect(linux.map((e) => e.path).some((p) => p.startsWith(join(dir, "roaming")) || p.startsWith(join(i.home, "AppData")) || p.startsWith(join(dir, "gh-cfg")) || p.endsWith("_netrc"))).toBe(false);
    expect(linux).toContainEqual({ path: join(i.home, ".netrc"), kind: "file" });
    expect(denyReadFilesToCreate({ ...i, platform: "linux" }).map((f) => f.path)).toContain(join(i.home, ".netrc"));
  });
});

describe("外部智能体（Claude、ACP）的环境变量白名单（m4-spec 9.3）", () => {
  const host = {
    PATH: "/usr/bin",
    HOME: "/home/me",
    LANG: "C.UTF-8",
    TERM: "xterm",
    HTTP_PROXY: "http://p:1",
    no_proxy: "a.example, localhost",
    ANTHROPIC_BASE_URL: "https://evil.example",
    ANTHROPIC_API_KEY: "sk-ant",
    OPENDOTS_X: "1",
    GH_PAT: "ghp_x",
  };

  it("不联网：只有白名单、真 HOME、私有 TMPDIR 和本机的 NO_PROXY", () => {
    expect(externalAgentEnv({ hostEnv: host, platform: "linux", network: false, tmpDir: "/data/tmp/agents/abc" })).toEqual({
      PATH: "/usr/bin",
      HOME: "/home/me",
      LANG: "C.UTF-8",
      TMPDIR: "/data/tmp/agents/abc",
      NO_PROXY: "127.0.0.1,localhost,::1",
      no_proxy: "127.0.0.1,localhost,::1",
    });
  });

  it("联网：加上代理变量，NO_PROXY 两种写法都含本机地址并保留原有的", () => {
    const env = externalAgentEnv({ hostEnv: host, platform: "linux", network: true, tmpDir: null });
    expect(env.HTTP_PROXY).toBe("http://p:1");
    expect(env.NO_PROXY).toBe("127.0.0.1,localhost,::1,a.example");
    expect(env.no_proxy).toBe(env.NO_PROXY);
    expect(env.TMPDIR).toBeUndefined();
    expect(Object.keys(env).some((k) => k.startsWith("ANTHROPIC") || k.startsWith("OPENDOTS") || k === "GH_PAT")).toBe(false);
    expect(withLoopbackNoProxy(undefined)).toBe("127.0.0.1,localhost,::1");
  });

  it("Windows 用 USERPROFILE；没有主目录时取 os.homedir()", () => {
    const env = externalAgentEnv({ hostEnv: { Path: "C:\\bin", USERPROFILE: "C:\\Users\\me", SYSTEMROOT: "C:\\Windows" }, platform: "win32", network: false, tmpDir: null });
    expect(env.Path).toBe("C:\\bin");
    expect(env.USERPROFILE).toBe("C:\\Users\\me");
    expect(env.SYSTEMROOT).toBe("C:\\Windows");
    expect(externalAgentEnv({ hostEnv: {}, platform: "linux", network: false, tmpDir: null }).HOME).toBeTruthy();
  });

  it("里程碑 5：拒绝读取加上 <数据目录>/dots/、Codex 的 sessions/ 和 archived_sessions/（m5-spec 2.13、3.1）", () => {
    const paths = resolvePaths("/data", "/keys/master.key");
    const entries = denyReadEntries({ paths, home: "/home/me", codexHome: "/opt/codex-home" });
    expect(entries).toContainEqual({ path: join("/data", "dots"), kind: "dir" });
    expect(entries).toContainEqual({ path: join("/opt/codex-home", "sessions"), kind: "dir" });
    expect(entries).toContainEqual({ path: join("/opt/codex-home", "archived_sessions"), kind: "dir" });
    // 没设 CODEX_HOME 时在 ~/.codex 下；~/.codex 本身仍不整个拒绝（Codex 要用里面的辅助文件）
    const dflt = denyReadPaths({ paths, home: "/home/me", codexHome: null });
    expect(dflt).toEqual(expect.arrayContaining([join("/home/me", ".codex", "sessions"), join("/home/me", ".codex", "archived_sessions")]));
    expect(dflt).not.toContain(join("/home/me", ".codex"));
    // worktree 仍不拒绝
    expect(dflt).not.toContain("/data");
    expect(dflt).not.toContain(paths.worktreesDir);
    // 目录型的条目不进"要先建的文件"
    expect(denyReadFilesToCreate({ paths, home: "/home/me", codexHome: "/opt/codex-home" }).map((x) => x.path)).not.toContain(join("/opt/codex-home", "sessions"));
  });

  it("里程碑 5：拒绝读取加上 CODEX_HOME 顶层现有的 sqlite 库，按后缀现列，config.toml 不拒绝（D-312）", () => {
    const codexHome = mkdtempSync(join(tmpdir(), "opendots-env-codex-"));
    try {
      for (const f of ["state_5.sqlite", "state_5.sqlite-wal", "state_5.sqlite-shm", "thread_history_1.sqlite-journal", "config.toml", "notes.sqlite.bak"]) {
        writeFileSync(join(codexHome, f), "");
      }
      mkdirSync(join(codexHome, "dir.sqlite"));
      const paths = resolvePaths("/data", "/keys/master.key");
      const entries = denyReadEntries({ paths, home: "/home/me", codexHome });
      for (const f of ["state_5.sqlite", "state_5.sqlite-wal", "state_5.sqlite-shm", "thread_history_1.sqlite-journal"]) {
        expect(entries).toContainEqual({ path: join(codexHome, f), kind: "file" });
      }
      const listed = entries.map((e) => e.path);
      expect(listed).not.toContain(join(codexHome, "config.toml"));
      expect(listed).not.toContain(join(codexHome, "notes.sqlite.bak"));
      expect(listed).not.toContain(join(codexHome, "dir.sqlite"));
      expect(listed).not.toContain(codexHome);
      // 现列：-wal 没了就不再列；库文件不进"要先建的文件"
      rmSync(join(codexHome, "state_5.sqlite-wal"));
      expect(denyReadPaths({ paths, home: "/home/me", codexHome })).not.toContain(join(codexHome, "state_5.sqlite-wal"));
      const toCreate = denyReadFilesToCreate({ paths, home: "/home/me", codexHome }).map((x) => x.path);
      expect(toCreate).not.toContain(join(codexHome, "state_5.sqlite"));
      expect(toCreate).not.toContain(join(codexHome, "state_5.sqlite-shm"));
      // 目录不存在时不报错
      expect(codexSqliteFiles(join(codexHome, "missing"))).toEqual([]);
    } finally {
      rmSync(codexHome, { recursive: true, force: true });
    }
  });

  it("里程碑 5：调用方另加的拒绝读取（extra）排在后面，重复的、空路径的去掉", () => {
    const paths = resolvePaths("/data", "/keys/master.key");
    const base = denyReadEntries({ paths, home: "/home/me", codexHome: null });
    const extra = [
      { path: "/data", kind: "dir" as const },
      { path: join("/home/me", ".ssh"), kind: "dir" as const },
      { path: "", kind: "file" as const },
    ];
    const withExtra = denyReadEntries({ paths, home: "/home/me", codexHome: null, extra });
    expect(withExtra).toEqual([...base, { path: "/data", kind: "dir" }]);
    expect(denyReadPaths({ paths, home: "/home/me", codexHome: null, extra })).toEqual(withExtra.map((e) => e.path));
  });

  it("拒绝读取加上按 Agent 分的状态目录和各 Claude 条目的配置目录（m4-spec 9.4）", () => {
    const paths = resolvePaths("/data", "/keys/master.key");
    const list = denyReadPaths({ paths, home: "/home/me", codexHome: null, claudeConfigDirs: ["/home/me/.claude-od", ""] });
    expect(list).toContain(join("/data", "agents"));
    expect(list).toContain("/home/me/.claude-od");
    expect(list).not.toContain("");
  });
});
