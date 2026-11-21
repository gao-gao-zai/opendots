// SPDX-License-Identifier: GPL-3.0-or-later
// 产物扫描和 PE 检查：用小的样本，不跑打包器。
import { describe, expect, it } from "vitest";
import type { BundleManifest } from "./manifest.ts";
import { checkAssemblyRefs, checkPe, parseMonodisAssemblyRefs, readPeInfo, SUBSYSTEM_CONSOLE, SUBSYSTEM_GUI } from "./pe.ts";
import { isClaudeAgentSdkSource, scanBundle, tsLiterals, type Finding } from "./scan.ts";

const ROOT = "/repo";
const NM = `${ROOT}/node_modules/.pnpm`;
const OURS = `${ROOT}/packages/server/src/x.ts`;
const PI_LOAD = `${NM}/@earendil-works+pi-ai@1.5.2/node_modules/@earendil-works/pi-ai/dist/auth/oauth/load.js`;
const LAYOUT = `${ROOT}/packages/server/src/runtime/layout.ts`;
const RUNNER = `${ROOT}/packages/server/src/info/runner.ts`;
const DEP = `${NM}/some-dep@1.0.0/node_modules/some-dep/index.js`;

/** 一个产物：每行给出代码和来源（来源是 sources 的下标）。 */
function bundle(artifact: string, sources: string[], lines: [string, number[]][]): { manifest: BundleManifest; code: string } {
  return { manifest: { artifact, sources, lineSources: lines.map(([, s]) => s) }, code: lines.map(([c]) => c).join("\n") };
}
const scan = (b: { manifest: BundleManifest; code: string }): Finding[] => scanBundle({ ...b, repoRoot: ROOT });
const rules = (f: Finding[]): string[] => f.map((x) => `${x.rule}@${x.line ?? "-"}`);

