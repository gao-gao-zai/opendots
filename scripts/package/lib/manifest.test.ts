// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { bundledPackages, decodeLineSources, manifestFromMap, packageRootOf, resolveSource, type BundleManifest } from "./manifest.ts";
import { traySources, trayAssemblyInfo, mcsArgs } from "./csharp.ts";
import { isccArgs, wineWinPath } from "./inno.ts";

describe("decodeLineSources", () => {
  it("按行取来源下标：来源下标跨行累计，生成列每行重来", () => {
    // 第 1 行：没有映射（banner）；第 2 行：来源 0；第 3 行：来源 0 和 1（ACAA = 列 0、来源 +1）；第 4 行：只有生成列（1 个字段）；第 5 行：回到来源 0（ADAA = 来源 -1）
    expect(decodeLineSources(";AAAA;AAAA,CCAA;A;ADAA")).toEqual([[], [0], [0, 1], [], [0]]);
  });

  it("多位的 VLQ 和带名字的 5 字段段", () => {
    // "gB"：g 带续位、值 0，B 是 1 → 1<<5 = 32，去掉最低的符号位是 +16
    expect(decodeLineSources("AgBAAA")).toEqual([[16]]);
    expect(decodeLineSources("AAAAA,CCAAC")).toEqual([[0, 1]]);
  });

  it("坏的 mappings 报错", () => {
    expect(() => decodeLineSources("A!")).toThrow(/非法字符/);
    expect(() => decodeLineSources("g")).toThrow(/VLQ 中间结束/);
  });
});

describe("来源和包", () => {
  it("相对 .map 的路径换成绝对路径；虚拟模块跳过", () => {
    expect(resolveSource("/r/release/.stage/bundle", "../../../packages/server/src/main.ts")).toBe("/r/packages/server/src/main.ts");
    expect(resolveSource("/r", "\0rolldown/runtime.js")).toBeNull();
    expect(resolveSource("/r", "rolldown:runtime")).toBeNull();
  });

  it("包目录：取最后一个 node_modules 后面的包名，带 @ 的取两段", () => {
    expect(packageRootOf("/r/node_modules/.pnpm/ws@8.23.0/node_modules/ws/lib/x.js")).toBe("/r/node_modules/.pnpm/ws@8.23.0/node_modules/ws");
    expect(packageRootOf("/r/node_modules/.pnpm/@a+b@1/node_modules/@a/b/dist/c.js")).toBe("/r/node_modules/.pnpm/@a+b@1/node_modules/@a/b");
    expect(packageRootOf("/r/node_modules/x/node_modules/y/i.js")).toBe("/r/node_modules/x/node_modules/y");
    expect(packageRootOf("/r/packages/server/src/main.ts")).toBeNull();
    expect(packageRootOf("/r/node_modules/.pnpm/x")).toBeNull();
  });

  it("汇总打进去的包：按 名字@版本 去重，记下在哪些产物里，版本取 package.json", () => {
    const m = (artifact: string, sources: string[]): BundleManifest => ({ artifact, sources, lineSources: [] });
    const pkgs = bundledPackages(
      [
        m("server.mjs", ["/r/packages/a.ts", "/r/node_modules/.pnpm/x@1_peerA/node_modules/x/a.js", "/r/node_modules/.pnpm/@s+y@2/node_modules/@s/y/b.js"]),
        m("info-worker.mjs", ["/r/node_modules/.pnpm/x@1_peerB/node_modules/x/c.js"]),
      ],
      (dir) => (dir.endsWith("/x") ? { name: "x", version: "1.0.0", license: "MIT" } : { name: "@s/y", version: "2.0.0" }),
    );
    expect(pkgs.map((p) => [`${p.name}@${p.version}`, p.artifacts, p.license])).toEqual([
      ["@s/y@2.0.0", ["server.mjs"], null],
      ["x@1.0.0", ["server.mjs", "info-worker.mjs"], "MIT"],
    ]);
  });

  it("package.json 没有版本就报错", () => {
    expect(() => bundledPackages([{ artifact: "a", sources: ["/r/node_modules/z/i.js"], lineSources: [] }], () => ({ name: "z" }))).toThrow(/没有 name 或 version/);
  });

  it("manifestFromMap：sources 和行一一对应", () => {
    const man = manifestFromMap({ sources: ["../src/a.ts", "\0virtual"], mappings: ";AAAA,CCAA" }, "/r/out", "x.mjs");
    expect(man.sources).toEqual(["/r/src/a.ts", null]);
    expect(man.lineSources).toEqual([[], [0, 1]]);
  });
});

describe("C# 和 Inno 的参数", () => {
  it("mcs 一律 -sdk:4.8 和 -langversion:5", () => {
    const a = mcsArgs({ out: "/o/odjob.exe", sources: ["/s/odjob.cs"], target: "exe" });
    expect(a.slice(0, 3)).toEqual(["-sdk:4.8", "-langversion:5", "-target:exe"]);
    expect(a.at(-1)).toBe("/s/odjob.cs");
    expect(mcsArgs({ out: "o", sources: [], target: "winexe", refs: ["System.Drawing.dll"] })).toContain("-r:System.Drawing.dll");
  });

  it("托盘源码不含测试和 bin、obj", () => {
    const d = mkdtempSync(join(tmpdir(), "od-tray-"));
    try {
      for (const f of ["Tray.cs", "TrayCore.cs", "TrayCoreTests.cs", "sub/Pair.cs", "test/X.cs", "obj/Y.cs", "README.md"]) {
        mkdirSync(join(d, f, ".."), { recursive: true });
        writeFileSync(join(d, f), "");
      }
      expect(traySources(d).map((p) => p.slice(d.length + 1))).toEqual(["sub/Pair.cs", "Tray.cs", "TrayCore.cs"]);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it("生成的程序集信息：版本补成四段，带 commit；源码写过的属性不重复生成", () => {
    const all = trayAssemblyInfo("0.1.0", "0123456789abcdef0123");
    expect(all).toContain('[assembly: AssemblyVersion("0.1.0.0")]');
    expect(all).toContain('[assembly: AssemblyInformationalVersion("0.1.0+0123456789ab")]');
    const some = trayAssemblyInfo("0.1.0", "c", new Set(["AssemblyTitle", "AssemblyVersion"]));
    expect(some).not.toContain("AssemblyTitle(");
    expect(some).not.toContain("AssemblyVersion(");
    expect(some).toContain("AssemblyFileVersion(");
  });

  it("ISCC 的参数：预处理变量、/O、/F，wine 里路径走 Z: 盘", () => {
    expect(wineWinPath("/media/x/y.iss")).toBe("Z:\\media\\x\\y.iss");
    expect(() => wineWinPath("rel")).toThrow();
    const a = isccArgs({ iss: "/a/o.iss", outDir: "/out", baseName: "OpenDots-0.1.0-setup", stage: "/st", version: "0.1.0", commit: "abc" }, wineWinPath);
    expect(a).toEqual(["/DOdVersion=0.1.0", "/DOdCommit=abc", "/DOdStage=Z:\\st", "/DOdArch=x64", "/OZ:\\out", "/FOpenDots-0.1.0-setup", "Z:\\a\\o.iss"]);
  });
});
