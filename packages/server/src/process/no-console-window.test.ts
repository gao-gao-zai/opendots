// SPDX-License-Identifier: GPL-3.0-or-later
// 不弹控制台窗口（m6-spec 4.4、第 13 节第 4 条，m6-checks F11）：扫服务、各适配器和 claude-runner 的源码（不含测试），
// 出现下面任何一种就失败：
// - `stdio: "inherit"`（或数组里有 "inherit"）：libuv 只在三路都不是 inherit 时才加 CREATE_NO_WINDOW；
// - Windows 上会生效的 `detached`（对应 DETACHED_PROCESS，子进程有自己的控制台窗口）：只认 `false`、
//   写着 `!== "win32"` 的表达式、或者同一个文件里按 `!== "win32"` 算出来的变量；
// - 直接调 `node:child_process` 的 spawn、execFile 这类函数（含别名、Sync 版本、fork、exec），参数里没有 `windowsHide: true`；
//   也包括 S/process/pgroup.ts 的 spawnChild（它把选项原样交给 spawn）。整体引入（`* as cp`、默认引入、require、import()）、
//   把这些函数当值传出去（比如 promisify(execFile)）扫不到调用，也算失败。
// 放行：
// - 只在 POSIX 上走的文件（S/process/linux.ts、proctable.ts、pgroup.ts）不查 detached 和 windowsHide（stdio 照查）；
// - 注入进来的 spawn 变量（比如 adapter-acp/src/probe.ts 里 deps 给的 spawn）不是从 node:child_process 引入的，不算；
// - S/git/test-helpers.ts 在 src 里但只被测试引用（F11）：不扫，但断言引用它的都是测试文件。
// 先去掉注释再扫（字符串、模板、正则字面量原样保留），注释里提到的 spawn( 不算。
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const PACKAGES = fileURLToPath(new URL("../../../", import.meta.url));
const SCAN_ROOTS = ["server/src", "adapter-acp/src", "adapter-claude/src", "adapter-codex/src", "claude-runner/src"];
/** 只在 POSIX 上走（m6-checks F11）：pgroup.ts:105 是字面的 detached: true；linux.ts、proctable.ts 的 execFile 不带 windowsHide。 */
const POSIX_ONLY = new Set(["server/src/process/linux.ts", "server/src/process/proctable.ts", "server/src/process/pgroup.ts"]);
/** 在 src 里但只被测试引用（m6-checks F11）。 */
const TEST_ONLY = new Set(["server/src/git/test-helpers.ts"]);
const CHILD_PROCESS_FNS = new Set(["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]);

const rel = (abs: string) => relative(PACKAGES, abs).split(sep).join("/");
const isTestFile = (r: string) => /\.test\.tsx?$/.test(r) || /(^|\/)(test|tests|__tests__)\//.test(r);

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist") continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx|mts|cts)$/.test(name) && !name.endsWith(".d.ts")) out.push(p);
  }
  return out;
}

const KEYWORDS_BEFORE_REGEX = new Set(["return", "typeof", "case", "do", "else", "in", "of", "new", "delete", "void", "throw", "yield", "await", "instanceof"]);

/**
 * 把注释换成空格（换行保留，长度、行号都不变）；字符串、模板、正则字面量原样保留，模板里的 ${…} 照代码读。
 * blankStrings 时字符串、模板、正则的内容也换成空格（引号、斜杠留着）：找标识符、配括号用，"spawn" 这种字符串不算调用。
 */