describe("scanBundle", () => {
  it("干净的产物没有发现", () => {
    const b = bundle("server.mjs", [OURS], [
      ["/*! banner */", []],
      ['const dir = layout().webDir; import("node:net");', [0]],
      ['const t = { types: "./build/src/index.d.ts" };', []],
      ["const u = new URL(base, import.meta.url);", [0]],
    ]);
    expect(scan(b)).toEqual([]);
  });

  it("反例：入口 import 了 Claude Agent SDK，按模块清单查出来（第 13 节第 6 条）", () => {
    const sdk = `${NM}/@anthropic-ai+claude-agent-sdk@0.3.326/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs`;
    const f = scan(bundle("server.mjs", [OURS, sdk], [["x", [0]], ["y", [1]]]));
    expect(rules(f)).toEqual(["sdk-module@-"]);
    expect(f[0]?.text).toContain("claude-agent-sdk/sdk.mjs");
  });

  it("SDK 的平台包也算；@anthropic-ai/sdk 是另一个包，不算", () => {
    expect(isClaudeAgentSdkSource(`${NM}/x/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude`)).toBe(true);
    expect(isClaudeAgentSdkSource(`${NM}/@anthropic-ai+sdk@0.129.0/node_modules/@anthropic-ai/sdk/index.mjs`)).toBe(false);
    // 我们自己代码里的包名字符串（npm 安装参数）不算
    expect(scan(bundle("server.mjs", [OURS], [['run(["install", "@anthropic-ai/claude-agent-sdk@0.3.326"])', [0]]]))).toEqual([]);
  });

  it("SDK 的特征串：模块清单绕过去了（比如被预先打成别的包）也查得到", () => {
    const f = scan(bundle("server.mjs", [`${NM}/vendored/node_modules/vendored/i.js`], [
      ['function rI(){return Error("Query closed before response received")}', [0]],
      ['process.env.CLAUDE_AGENT_SDK_VERSION="0.3.326"', [0]],
    ]));
    expect(rules(f)).toEqual(["sdk-signature@1", "sdk-signature@2"]);
  });

  it("import.meta.main 和“是不是主模块”的判断（B 块合并前 runner、mcp-shim 都有）", () => {
    const f = scan(bundle("opendots-mcp.mjs", [OURS], [
      ["if (import.meta.main) await Promise.resolve().then(() => (init_main(), main_exports));", [0]],
      ["if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) runShim(processIo());", [0]],
      ["if (require.main === module) main();", [0]],
    ]));
    expect(rules(f)).toEqual(["import-meta-main@1", "main-check@2", "main-check@3"]);
  });

  it(".ts 路径：我们的代码里报，pi-ai 白名单里的两个文件放行，.d.ts 不算", () => {
    const f = scan(bundle("server.mjs", [OURS, PI_LOAD], [
      ['const ENTRY = fileURLToPath(new URL("./main.ts", import.meta.url));', [0]],
      ['case "anthropic": return importOAuthModule("./anthropic.ts");', [1]],
      ['const p = { types: "./build/esm/src/index.d.ts" };', []],
      ['await import("../x.ts");', [0]],
    ]));
    expect(rules(f)).toEqual(["ts-path@1", "new-url-relative@1", "ts-path@4"]);
  });

  it("白名单只认来源全在名单里的行：同一行混进我们的代码照样报", () => {
    const f = scan(bundle("server.mjs", [OURS, PI_LOAD], [['importOAuthModule("./anthropic.ts"); x("./y.ts")', [1, 0]]]));
    expect(rules(f)).toEqual(["ts-path@1"]);
  });

  it("反例：我们的代码里不带 ./ 的 .ts 路径（四种写法）都报", () => {
    const f = scan(bundle("server.mjs", [OURS], [
      ['const w = new URL("worker.ts", import.meta.url);', [0]],
      ['const w = join(import.meta.dirname, "worker.ts");', [0]],
      ['const w = join(dirname(fileURLToPath(import.meta.url)), "info", "worker.ts");', [0]],
      ['const ENTRY = fileURLToPath(new URL("main.ts", import.meta.url));', [0]],
    ]));
    expect(rules(f)).toEqual(["ts-path@1", "new-url-relative@1", "ts-path@2", "ts-path@3", "ts-path@4", "new-url-relative@4"]);
    expect(f[2]?.text).toBe('…mport.meta.dirname, "worker.ts");');
  });

  it("我们的代码里：单引号、模板串、带目录的也报；.d.ts、单独的扩展名、通配不算", () => {
    const f = scan(bundle("server.mjs", [OURS], [
      ["spawn(process.execPath, ['cli/mcp-shim-main.ts']);", [0]],
      ["const e = `${dir}/main.ts`;", [0]],
      ["const e = `${name}.ts`;", [0]],
      ['const t = "index.d.ts"; if (f.endsWith(".ts")) glob("src/**/*.ts");', [0]],
    ]));
    expect(rules(f)).toEqual(["ts-path@1", "ts-path@2", "ts-path@3"]);
  });

  it("layout.ts 开发版布局的四个字面量放行；同样的字面量换个来源、layout.ts 里别的字面量、混了别的来源的行照样报", () => {
    const ok = scan(bundle("server.mjs", [LAYOUT], [
      ['const DEV_MODULE_FILE = "layout.ts";', [0]],
      ['infoWorker: p.join(serverSrc, "info", "worker.ts"),', [0]],
      ['claudeRunnerEntry: p.join(packagesDir, "claude-runner", "src", "main.ts"),', [0]],
      ['mcpShim: p.join(serverSrc, "cli", "mcp-shim-main.ts"),', [0]],
    ]));
    expect(ok).toEqual([]);
    const f = scan(bundle("server.mjs", [LAYOUT, RUNNER, OURS], [
      ['const w = join(import.meta.dirname, "worker.ts");', [1]],
      ['const m = "main.ts";', [2]],
      ['infoWorker: p.join(serverSrc, "info", "runner.ts"),', [0]],
      ['mcpShim: p.join(serverSrc, "cli", "./mcp-shim-main.ts"),', [0]],
      ['const DEV_MODULE_FILE = "layout.ts"; const w = "worker.ts";', [0, 1]],
      // 同一行里放行的在前、不放行的在后：照样报后面那个
      ['p.join(serverSrc, "info", "worker.ts"); p.join(serverSrc, "x.ts");', [0]],
    ]));
    expect(rules(f)).toEqual(["ts-path@1", "ts-path@2", "ts-path@3", "ts-path@4", "ts-path@5", "ts-path@6"]);
    expect(f[0]?.sources).toEqual(["packages/server/src/info/runner.ts"]);
    expect(f[5]?.text).toContain('"x.ts"');
  });

  it("依赖里的行只报 ./、../ 开头的（不带 ./ 的 .ts 名字、new URL 不查）；packages/ 下的 node_modules 不算我们的代码", () => {
    const nested = `${ROOT}/packages/web/node_modules/some-dep/index.js`;
    const f = scan(bundle("server.mjs", [DEP, nested], [
      ['const w = new URL("worker.ts", import.meta.url);', [0]],
      ['const w = join(import.meta.dirname, "worker.ts");', [1]],
      ['await import("./lazy.ts");', [0]],
    ]));
    expect(rules(f)).toEqual(["ts-path@3"]);
  });

  it("tsLiterals：取出字面量；注释里的撇号打乱不了", () => {
    expect(tsLiterals('a("x.ts", \'y/z.ts\')').map((h) => h.literal)).toEqual(["x.ts", "y/z.ts"]);
    expect(tsLiterals('// don\'t do this: join(d, "w.ts")').map((h) => h.literal)).toEqual(["w.ts"]);
    expect(tsLiterals('"a.d.ts" ".ts" "*.ts" "a.mts" "a.tsx"')).toEqual([]);
  });

  it("new URL 按产物位置拼相对路径：报；拼网址、按变量拼：不报", () => {
    const f = scan(bundle("server.mjs", [OURS], [
      ['const MIGRATIONS = fileURLToPath(new URL("./migrations/", import.meta.url));', [0]],
      ['new URL("../../web/dist", import.meta.url)', [0]],
      ['new URL("/.well-known/openid-configuration", issuer)', [0]],
      ['new URL("./relative", "http://x/")', [0]],
    ]));
    expect(rules(f)).toEqual(["new-url-relative@1", "new-url-relative@2"]);
    expect(f[0]?.sources).toEqual(["packages/server/src/x.ts"]);
  });

  it("我们的代码里 new URL 的相对路径不带 ./ 也报；带协议的、/ 开头的不报", () => {
    const f = scan(bundle("server.mjs", [OURS], [
      ['const MIGRATIONS = fileURLToPath(new URL("migrations/", import.meta.url));', [0]],
      ["const d = new URL(`${sub}/x`, import.meta.url);", [0]],
      ['new URL(".", import.meta.url)', [0]],
      ['new URL("file:///opt/x", import.meta.url); new URL("node:fs", import.meta.url)', [0]],
      ['new URL("/abs/x", import.meta.url)', [0]],
    ]));
    expect(rules(f)).toEqual(["new-url-relative@1", "new-url-relative@2", "new-url-relative@3"]);
  });
});

