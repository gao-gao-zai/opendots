// SPDX-License-Identifier: GPL-3.0-or-later
// 受版本管理的源码文件都有 SPDX 头，许可证按目录（公开前检查 LIC-4、LIC-2；D-39、D-83、D-103、D-263），规则见 spdx.ts；
// 另外核对仓库里的许可证文件：版权行（D-338）、Codex 生成类型的 Apache-2.0 声明（LIC-1）。
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { checkSpdx, headerLine, importSpecifiers, needsSpdx, resolveRelative, spdxOf, type RepoFile } from "./spdx.ts";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const read = (rel: string) => readFileSync(join(REPO, rel), "utf8");

describe("SPDX 头的规则", () => {
  it("哪些文件要有头：源码要，数据文件和 Codex 生成的类型不要", () => {
    for (const p of ["packages/server/src/main.ts", "packages/web/src/App.tsx", "spikes/a/run.sh", "native/windows/tray/src/TrayApp.cs", "scripts/package/build-windows.ps1", "x/y.py", "a.mjs", "a.css", "a.sql", "a.html", "a.iss"]) {
      expect(needsSpdx(p), p).toBe(true);
    }
    for (const p of ["package.json", "a.jsonl", "a.ndjson", "README.md", "pnpm-lock.yaml", "LICENSE", "a.txt", "packages/adapter-codex/gen/0.169.0/ClientRequest.ts"]) {
      expect(needsSpdx(p), p).toBe(false);
    }
  });

  it("头在第一行；#! 和 <!doctype 之后在第二行；BOM、\\r 不算", () => {
    expect(headerLine("// SPDX-License-Identifier: MIT\nx")).toBe("// SPDX-License-Identifier: MIT");
    expect(headerLine("\uFEFF# SPDX-License-Identifier: MIT\r\nx")).toBe("# SPDX-License-Identifier: MIT");
    expect(headerLine("#!/bin/sh\n# SPDX-License-Identifier: MIT\n")).toBe("# SPDX-License-Identifier: MIT");
    expect(headerLine("<!doctype html>\n<!-- SPDX-License-Identifier: MIT -->\n")).toBe("<!-- SPDX-License-Identifier: MIT -->");
    expect(headerLine("")).toBeNull();
  });

  it("写法按文件类型", () => {
    expect(spdxOf("a.ts", "// SPDX-License-Identifier: GPL-3.0-or-later\n")).toBe("GPL-3.0-or-later");
    expect(spdxOf("a.cs", "// SPDX-License-Identifier: GPL-3.0-or-later AND MIT\n")).toBe("GPL-3.0-or-later AND MIT");
    expect(spdxOf("a.sh", "#!/bin/sh\n# SPDX-License-Identifier: MIT\n")).toBe("MIT");
    expect(spdxOf("a.css", "/* SPDX-License-Identifier: MIT */\n")).toBe("MIT");
    expect(spdxOf("a.sql", "-- SPDX-License-Identifier: MIT\n")).toBe("MIT");
    expect(spdxOf("a.html", "<!doctype html>\n<!-- SPDX-License-Identifier: MIT -->\n")).toBe("MIT");
    expect(spdxOf("a.iss", "\uFEFF; SPDX-License-Identifier: GPL-3.0-or-later\n")).toBe("GPL-3.0-or-later");
    expect(spdxOf("helpers.iss", "\uFEFF// SPDX-License-Identifier: GPL-3.0-or-later\n")).toBe("GPL-3.0-or-later");
    // 注释符号不对、不在头一行（shebang 后面隔了一行也不算），都不算
    expect(spdxOf("a.sh", "// SPDX-License-Identifier: MIT\n")).toBeNull();
    expect(spdxOf("a.ts", "# SPDX-License-Identifier: MIT\n")).toBeNull();
    expect(spdxOf("a.ts", "// 说明\n// SPDX-License-Identifier: MIT\n")).toBeNull();
    expect(spdxOf("a.sh", "#!/bin/sh\n# 说明\n# SPDX-License-Identifier: MIT\n")).toBeNull();
    expect(spdxOf("a.ts", "#!/usr/bin/env node\n// SPDX-License-Identifier: MIT\n")).toBe("MIT");
    expect(spdxOf("a.ts", "// SPDX-License-Identifier: \n")).toBeNull();
  });

  it("import 的模块名：静态、动态、export … from、require、只有副作用的", () => {
    const text = [
      'import fs from "node:fs";',
      "import {",
      "  a,",
      '} from "./a.ts";',
      'export type { B } from "../b.ts";',
      'import "./side.mjs";',
      'const m = await import("./dyn.mjs");',
      "const r = require('./req.js');",
      '// 注释里写的 import("./comment.ts") 不算',
      " * 也不算：import x from \"./jsdoc.ts\"",
    ].join("\n");
    expect(importSpecifiers(text).sort()).toEqual(["../b.ts", "./a.ts", "./dyn.mjs", "./req.js", "./side.mjs", "node:fs"].sort());
  });

  const mit = "// SPDX-License-Identifier: MIT\n";
  const gpl = "// SPDX-License-Identifier: GPL-3.0-or-later\n";
  const f = (path: string, text: string): RepoFile => ({ path, text });

  it("缺头、不认识的许可证、MIT 目录里写了别的", () => {
    expect(
      checkSpdx([
        f("packages/x/src/a.ts", "export {};\n"),
        f("packages/x/src/b.ts", "// SPDX-License-Identifier: Apache-2.0\n"),
        f("packages/claude-runner/src/c.ts", gpl),
        f("spikes/claude-agent-sdk/d.mjs", gpl),
        f("packages/x/src/ok.ts", gpl),
        f("packages/x/data.json", "{}"),
        f("packages/adapter-codex/gen/0.169.0/E.ts", "export type E = 1;\n"),
      ]),
    ).toEqual([
      "packages/x/src/a.ts：开头没有 SPDX-License-Identifier（写法见 scripts/package/lib/spdx.ts）",
      "packages/x/src/b.ts：不认识的许可证 Apache-2.0",
      "packages/claude-runner/src/c.ts：这个目录按 MIT 发布，头写的是 GPL-3.0-or-later",
      "spikes/claude-agent-sdk/d.mjs：这个目录按 MIT 发布，头写的是 GPL-3.0-or-later",
    ]);
  });

  it("MIT 的文件只能 import MIT 的文件和 @opendots/claude-runner；GPL 的文件 import MIT 的不管", () => {
    const files = [
      f("t/mit-a.ts", `${mit}import { x } from "./gpl.ts";\nimport { y } from "./mit-b.ts";\nimport type { Z } from "../packages/claude-runner/src/p.ts";\n`),
      f("t/mit-b.ts", `${mit}import { s } from "@opendots/server";\nimport { r } from "@opendots/claude-runner/protocol";\nimport { z } from "zod";\nimport j from "./data.json";\n`),
      f("t/mit-c.mjs", `${mit}const sdk = await import("./gpl");\n`),
      f("t/gpl.ts", `${gpl}import { a } from "./mit-a.ts";\n`),
      f("t/data.json", "{}"),
      f("packages/claude-runner/src/p.ts", mit),
    ];
    expect(checkSpdx(files)).toEqual([
      "t/mit-a.ts：MIT 的文件 import 了 t/gpl.ts（GPL-3.0-or-later）",
      "t/mit-b.ts：MIT 的文件 import 了 @opendots/server（@opendots/* 里只有 claude-runner 是 MIT）",
      "t/mit-c.mjs：MIT 的文件 import 了 t/gpl.ts（GPL-3.0-or-later）",
    ]);
  });
  it("相对路径照 TS 的写法解析：./x.js 找不到时找 x.ts（.mjs→.mts、.cjs→.cts）", () => {
    const paths = new Set(["t/a.ts", "t/b.mts", "t/c.cts", "t/d.tsx", "t/e.js", "t/e.ts", "t/dir/index.ts", "t/data.json"]);
    expect(resolveRelative("t/x.ts", "./a.js", paths)).toBe("t/a.ts");
    expect(resolveRelative("t/x.ts", "./b.mjs", paths)).toBe("t/b.mts");
    expect(resolveRelative("t/x.ts", "./c.cjs", paths)).toBe("t/c.cts");
    expect(resolveRelative("t/x.ts", "./d.js", paths)).toBe("t/d.tsx");
    expect(resolveRelative("t/x.ts", "./d.jsx", paths)).toBe("t/d.tsx");
    // 有 .js 就用 .js
    expect(resolveRelative("t/x.ts", "./e.js", paths)).toBe("t/e.js");
    expect(resolveRelative("t/sub/x.ts", "../a", paths)).toBe("t/a.ts");
    expect(resolveRelative("t/x.ts", "./dir", paths)).toBe("t/dir/index.ts");
    expect(resolveRelative("t/x.ts", "./data.json", paths)).toBe("t/data.json");
    expect(resolveRelative("t/x.ts", "./b.js", paths)).toBeNull();
    expect(resolveRelative("t/x.ts", "./none.js", paths)).toBeNull();
  });

  it("MIT 的文件：./x.js 指到 GPL 的 x.ts 也算；相对 import 指不到仓库里的文件报错；.json 等不查头的文件从 tracked 里找", () => {
    const files = [
      f("t/mit-a.ts", `${mit}import { x } from "./gpl.js";\nimport "./no-such-file.ts";\nimport j from "./data.json";\nimport { m } from "./mit-b.mjs";\n`),
      f("t/mit-b.mts", mit),
      f("t/gpl.ts", gpl),
      f("t/gpl-c.ts", `${gpl}import "./missing.ts";\n`),
    ];
    expect(checkSpdx(files, ["t/data.json"])).toEqual([
      "t/mit-a.ts：MIT 的文件 import 了 t/gpl.ts（GPL-3.0-or-later）",
      "t/mit-a.ts：MIT 的文件 import 了 ./no-such-file.ts，仓库里找不到这个文件",
    ]);
    // 不给 tracked 时 data.json 也找不到
    expect(checkSpdx(files)).toContain("t/mit-a.ts：MIT 的文件 import 了 ./data.json，仓库里找不到这个文件");
  });

  it("在进程内加载 SDK 的文件必须是 MIT：harness.ts 本身、从它 import 了 loadSdk 的、import 或 require 了 SDK 包的", () => {
    const dir = "packages/testkit/e2e/m5-checks/claude";
    // 包名用插值写，免得本文件自己被当成加载 SDK 的文件
    const SDK = "@anthropic-ai/claude-agent-sdk";
    const harness = f(`${dir}/harness.ts`, `${mit}export async function loadSdk() {}\nexport function runCheck() {}\n`);
    const files = [
      harness,
      f(`${dir}/check-named.ts`, `${gpl}import {\n  runCheck,\n  loadSdk,\n  type Json,\n} from "./harness.ts";\n`),
      f(`${dir}/check-ns.ts`, `${gpl}import * as h from "./harness.js";\nconst sdk = await h.loadSdk();\n`),
      f(`${dir}/check-dyn.ts`, `${gpl}const { loadSdk } = await import("./harness.ts");\n`),
      f("t/sdk-dyn.ts", `${gpl}const sdk = await import("${SDK}");\n`),
      f("t/sdk-static.mjs", `${gpl}import { query } from "${SDK}";\n`),
      f("t/sdk-require.cjs", `${gpl}const sdk = require("${SDK}/sdk.mjs");\n`),
      f("t/sdk-mixed.ts", `${gpl}import { type Options, query } from "${SDK}";\n`),
      // 不加载 SDK 的：只用 harness 里别的、只 import 类型、注释里提到 loadSdk、别的目录里同名的 harness.ts
      f(`${dir}/check-ok.ts`, `${gpl}import { runCheck, type Json } from "./harness.ts";\n// 这里不调 loadSdk\n`),
      f(`${dir}/check-ns-ok.ts`, `${gpl}import * as h from "./harness.ts";\nh.runCheck();\n`),
      f("t/sdk-types.ts", `${gpl}import type { Options } from "${SDK}";\nexport type { SDKMessage } from "${SDK}";\n`),
      f("t/harness.ts", `${gpl}export async function loadSdk() {}\n`),
      f("t/other.ts", `${gpl}import { loadSdk } from "./harness.ts";\n`),
      f(`${dir}/check-mit.ts`, `${mit}import { loadSdk } from "./harness.ts";\n`),
    ];
    const msg = (p: string) => `${p}：在进程内加载 Claude Agent SDK，头必须是 MIT，写的是 GPL-3.0-or-later`;
    expect(checkSpdx(files)).toEqual(
      [`${dir}/check-named.ts`, `${dir}/check-ns.ts`, `${dir}/check-dyn.ts`, "t/sdk-dyn.ts", "t/sdk-static.mjs", "t/sdk-require.cjs", "t/sdk-mixed.ts"].map(msg),
    );
    // 定义 loadSdk 的 harness.ts 本身写成 GPL
    expect(checkSpdx([f(`${dir}/harness.ts`, `${gpl}export async function loadSdk() {}\n`)])).toEqual([msg(`${dir}/harness.ts`)]);
  });
});

