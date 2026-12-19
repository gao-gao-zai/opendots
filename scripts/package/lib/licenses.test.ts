// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { collectPackageLicenses, findLicenseFiles, MISSING_LICENSE, parseWebLicenses, renderNotices, renderSourceInfo, resolveWebLicenses, type LicenseFs } from "./licenses.ts";
import type { BundledPackage } from "./manifest.ts";

/** 内存里的文件系统：路径 → 内容（目录用结尾的 / 标出来）。 */
function memFs(files: Record<string, string>): LicenseFs {
  const canonical = (p: string) => p.replaceAll("\\", "/");
  files = Object.fromEntries(Object.entries(files).map(([p, text]) => [canonical(p), text]));
  const paths = Object.keys(files);
  return {
    readdir: (d) => [...new Set(paths.filter((p) => p.startsWith(`${canonical(d)}/`)).map((p) => p.slice(canonical(d).length + 1).split("/")[0] as string))].sort(),
    isDir: (p) => paths.some((x) => x.startsWith(`${canonical(p)}/`)),
    readFile: (p) => {
      const t = files[canonical(p)];
      if (t === undefined) throw new Error(`ENOENT ${p}`);
      return t;
    },
    exists: (p) => canonical(p) in files || paths.some((x) => x.startsWith(`${canonical(p)}/`)),
  };
}

const pkg = (name: string, version: string, dir: string): BundledPackage => ({ name, version, dir, artifacts: ["server.mjs"], license: "MIT" });