/** 拼一个最小的 PE 头：MZ、e_lfanew、PE 签名、文件头、可选头（子系统、数据目录里的 CLR 项）。 */
function fakePe(opts: { subsystem: number; pe32plus?: boolean; clr?: boolean }): Uint8Array {
  const buf = new Uint8Array(512);
  const dv = new DataView(buf.buffer);
  dv.setUint16(0, 0x5a4d, true);
  const pe = 0x80;
  dv.setUint32(0x3c, pe, true);
  dv.setUint32(pe, 0x00004550, true);
  dv.setUint16(pe + 4, opts.pe32plus ? 0x8664 : 0x14c, true);
  const optSize = opts.pe32plus ? 240 : 224;
  dv.setUint16(pe + 20, optSize, true);
  const opt = pe + 24;
  dv.setUint16(opt, opts.pe32plus ? 0x20b : 0x10b, true);
  dv.setUint16(opt + 68, opts.subsystem, true);
  dv.setUint32(opt + (opts.pe32plus ? 108 : 92), 16, true);
  const dd = opt + (opts.pe32plus ? 112 : 96);
  if (opts.clr !== false) {
    dv.setUint32(dd + 14 * 8, 0x2008, true);
    dv.setUint32(dd + 14 * 8 + 4, 0x48, true);
  }
  return buf;
}