export function stripComments(src: string, blankStrings = false): string {
  const n = src.length;
  let i = 0;
  let out = "";
  const blank = (s: string) => s.replace(/[^\n]/g, " ");
  const keep = (s: string) => (blankStrings ? blank(s) : s);
  /** 读代码；untilBrace 时读到配对的 "}" 为止（模板里的 ${…}）。 */
  const code = (untilBrace: boolean): void => {
    let depth = 0;
    let last = ""; // 上一个有意义的字符（标识符、字面量、右括号算 "a"）
    let word = ""; // 上一个标识符
    while (i < n) {
      const c = src[i]!;
      const d = src[i + 1];
      if (c === "/" && d === "/") {
        const end = src.indexOf("\n", i);
        const stop = end === -1 ? n : end;
        out += blank(src.slice(i, stop));
        i = stop;
      } else if (c === "/" && d === "*") {
        const end = src.indexOf("*/", i + 2);
        const stop = end === -1 ? n : end + 2;
        out += blank(src.slice(i, stop));
        i = stop;
      } else if (c === '"' || c === "'") {
        const start = ++i;
        while (i < n && src[i] !== c && src[i] !== "\n") i += src[i] === "\\" ? 2 : 1;
        out += c + keep(src.slice(start, Math.min(i, n)));
        if (src[i] === c) {
          out += c;
          i++;
        }
        last = "a";
        word = "";
      } else if (c === "`") {
        template();
        last = "a";
        word = "";
      } else if (c === "/" && (last === "" || /[(,=:[!&|?{};+\-*%<>~^]/.test(last) || (last === "a" && KEYWORDS_BEFORE_REGEX.has(word)))) {
        // 正则字面量
        const start = ++i;
        let cls = false;
        while (i < n && src[i] !== "\n") {
          const x = src[i];
          if (x === "\\") {
            i += 2;
            continue;
          }
          if (x === "[") cls = true;
          else if (x === "]") cls = false;
          else if (x === "/" && !cls) break;
          i++;
        }
        out += "/" + keep(src.slice(start, Math.min(i, n)));
        if (src[i] === "/") {
          out += "/";
          i++;
          while (i < n && /[a-z]/i.test(src[i]!)) out += src[i++];
        }
        last = "a";
        word = "";
      } else if (/[\w$]/.test(c)) {
        let j = i;
        while (j < n && /[\w$]/.test(src[j]!)) j++;
        word = src.slice(i, j);
        out += word;
        i = j;
        last = "a";
      } else {
        if (c === "{") depth++;
        else if (c === "}") {
          if (untilBrace && depth === 0) {
            out += c;
            i++;
            return;
          }
          depth--;
        }
        out += c;
        if (!/\s/.test(c)) {
          last = c === ")" || c === "]" || c === "}" ? "a" : c;
          word = "";
        }
        i++;
      }
    }
  };
  const template = (): void => {
    out += "`";
    i++;
    let start = i;
    while (i < n && src[i] !== "`") {
      if (src[i] === "\\") {
        i += 2;
        continue;
      }
      if (src[i] === "$" && src[i + 1] === "{") {
        out += keep(src.slice(start, i)) + "${";
        i += 2;
        code(true);
        start = i;
        continue;
      }
      i++;
    }
    out += keep(src.slice(start, Math.min(i, n)));
    if (src[i] === "`") {
      out += "`";
      i++;
    }
  };
  code(false);
  return out;
}

/** 从 open（"(" 的位置）开始取到配对的 ")"，跳过字符串和模板。 */
function balancedArgs(code: string, open: number): string {
  let depth = 0;
  let i = open;
  while (i < code.length) {
    const c = code[i]!;
    if (c === '"' || c === "'" || c === "`") {
      const q = c;
      i++;
      while (i < code.length && code[i] !== q) i += code[i] === "\\" ? 2 : 1;
    } else if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") {
      depth--;
      if (depth === 0) return code.slice(open, i + 1);
    }
    i++;
  }
  return code.slice(open);
}

export interface Finding {
  file: string;
  line: number;
  rule: "stdio-inherit" | "detached" | "windowsHide" | "opaque-import";
  text: string;
}

export interface ScanResult {
  findings: Finding[];
  /** 查过的直接调用（文件:行 函数名），给"扫描器确实扫到了东西"的断言用。 */
  calls: string[];
}

const IMPORT_RE = /\b(import|export)\s+(type\s+)?([^;'"]*?)\s+from\s+["'](node:)?child_process["']/g;
const PGROUP_IMPORT_RE = /\bimport\s+(type\s+)?\{([^}]*)\}\s+from\s+["']\.\/pgroup\.ts["']/g;

/** 扫一个文件。posixOnly 时不查 detached 和 windowsHide。 */
export function scanSource(file: string, src: string, posixOnly = false): ScanResult {
  const code = stripComments(src);
  // 和 code 一样长，字符串内容换成了空格：找标识符、配括号用它，取值时回 code 里读
  const bare = stripComments(src, true);
  const findings: Finding[] = [];
  const calls: string[] = [];
  const lineOf = (idx: number) => code.slice(0, idx).split("\n").length;
  const add = (rule: Finding["rule"], idx: number, text: string) => findings.push({ file, line: lineOf(idx), rule, text: text.trim().slice(0, 160) });

  // 1. stdio: "inherit"
  for (const m of code.matchAll(/\bstdio\s*:\s*(["'`]inherit["'`]|\[[^\]]*["'`]inherit["'`])/g)) add("stdio-inherit", m.index, m[0]);

  // 2. 引入：记下 node:child_process 的函数在这个文件里叫什么
  const names = new Map<string, string>(); // 本地名 → 原名
  const importRanges: [number, number][] = [];
  for (const m of code.matchAll(IMPORT_RE)) {
    importRanges.push([m.index, m.index + m[0].length]);
    if (m[2]) continue; // import type
    const clause = m[3]!.trim();
    const named = /\{([^}]*)\}/.exec(clause);
    const outside = clause.replace(/\{[^}]*\}/, "").replace(/,/g, " ").trim();
    if (m[1] === "export" || outside) {
      add("opaque-import", m.index, m[0]);
      continue;
    }
    for (const spec of (named?.[1] ?? "").split(",")) {
      const s = spec.trim();
      if (!s || s.startsWith("type ")) continue;
      const [orig, local] = s.split(/\s+as\s+/).map((x) => x.trim());
      if (CHILD_PROCESS_FNS.has(orig!)) names.set(local ?? orig!, orig!);
    }
  }
  for (const m of code.matchAll(/\b(require|import)\s*\(\s*["'](node:)?child_process["']\s*\)/g)) add("opaque-import", m.index, m[0]);
  for (const m of code.matchAll(PGROUP_IMPORT_RE)) {
    importRanges.push([m.index, m.index + m[0].length]);
    if (m[1]) continue;
    for (const spec of m[2]!.split(",")) {
      const s = spec.trim();
      if (s.startsWith("type ")) continue;
      const [orig, local] = s.split(/\s+as\s+/).map((x) => x.trim());
      if (orig === "spawnChild") names.set(local ?? orig, orig);
    }
  }
  const inImport = (idx: number) => importRanges.some(([a, b]) => idx >= a && idx < b);

  if (!posixOnly) {
    // 3. 直接调用要带 windowsHide: true
    for (const [local, orig] of names) {
      const re = new RegExp(`(?<![\\w$.])${local.replace(/\$/g, "\\$")}(?![\\w$])`, "g");
      for (const m of bare.matchAll(re)) {
        if (inImport(m.index)) continue;
        const before = bare.slice(Math.max(0, m.index - 40), m.index);
        const after = bare.slice(m.index + local.length);
        const call = /^\s*\(/.exec(after);
        if (!call) {
          if (/\btypeof\s+$/.test(before)) continue;
          add("windowsHide", m.index, `${local}（${orig}）当值用了，扫不到它的调用：${code.slice(m.index, m.index + 60)}`);
          continue;
        }
        const open = m.index + local.length + call[0].length - 1;
        const bareArgs = balancedArgs(bare, open);
        // 同名的方法、函数定义（比如 localProcessManager 的 async spawn(spec) {…}）不是调用
        const next = bare.slice(open + bareArgs.length).trimStart()[0];
        if (/\bfunction\s*$/.test(before) || next === "{" || (next === ":" && /(\basync|[{,;}]|^)\s*$/.test(before))) continue;
        const args = code.slice(open, open + bareArgs.length);
        calls.push(`${file}:${lineOf(m.index)} ${orig}`);
        // 看去掉字符串内容的那份：写在字符串里的 "windowsHide: true" 不算带了（报告里显示原文）
        if (!/\bwindowsHide\s*:\s*true\b/.test(bareArgs)) add("windowsHide", m.index, `${local}${args}`);
      }
    }
    // 4. Windows 上会生效的 detached
    for (const b of bare.matchAll(/(?<![\w$.])detached\s*(?=[:,}])/g)) {
      if (inImport(b.index)) continue;
      const m = /^detached\s*(:\s*([^,}\n]+)|(?=\s*[,}]))/.exec(code.slice(b.index));
      if (!m) continue;
      const value = (m[2] ?? "detached").trim();
      if (value === "false") continue;
      // 类型里的 detached: boolean（接口、类型别名）
      if (/^boolean\b/.test(value)) continue;
      if (/!==?\s*["']win32["']/.test(value)) continue;
      if (/^[\w$]+$/.test(value)) {
        const def = new RegExp(`\\b(?:const|let|var)\\s+${value.replace(/\$/g, "\\$")}\\s*=\\s*([^;\\n]+)`).exec(code);
        if (def && /!==?\s*["']win32["']/.test(def[1]!)) continue;
      }
      add("detached", b.index, m[0]);
    }
  }
  return { findings, calls };
}

function scanTree(): ScanResult & { files: string[] } {
  const findings: Finding[] = [];
  const calls: string[] = [];
  const files: string[] = [];
  for (const root of SCAN_ROOTS) {
    for (const abs of walk(join(PACKAGES, root))) {
      const r = rel(abs);
      if (isTestFile(r) || TEST_ONLY.has(r)) continue;
      files.push(r);
      const res = scanSource(r, readFileSync(abs, "utf8"), POSIX_ONLY.has(r));
      findings.push(...res.findings);
      calls.push(...res.calls);
    }
  }
  return { findings, calls, files };
}

describe("不弹控制台窗口：源码扫描（m6-spec 4.4、m6-checks F11）", () => {
  const scan = scanTree();

  it("服务、适配器、claude-runner 的源码里没有 inherit、Windows 上的 detached、没带 windowsHide 的直接调用", () => {
    expect(scan.findings.map((f) => `${f.file}:${f.line} [${f.rule}] ${f.text}`)).toEqual([]);
  });

  it("确实扫到了已知的那几处直接调用（扫描器没有空转）", () => {
    const at = (file: string, fn: string) => scan.calls.some((c) => c.startsWith(`${file}:`) && c.endsWith(` ${fn}`));
    expect(at("server/src/git/exec.ts", "spawn")).toBe(true);
    expect(at("server/src/process/windows.ts", "execFile")).toBe(true);
    expect(at("server/src/process/windows.ts", "spawnChild")).toBe(true);
    expect(at("server/src/workspace/process.ts", "spawn")).toBe(true);
    expect(at("claude-runner/src/install-info.ts", "execFile")).toBe(true);
    for (const a of ["adapter-acp", "adapter-claude", "adapter-codex"]) expect(at(`${a}/src/probe.ts`, "spawn")).toBe(true);
    // 白名单的文件不查调用
    expect(scan.calls.some((c) => c.startsWith("server/src/process/linux.ts:"))).toBe(false);
    expect(scan.files).toContain("server/src/process/pgroup.ts");
  });

  it("白名单里的文件都还在（改名、删掉了要跟着改这里）", () => {
    for (const r of [...POSIX_ONLY, ...TEST_ONLY]) expect(statSync(join(PACKAGES, r)).isFile()).toBe(true);
  });

  it("S/git/test-helpers.ts 只被测试文件引用（F11：在 src 里、没带 windowsHide，但生产不走）", () => {
    const target = resolve(PACKAGES, "server/src/git/test-helpers.ts");
    const importers: string[] = [];
    for (const root of ["server/src", "testkit"]) {
      for (const abs of walk(join(PACKAGES, root))) {
        const code = stripComments(readFileSync(abs, "utf8"));
        for (const m of code.matchAll(/\b(?:from|import)\s*\(?\s*["']([^"']+test-helpers\.ts)["']/g)) {
          const spec = m[1]!;
          const to = spec.startsWith(".") ? resolve(dirname(abs), spec) : spec.includes("server/src/git/test-helpers.ts") ? target : null;
          if (to === target) importers.push(rel(abs));
        }
      }
    }
    expect(importers.length).toBeGreaterThan(0);
    expect(importers.filter((r) => !isTestFile(r))).toEqual([]);
  });
});

describe("扫描器自己", () => {
  const rules = (src: string, posixOnly = false) => scanSource("x.ts", src, posixOnly).findings.map((f) => `${f.line}:${f.rule}`);

  it("没带 windowsHide 的直接调用（含别名、Sync 版本、spawnChild）失败；带了的不算", () => {
    expect(rules(`import { spawn as nodeSpawn } from "node:child_process";\nnodeSpawn("a", [], { stdio: ["pipe", "pipe", "pipe"] });`)).toEqual(["2:windowsHide"]);
    expect(rules(`import { spawn as nodeSpawn } from "node:child_process";\nnodeSpawn("a", [], { windowsHide: true });`)).toEqual([]);
    expect(rules(`import { execFileSync, type ExecFileOptions } from "child_process";\nexecFileSync("git", ["status"], { encoding: "utf8" });`)).toEqual(["2:windowsHide"]);
    expect(rules(`import { spawnChild } from "./pgroup.ts";\nawait spawnChild(f, a, { cwd, env: { ...e, X: f(1) } });`)).toEqual(["2:windowsHide"]);
    expect(rules(`import { spawnChild } from "./pgroup.ts";\nawait spawnChild(f, a, { cwd, env: { ...e, X: f(1) }, windowsHide: true });`)).toEqual([]);
  });

  it("windowsHide: true 只写在字符串、模板里（参数、注释文字）不算带了", () => {
    expect(rules(`import { spawn } from "node:child_process";\nspawn("a", ["windowsHide: true"], { stdio: "pipe" });`)).toEqual(["2:windowsHide"]);
    expect(rules(`import { spawn } from "node:child_process";\nspawn("a", [\`--x=windowsHide: true\`], {});`)).toEqual(["2:windowsHide"]);
    expect(rules(`import { spawn } from "node:child_process";\nspawn("a", ["windowsHide: true"], { windowsHide: true });`)).toEqual([]);
  });

  it("当值传出去、整体引入、require、import() 都失败", () => {
    expect(rules(`import { execFile } from "node:child_process";\nconst run = promisify(execFile);`)).toEqual(["2:windowsHide"]);
    expect(rules(`import * as cp from "node:child_process";`)).toEqual(["1:opaque-import"]);
    expect(rules(`import cp, { spawn } from "node:child_process";`)).toEqual(["1:opaque-import"]);
    expect(rules(`const cp = require("node:child_process");`)).toEqual(["1:opaque-import"]);
    expect(rules(`const cp = await import("child_process");`)).toEqual(["1:opaque-import"]);
    expect(rules(`export { spawn } from "node:child_process";`)).toEqual(["1:opaque-import"]);
    expect(rules(`import type { ChildProcess } from "node:child_process";\nlet c: ChildProcess;`)).toEqual([]);
  });

  it("注入的 spawn 变量、注释里的 spawn(、对象方法 x.spawn( 不算", () => {
    expect(rules(`export function probe(deps: { spawn: Spawn }) {\n  const spawn = deps.spawn;\n  spawn("a", []);\n}`)).toEqual([]);
    expect(rules(`import { spawn } from "node:child_process";\n// spawn("x") 这里只是注释\n/* spawn("y") */\nprocesses.spawn({ command: "a" });\nconst s = "spawn(";`)).toEqual([]);
  });

  it("同名的方法定义、类型里的 detached: boolean 不算；三元里的调用照查；前面别的 import 不混进来", () => {
    const pm = `import { spawn } from "node:child_process";\nexport const pm = {\n  async spawn(spec: Spec): Promise<C> {\n    return spawn(spec.command, [], { windowsHide: true });\n  },\n};`;
    expect(rules(pm)).toEqual([]);
    expect(scanSource("x.ts", pm).calls).toEqual(["x.ts:4 spawn"]);
    expect(rules(`import { spawn } from "node:child_process";\nconst c = ok ? spawn("a", []) : null;`)).toEqual(["2:windowsHide"]);
    expect(rules(`interface O {\n  detached: boolean;\n}`)).toEqual([]);
    expect(rules(`import { readFile } from "node:fs/promises";\nimport * as path from "node:path";\nimport type { ChildProcess } from "node:child_process";`)).toEqual([]);
  });

  it("stdio: inherit 失败（白名单文件也查）", () => {
    expect(rules(`x({ stdio: "inherit" });\ny({ stdio: ["pipe", "inherit", "pipe"] });\nz({ kind: "inherit" });`)).toEqual(["1:stdio-inherit", "2:stdio-inherit"]);
    expect(rules(`x({ stdio: 'inherit' });`, true)).toEqual(["1:stdio-inherit"]);
  });

  it("detached：true、不按平台的变量失败；false、!== \"win32\"、按平台算的变量不算；白名单文件不查", () => {
    expect(rules(`x({ detached: true });`)).toEqual(["1:detached"]);
    expect(rules(`const g = opts.group;\nx({ detached: g });`)).toEqual(["2:detached"]);
    expect(rules(`x({ detached });`)).toEqual(["1:detached"]);
    expect(rules(`x({ detached: false });\ny({ detached: process.platform !== "win32" });`)).toEqual([]);
    expect(rules(`const group = process.platform !== "win32";\nx({ windowsHide: true, detached: group });`)).toEqual([]);
    expect(rules(`x({ detached: true });`, true)).toEqual([]);
  });

  it("去注释时保留字符串、模板、正则，行号不变", () => {
    const src = `const a = "// 不是注释"; // 是注释\nconst r = /["'\\/]/g; /* 多行\n注释 */ const t = \`\${"}"} // 也不是\`;`;
    const out = stripComments(src);
    expect(out.split("\n")).toHaveLength(3);
    expect(out).toContain(`"// 不是注释"`);
    expect(out).not.toContain("是注释\n");
    expect(out).toContain(`/["'\\/]/g`);
    expect(out).not.toContain("多行");
    expect(out).toContain("// 也不是`");
  });
});