describe("许可证原文", () => {
  const fs = memFs({
    "/nm/a/LICENSE": "MIT a",
    "/nm/a/license.js": "module.exports = 1",
    "/nm/a/index.js": "",
    "/nm/b/LICENCE.md": "MIT b",
    "/nm/b/NOTICE": "notice b",
    "/nm/c/index.js": "",
    "/nm/d/THIRD_PARTY_NOTICES/typebox.txt": "MIT typebox",
    "/nm/d/index.js": "",
    "/ov/d@4.0.0.txt": "来源：仓库\n\nMIT d",
    "/ov/@s/e@1.0.0.txt": "MIT e",
    "/nm/e/package.json": "{}",
    // 只有 NOTICE：f 有 override，g 没有
    "/nm/f/NOTICE": "notice f",
    "/nm/f/index.js": "",
    "/ov/f@1.0.0.txt": "Apache-2.0 f",
    "/nm/g/NOTICE.md": "notice g",
    "/nm/h/COPYING.LESSER": "LGPL h",
    "/nm/h/NOTICE": "notice h",
    "/ov/tiny@1.0.0.txt": "ISC tiny（从源码仓库取）",
  });

  it("包目录顶层的 LICENSE、LICENCE、NOTICE 都收，代码文件不算，THIRD_PARTY_NOTICES 目录里的也收", () => {
    expect(findLicenseFiles("/nm/a", fs).map((f) => f.name)).toEqual(["LICENSE"]);
    expect(findLicenseFiles("/nm/b", fs).map((f) => f.name)).toEqual(["LICENCE.md", "NOTICE"]);
    expect(findLicenseFiles("/nm/d", fs)).toEqual([{ name: "THIRD_PARTY_NOTICES/typebox.txt", text: "MIT typebox" }]);
  });

  it("包里没有就取 scripts/package/licenses/<包名>@<版本>.txt，再没有算缺", () => {
    const r = collectPackageLicenses([pkg("a", "1.0.0", "/nm/a"), pkg("c", "2.0.0", "/nm/c"), pkg("d", "4.0.0", "/nm/d"), pkg("@s/e", "1.0.0", "/nm/e")], "/ov", fs);
    expect(r.map((x) => [x.pkg.name, x.from, x.files.map((f) => f.name)])).toEqual([
      ["a", "package", ["LICENSE"]],
      ["c", "missing", []],
      // 只有抄来的别人的许可证（THIRD_PARTY_NOTICES）不算自己的：自己的从 override 取，抄来的也保留
      ["d", "override", ["scripts/package/licenses/d@4.0.0.txt", "THIRD_PARTY_NOTICES/typebox.txt"]],
      ["@s/e", "override", ["scripts/package/licenses/@s/e@1.0.0.txt"]],
    ]);
  });

  it("只有 NOTICE 不算自带许可证：有 override 取 override，没有算缺，NOTICE 都留着；COPYING.* 算自带", () => {
    const r = collectPackageLicenses([pkg("f", "1.0.0", "/nm/f"), pkg("g", "2.0.0", "/nm/g"), pkg("h", "3.0.0", "/nm/h"), pkg("b", "1.0.0", "/nm/b")], "/ov", fs);
    expect(r.map((x) => [x.pkg.name, x.from, x.files.map((f) => f.name)])).toEqual([
      ["f", "override", ["scripts/package/licenses/f@1.0.0.txt", "NOTICE"]],
      ["g", "missing", ["NOTICE.md"]],
      ["h", "package", ["COPYING.LESSER", "NOTICE"]],
      ["b", "package", ["LICENCE.md", "NOTICE"]],
    ]);
    const t = renderNotices({ ...base, packages: r, innoLicense: null });
    expect(t).toContain("Apache-2.0 f");
    expect(t).toContain("notice f");
    expect(t).toMatch(/g@2\.0\.0（MIT）\n用在：server\.mjs\n！！缺许可证原文（这份包不能发布）\n\n\[NOTICE\.md\]\n\nnotice g/);
  });

  it("网页依赖：vite 给了原文用它；没给（或给的是空的）取 scripts/package/licenses/，再没有算缺", () => {
    const r = resolveWebLicenses(
      [
        { name: "react", version: "19.3.1", identifier: "MIT", text: "React MIT" },
        { name: "tiny", version: "1.0.0", identifier: "ISC" },
        { name: "@s/e", version: "1.0.0", text: "  \n" },
        { name: "nolic", version: "0.1.0", identifier: "MIT" },
      ],
      "/ov",
      fs,
    );
    expect(r).toEqual([
      { name: "react", version: "19.3.1", identifier: "MIT", from: "vite", file: null, text: "React MIT" },
      { name: "tiny", version: "1.0.0", identifier: "ISC", from: "override", file: "scripts/package/licenses/tiny@1.0.0.txt", text: "ISC tiny（从源码仓库取）" },
      { name: "@s/e", version: "1.0.0", from: "override", file: "scripts/package/licenses/@s/e@1.0.0.txt", text: "MIT e" },
      { name: "nolic", version: "0.1.0", identifier: "MIT", from: "missing", file: null, text: null },
    ]);
    const t = renderNotices({ ...base, web: r, innoLicense: null });
    expect(t).toContain("2. 网页依赖（app/web，4 个）");
    expect(t).toContain("tiny@1.0.0（ISC）\n\n[scripts/package/licenses/tiny@1.0.0.txt]\n\nISC tiny（从源码仓库取）\n");
    // 缺原文和 npm 包用同一个标记（package-check.ts 的 checkNotices 按它查）
    expect(t).toContain(`nolic@0.1.0（MIT）\n${MISSING_LICENSE}（这份包不能发布）\n`);
    expect(t).not.toContain("vite 没有给出");
  });

  it("网页的 license.json", () => {
    expect(parseWebLicenses([{ name: "react", version: "19.3.1", identifier: "MIT", text: "T" }])).toEqual([{ name: "react", version: "19.3.1", identifier: "MIT", text: "T" }]);
    expect(() => parseWebLicenses({})).toThrow(/不是数组/);
    expect(() => parseWebLicenses([{ name: "x" }])).toThrow(/没有 name 或 version/);
  });

  const base = {
    version: "0.1.0",
    commit: "abc",
    nodeVersion: "26.13.1",
    packages: collectPackageLicenses([pkg("a", "1.0.0", "/nm/a"), pkg("c", "2.0.0", "/nm/c")], "/ov", fs),
    web: [{ name: "react", version: "19.3.1", identifier: "MIT", from: "vite" as const, file: null, text: "React MIT" }],
    adaptedNotices: "# 第三方声明\n\n## pi-coding-agent 1.5.2",
    nodeLicense: "Node.js is licensed for use as follows: …",
    nodeLicensePath: "node\\LICENSE",
  };

  it("THIRD_PARTY_NOTICES.txt：各节都在，缺原文的标出来；Inno 只在安装版里", () => {
    const zip = renderNotices({ ...base, innoLicense: null });
    for (const s of ["a@1.0.0（MIT）", "MIT a", "react@19.3.1（MIT）", "React MIT", "pi-coding-agent 1.5.2", "Node.js is licensed", "node\\LICENSE", "缺许可证原文"]) expect(zip).toContain(s);
    // OpenDots 自己的版权行（D-338）；第 3 节是 THIRD_PARTY_NOTICES.md 的原文（改编的代码、Codex 生成的类型等）
    expect(zip.split("\n").slice(0, 6)).toContain("OpenDots Copyright (C) 2026 gao-gao-zai");
    expect(zip).toContain("OpenDots.exe、odjob.exe、od-sandbox.exe");
    expect(zip).toContain("3. OpenDots 源码里的第三方代码（仓库根目录 THIRD_PARTY_NOTICES.md 原文）");
    expect(zip).not.toContain("Inno Setup");
    const setup = renderNotices({ ...base, innoLicense: "Inno Setup License\n==\nCopyright (C) 1997-2026 Jordan Russell." });
    expect(setup).toContain("4. Inno Setup");
    expect(setup).toContain("Jordan Russell");
    expect(setup).toContain("5. Node.js");
  });

  it("SOURCE.txt：commit、源码包、构建命令、Node 的地址和哈希", () => {
    const t = renderSourceInfo({ version: "0.1.0", commit: "abc", dirty: false, sourceArchive: "opendots-0.1.0-source.tar.gz", nodeVersion: "26.13.1", nodeFile: "node-v26.13.1-win-x64.zip", nodeSha256: "e2ed", target: "win-x64" });
    for (const s of ["commit：abc", "source/opendots-0.1.0-source.tar.gz", "pnpm package --target win-x64", "https://nodejs.org/dist/v26.13.1/node-v26.13.1-win-x64.zip", "SHA-256：e2ed"]) expect(t).toContain(s);
    // Windows 包的工具链、安装程序的 Inno、详细说明在哪、从源码包重建时 commit 不同
    for (const s of ["--toolchain-env <文件>", "OPENDOTS_TOOLCHAIN_ENV", "mcs、monodis 和 wine", "--wineprefix <目录>", "C:\\Inno7", "--inno-license <文件>", "scripts/package/build.ts 文件开头", "app/build.json 等处写的 commit 会和原来的包不一样"]) expect(t).toContain(s);
    // 工具链的环境文件没有默认位置，指向仓库里的样例和说明，不写开发机上的路径
    for (const s of ["没有默认位置", "scripts/package/windows/toolchain-env.example.sh", "scripts/package/windows/README.md"]) expect(t).toContain(s);
    expect(t).not.toContain("开发机");
    expect(t).not.toContain("不能发布");
    expect(renderSourceInfo({ version: "0.1.0", commit: "abc", dirty: true, sourceArchive: "s", nodeVersion: "1.2.3", nodeFile: "f", nodeSha256: "h", target: "linux-x64" })).toContain("不能发布");
  });
});