describe("PE 检查", () => {
  it("读子系统、machine、CLR 头", () => {
    expect(readPeInfo(fakePe({ subsystem: 2 }))).toEqual({ machine: 0x14c, pe32plus: false, subsystem: 2, clr: true });
    expect(readPeInfo(fakePe({ subsystem: 3, pe32plus: true, clr: false }))).toEqual({ machine: 0x8664, pe32plus: true, subsystem: 3, clr: false });
  });

  it("托盘要 2、odjob 要 3，子系统不对或不是 .NET 都不过", () => {
    expect(checkPe(readPeInfo(fakePe({ subsystem: 2 })), SUBSYSTEM_GUI)).toEqual([]);
    expect(checkPe(readPeInfo(fakePe({ subsystem: 3 })), SUBSYSTEM_CONSOLE)).toEqual([]);
    expect(checkPe(readPeInfo(fakePe({ subsystem: 3 })), SUBSYSTEM_GUI)[0]).toMatch(/Subsystem 是 3，应该是 2/);
    expect(checkPe(readPeInfo(fakePe({ subsystem: 2 })), SUBSYSTEM_CONSOLE)[0]).toMatch(/应该是 3/);
    expect(checkPe(readPeInfo(fakePe({ subsystem: 3, clr: false })), SUBSYSTEM_CONSOLE)).toEqual(["没有 CLR 头，不是 .NET 程序"]);
  });

  it("不是 PE 文件就报错", () => {
    expect(() => readPeInfo(new Uint8Array(10))).toThrow(/不是 PE 文件/);
    expect(() => readPeInfo(new TextEncoder().encode("#!/bin/sh\n".padEnd(128, " ")))).toThrow(/没有 MZ 头/);
  });

  const MONODIS = `AssemblyRef Table
1: Version=4.0.0.0
\tName=mscorlib
\tFlags=0x00000000
\tPublic Key:
0x00000000: B7 7A 5C 56 19 34 E0 89
\tZero sized hash value
2: Version=4.0.0.0
\tName=System.Drawing
\tFlags=0x00000000
\tPublic Key:
0x00000000: B0 3F 5F 7F 11 D5 0A 3A
\tZero sized hash value
`;

  it("解析 monodis --assemblyref，.NET Framework 的程序集通过", () => {
    const refs = parseMonodisAssemblyRefs(MONODIS);
    expect(refs).toEqual([
      { name: "mscorlib", version: "4.0.0.0", publicKey: "b77a5c561934e089" },
      { name: "System.Drawing", version: "4.0.0.0", publicKey: "b03f5f7f11d50a3a" },
    ]);
    expect(checkAssemblyRefs(refs)).toEqual([]);
  });

  it("mono 自己的程序集、版本不是 4.x、令牌不对、空表都不过", () => {
    expect(checkAssemblyRefs([{ name: "Mono.Posix", version: "4.0.0.0", publicKey: "0738eb9f132ed756" }])[0]).toMatch(/白名单以外/);
    expect(checkAssemblyRefs([{ name: "System", version: "2.0.0.0", publicKey: "b77a5c561934e089" }])[0]).toMatch(/不是 4.x/);
    expect(checkAssemblyRefs([{ name: "System", version: "4.0.0.0", publicKey: "0738eb9f132ed756" }])[0]).toMatch(/公钥令牌/);
    expect(checkAssemblyRefs([])[0]).toMatch(/空的/);
  });
});
