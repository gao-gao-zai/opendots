// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { deniedSegment, extraDenyPaths, innermostRoot, isDeniedName, isWithin, pathStringProblem } from "./paths.ts";

describe("纯字符串检查（4.3 第 3 条路径检查第 1 步）", () => {
  it("所有平台都挡 .. 和 NUL", () => {
    for (const p of ["../x", "a/../../b", "a/..", ".."]) expect(pathStringProblem(p, "linux")).toMatch(/\.\./);
    expect(pathStringProblem("a\0b", "linux")).toMatch(/NUL/);
    expect(pathStringProblem("src/a.ts", "linux")).toBeNull();
    expect(pathStringProblem("/abs/path/..foo", "linux")).toBeNull(); // ..foo 只是名字
    expect(pathStringProblem("x".repeat(5000), "linux")).toMatch(/太长/);
  });

  it("Windows：UNC、\\\\?\\、\\\\.\\pipe\\、\\??\\、不带盘符的根路径、盘符相对路径都挡", () => {
    const bad = [
      "\\\\host\\share\\x",
      "//host/share/x",
      "\\\\?\\C:\\x",
      "\\\\.\\pipe\\evil",
      "\\\\.\\C:",
      "\\??\\C:\\x",
      "\\windows\\system32",
      "C:foo",
    ];
    for (const p of bad) expect(pathStringProblem(p, "win32"), p).not.toBeNull();
    expect(pathStringProblem("C:\\proj\\src\\a.ts", "win32")).toBeNull();
    expect(pathStringProblem("src\\a.ts", "win32")).toBeNull();
    expect(pathStringProblem("C:/proj/src/a.ts", "win32")).toBeNull();
  });

  it("Windows：备用数据流和设备名（带扩展名、末尾的点和空格、上标数字也算）", () => {
    for (const p of ["a.txt:stream", "a.txt::$DATA", "src\\x:y"]) expect(pathStringProblem(p, "win32"), p).toMatch(/:/);
    for (const p of ["CON", "nul", "src\\NUL.txt", "aux.tar.gz", "COM1", "lpt9.log", "con ", "PRN.", "COM¹", "CONIN$", "clock$"]) {
      expect(pathStringProblem(p, "win32"), p).toMatch(/设备名/);
    }
    for (const p of ["console.log", "nullable.ts", "com10", "auxiliary"]) expect(pathStringProblem(p, "win32"), p).toBeNull();
    // Linux 上这些是普通文件名
    expect(pathStringProblem("con", "linux")).toBeNull();
    expect(pathStringProblem("a.txt:stream", "linux")).toBeNull();
  });

  it("Windows：只由点和空格组成的段（`.. `、`...`）当作 ..", () => {
    for (const p of ["a\\.. \\b", "...\\x", "a\\..\\b", ".."]) expect(pathStringProblem(p, "win32"), p).toMatch(/\.\./);
    expect(pathStringProblem(".\\a", "win32")).toBeNull();
  });
});

describe("按名字拒绝读取", () => {
  it("spec 列的名字都挡，不区分大小写", () => {
    const denied = [
      ".git",
      ".env",
      ".env.local",
      ".env.example",
      ".envrc",
      "server.pem",
      "tls.KEY",
      "a.p12",
      "a.pfx",
      "a.keystore",
      "a.jks",
      "vault.kdbx",
      "id_rsa",
      "id_rsa.pub",
      "id_ed25519",
      "id_ecdsa_sk",
      "id_dsa",
      ".npmrc",
      ".pypirc",
      ".netrc",
      "_netrc",
      ".git-credentials",
      ".pgpass",
      ".htpasswd",
      "credentials",
      "credentials.json",
      "terraform.tfstate",
      "terraform.tfstate.backup",
      "prod.tfvars",
      ".bash_history",
      ".zsh_history",
      ".python_history",
      ".ENV",
    ];
    for (const n of denied) expect(isDeniedName(n, "linux"), n).toBe(true);
    for (const n of ["env.ts", "readme.md", "keys.ts", "monkey.txt", "id.ts", "history.md", "git.ts", ".gitignore", ".github", "src"]) {
      expect(isDeniedName(n, "linux"), n).toBe(false);
    }
  });

  it("Windows 去掉末尾的点和空格再比（`.env.` 打开的就是 .env）", () => {
    expect(isDeniedName(".env.", "win32")).toBe(true);
    expect(isDeniedName("id_rsa ", "win32")).toBe(true);
    expect(isDeniedName(".git.", "win32")).toBe(true);
  });

  it("路径的每一段都查", () => {
    expect(deniedSegment(".git/config", "linux")).toBe(".git");
    expect(deniedSegment("a/b/.env", "linux")).toBe(".env");
    expect(deniedSegment("keys\\id_rsa", "win32")).toBe("id_rsa");
    expect(deniedSegment("src/a.ts", "linux")).toBeNull();
    expect(deniedSegment("", "linux")).toBeNull();
  });
});