describe("仓库", () => {
  // 源码包（git archive）里没有 .git，跳过。测试把 HOME 换成了临时目录，读不到全局的 safe.directory，
  // 仓库目录的属主又可能不是当前用户，所以在命令行上放行（只跑 ls-files，只读）。
  it.skipIf(!existsSync(join(REPO, ".git")))("受版本管理的源码文件都有 SPDX 头，许可证按目录，MIT 的文件不 import GPL 的代码，加载 SDK 的文件是 MIT", () => {
    const tracked = execFileSync("git", ["-c", "safe.directory=*", "-C", REPO, "ls-files", "-z"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, windowsHide: true })
      .split("\0")
      .filter((p) => p !== "" && existsSync(join(REPO, p)));
    expect(tracked.length).toBeGreaterThan(1000);
    const files = tracked.filter(needsSpdx).map((p) => ({ path: p, text: read(p) }));
    expect(checkSpdx(files, tracked)).toEqual([]);
    // claude-runner 和在进程内加载 SDK 的核对脚本是 MIT（LIC-2）
    const lic = (p: string) => spdxOf(p, read(p));
    for (const p of ["packages/claude-runner/src/main.ts", "packages/testkit/e2e/m5-checks/claude/harness.ts", "packages/testkit/e2e/m5-checks/claude/check-v17-v18-tools.ts"]) expect(lic(p), p).toBe("MIT");
    // 不加载 SDK、或者要 import adapter-acp 的仍是 GPL
    for (const p of ["packages/testkit/e2e/m5-checks/claude/check-v16-mcp-add.ts", "packages/testkit/e2e/m5-checks/claude/check-v33-dsh-user-mcp.ts"]) expect(lic(p), p).toBe("GPL-3.0-or-later");
  });

  it("版权行（D-338）：claude-runner 的 MIT 许可、THIRD_PARTY_NOTICES.md 开头", () => {
    const runner = read("packages/claude-runner/LICENSE").split("\n");
    expect(runner[0]).toBe("MIT License");
    expect(runner[2]).toBe("Copyright (c) 2026 gao-gao-zai");
    const notices = read("THIRD_PARTY_NOTICES.md");
    expect(notices.split("\n").slice(0, 4)).toContain("OpenDots Copyright (C) 2026 gao-gao-zai");
    expect(notices).toContain("GPL-3.0-or-later");
    expect(JSON.parse(read("packages/claude-runner/package.json")).license).toBe("MIT");
    expect(JSON.parse(read("spikes/claude-agent-sdk/package.json")).license).toBe("MIT");
  });

  it("Codex 生成的类型（LIC-1）：目录里有 Apache-2.0 全文和来源说明，THIRD_PARTY_NOTICES.md 附了同一份全文", () => {
    const dir = "packages/adapter-codex/gen/0.169.0";
    const apache = read(`${dir}/LICENSE`);
    expect(apache.trim().startsWith("Apache License\n                           Version 2.0, January 2004")).toBe(true);
    expect(apache).toContain("END OF TERMS AND CONDITIONS");
    expect(JSON.parse(read(`${dir}/package.json`))).toEqual({ type: "commonjs", license: "Apache-2.0" });
    expect(read(`${dir}/README.md`)).toContain("codex app-server generate-ts");
    const notices = read("THIRD_PARTY_NOTICES.md");
    expect(notices).toContain("## OpenAI Codex 0.169.0");
    expect(notices).toContain(apache.replace(/^\n+/, "").trimEnd());
  });
});