describe("根目录判断", () => {
  it("本身或在下面才算；名字前缀相同的兄弟目录不算", () => {
    expect(isWithin("/r", "/r", "linux")).toBe(true);
    expect(isWithin("/r", "/r/a/b", "linux")).toBe(true);
    expect(isWithin("/r", "/rx", "linux")).toBe(false);
    expect(isWithin("/r", "/", "linux")).toBe(false);
    expect(isWithin("/r", "/r/../etc", "linux")).toBe(false);
    expect(isWithin("/r/a", "/r/a/..foo", "linux")).toBe(true);
  });

  it("根目录套在一起时取包含它的最里面那个，和根目录的先后无关；都不包含时返回 -1", () => {
    const roots = ["/p", "/p/data/worktrees/w", "/q"];
    expect(innermostRoot(roots, "/p/data/worktrees/w/README.md", "linux")).toBe(1);
    expect(innermostRoot(roots, "/p/data/worktrees/w", "linux")).toBe(1);
    expect(innermostRoot([...roots].reverse(), "/p/data/worktrees/w/a", "linux")).toBe(1);
    expect(innermostRoot(roots, "/p/data/worktrees/other/a", "linux")).toBe(0);
    expect(innermostRoot(roots, "/p/README.md", "linux")).toBe(0);
    expect(innermostRoot(roots, "/q/x", "linux")).toBe(2);
    expect(innermostRoot(roots, "/r/x", "linux")).toBe(-1);
    expect(innermostRoot(["C:\\Proj", "C:\\Proj\\Data\\W"], "c:\\proj\\data\\w\\a.ts", "win32")).toBe(1);
  });

  it("Windows 不区分大小写", () => {
    expect(isWithin("C:\\Proj", "c:\\proj\\SRC\\a.ts", "win32")).toBe(true);
    expect(isWithin("C:\\Proj", "D:\\proj", "win32")).toBe(false);
    expect(isWithin("C:\\Proj", "C:\\Project", "win32")).toBe(false);
  });
});

describe("浏览器配置和凭据目录", () => {
  it("Linux、macOS 的位置都列上", () => {
    const l = extraDenyPaths({ home: "/home/u", platform: "linux" });
    for (const p of [
      "/home/u/.config/google-chrome",
      "/home/u/.config/chromium",
      "/home/u/.config/microsoft-edge",
      "/home/u/.config/BraveSoftware",
      "/home/u/.mozilla",
      "/home/u/.config/Code",
      "/home/u/Library/Application Support/Google/Chrome",
      "/home/u/Library/Keychains",
    ]) {
      expect(l).toContain(p);
    }
  });

  it("Windows 用 APPDATA、LOCALAPPDATA，含 Credentials、Protect", () => {
    const w = extraDenyPaths({
      home: "C:\\Users\\u",
      env: { APPDATA: "C:\\Users\\u\\AppData\\Roaming", LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" },
      platform: "win32",
    });
    for (const p of [
      "C:\\Users\\u\\AppData\\Local\\Google\\Chrome",
      "C:\\Users\\u\\AppData\\Local\\Microsoft\\Edge",
      "C:\\Users\\u\\AppData\\Roaming\\Mozilla",
      "C:\\Users\\u\\AppData\\Roaming\\Code",
      "C:\\Users\\u\\AppData\\Roaming\\Microsoft\\Credentials",
      "C:\\Users\\u\\AppData\\Local\\Microsoft\\Credentials",
      "C:\\Users\\u\\AppData\\Roaming\\Microsoft\\Protect",
    ]) {
      expect(w).toContain(p);
    }
  });
});
