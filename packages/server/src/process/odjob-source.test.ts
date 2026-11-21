// SPDX-License-Identifier: GPL-3.0-or-later
// odjob 的 C# 源码（ODJOB_SOURCE）的静态检查。在 Linux 上跑不了 odjob，wine 又不查长度，所以按 Windows SDK 的结构大小对源码核对。
// 真 Windows 上 QueryInformationJobObject 的长度必须正好等于结构的大小：原来类 1 给的是 64（结构是 48），
// 一直报 ERROR_BAD_LENGTH，KillTree 每次空等 60 秒（Windows 验收 V-1）。
//   - 每个结构按 LayoutKind.Sequential 的规则算 64 位、32 位的大小，和 SDK 的 sizeof 比（表在下面）；
//   - 每一处 Query/SetInformationJobObject：信息类用具名常量；长度是 Marshal.SizeOf(typeof(某结构))，这个结构就是该类在 SDK 里的那个，
//     缓冲区是这个结构的变量。只有类 3（进程号列表，长度可变）例外：长度是分配缓冲区用的那个变量。
import { describe, expect, it } from "vitest";
import { ODJOB_SOURCE } from "./odjob-source.ts";

type Arch = "x64" | "x86";

/** odjob 里的结构 → Windows SDK 里的结构名和 sizeof（x64、x86）。winnt.h、processthreadsapi.h、tlhelp32.h。 */
const SDK: Record<string, { sdk: string; x64: number; x86: number }> = {
  IO_COUNTERS: { sdk: "IO_COUNTERS", x64: 48, x86: 48 },
  BASIC_LIMIT: { sdk: "JOBOBJECT_BASIC_LIMIT_INFORMATION", x64: 64, x86: 48 },
  EXT_LIMIT: { sdk: "JOBOBJECT_EXTENDED_LIMIT_INFORMATION", x64: 144, x86: 112 },
  BASIC_ACCOUNTING: { sdk: "JOBOBJECT_BASIC_ACCOUNTING_INFORMATION", x64: 48, x86: 48 },
  STARTUPINFO: { sdk: "STARTUPINFOW", x64: 104, x86: 68 },
  STARTUPINFOEX: { sdk: "STARTUPINFOEXW", x64: 112, x86: 72 },
  PROCINFO: { sdk: "PROCESS_INFORMATION", x64: 24, x86: 16 },
  PROCESSENTRY32W: { sdk: "PROCESSENTRY32W", x64: 568, x86: 556 },
};

/** 信息类 → 常量名、值、SDK 里的结构（null：长度可变）。 */
const INFO_CLASSES: Record<string, { value: number; sdk: string | null }> = {
  JobObjectBasicAccountingInformation: { value: 1, sdk: "JOBOBJECT_BASIC_ACCOUNTING_INFORMATION" },
  JobObjectBasicProcessIdList: { value: 3, sdk: null },
  JobObjectExtendedLimitInformation: { value: 9, sdk: "JOBOBJECT_EXTENDED_LIMIT_INFORMATION" },
};

interface Field {
  type: string;
  name: string;
  /** ByValTStr 的 SizeConst。 */
  byValTStr?: number;
}
interface Struct {
  name: string;
  unicode: boolean;
  fields: Field[];
}

function parseStructs(src: string): Map<string, Struct> {
  const out = new Map<string, Struct>();
  const re = /\[StructLayout\(LayoutKind\.Sequential(?:, CharSet = CharSet\.(\w+))?\)\] struct (\w+) \{ (.*) \}$/gm;
  for (const m of src.matchAll(re)) {
    const fields: Field[] = [];
    for (const decl of m[3]!.split(";").map((s) => s.trim()).filter((s) => s !== "")) {
      const fm = /^(?:\[MarshalAs\(UnmanagedType\.ByValTStr, SizeConst = (\d+)\)\] )?public (\w+) ([\w, ]+)$/.exec(decl);
      if (!fm) throw new Error(`认不出结构 ${m[2]} 的字段：${decl}`);
      for (const name of fm[3]!.split(",").map((s) => s.trim())) fields.push({ type: fm[2]!, name, ...(fm[1] ? { byValTStr: Number(fm[1]) } : {}) });
    }
    out.set(m[2]!, { name: m[2]!, unicode: m[1] === "Unicode", fields });
  }
  return out;
}

/** LayoutKind.Sequential、默认 Pack（8）下按封送的大小排：每个字段按自己的对齐放，总大小补齐到最大的对齐。 */
function layout(structs: Map<string, Struct>, name: string, arch: Arch): { size: number; align: number; offsets: Record<string, number> } {
  const s = structs.get(name);
  if (!s) throw new Error(`没有结构 ${name}`);
  const ptr = arch === "x64" ? 8 : 4;
  let off = 0;
  let maxAlign = 1;
  const offsets: Record<string, number> = {};
  for (const f of s.fields) {
    let size: number;
    let align: number;
    if (f.byValTStr !== undefined) {
      if (f.type !== "string" || !s.unicode) throw new Error(`${name}.${f.name}：ByValTStr 只认 Unicode 的 string`);
      [size, align] = [f.byValTStr * 2, 2];
    } else if (["long", "ulong"].includes(f.type)) [size, align] = [8, 8];
    else if (["int", "uint"].includes(f.type)) [size, align] = [4, 4];
    else if (["short", "ushort"].includes(f.type)) [size, align] = [2, 2];
    else if (["IntPtr", "UIntPtr", "string"].includes(f.type)) [size, align] = [ptr, ptr];
    else if (structs.has(f.type)) {
      const inner = layout(structs, f.type, arch);
      [size, align] = [inner.size, inner.align];
    } else throw new Error(`${name}.${f.name}：不认识的类型 ${f.type}`);
    off = Math.ceil(off / align) * align;
    offsets[f.name] = off;
    off += size;
    maxAlign = Math.max(maxAlign, align);
  }
  return { size: Math.ceil(off / maxAlign) * maxAlign, align: maxAlign, offsets };
}

/** 按顶层逗号拆参数（括号里的逗号不拆）。 */
function splitArgs(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of s) {
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === "," && depth === 0) {
      out.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  out.push(cur.trim());
  return out;
}

interface Call {
  fn: string;
  args: string[];
  at: number;
}

/** 源码里对 Query/SetInformationJobObject 的调用（不含 DllImport 的声明、注释和字符串里的）。 */
function jobInfoCalls(src: string): Call[] {
  const calls: Call[] = [];
  for (const m of src.matchAll(/\b(Query|Set)InformationJobObject\(/g)) {
    const prefix = src.slice(src.lastIndexOf("\n", m.index) + 1, m.index);
    if (prefix.endsWith("extern bool ") || prefix.includes("//") || (prefix.match(/"/g) ?? []).length % 2 === 1) continue;
    let depth = 1;
    let i = m.index + m[0].length;
    const start = i;
    for (; depth > 0; i++) {
      if (src[i] === "(") depth++;
      if (src[i] === ")") depth--;
    }
    calls.push({ fn: `${m[1]}InformationJobObject`, args: splitArgs(src.slice(start, i - 1)), at: m.index });
  }
  return calls;
}

/** 调用所在的方法体（从它前面最近的 "static " 开始的那一段）。 */
function enclosingMethod(src: string, at: number): string {
  const start = src.lastIndexOf("\n  static ", at);
  const end = src.indexOf("\n  static ", at);
  return src.slice(start, end === -1 ? undefined : end);
}

const structs = parseStructs(ODJOB_SOURCE);

describe("odjob 的结构和 Windows SDK 的一样大（Windows 验收 V-1）", () => {
  it("源码里的每个结构都在对照表里，64 位、32 位的大小都和 SDK 的 sizeof 一样", () => {
    expect([...structs.keys()].sort()).toEqual(Object.keys(SDK).sort());
    for (const [name, want] of Object.entries(SDK)) {
      expect({ name, x64: layout(structs, name, "x64").size, x86: layout(structs, name, "x86").size }).toEqual({ name, x64: want.x64, x86: want.x86 });
    }
  });

  it("JOBOBJECT_BASIC_ACCOUNTING_INFORMATION：48 字节，ActiveProcesses 在第 40 字节（两种位数都一样）", () => {
    for (const arch of ["x64", "x86"] as const) {
      const l = layout(structs, "BASIC_ACCOUNTING", arch);
      expect(l.size).toBe(48);
      expect(l.offsets.ActiveProcesses).toBe(40);
    }
  });

  it("信息类用具名常量，值和 SDK 的 JOBOBJECTINFOCLASS 一样", () => {
    for (const [name, c] of Object.entries(INFO_CLASSES)) expect(ODJOB_SOURCE).toContain(`const int ${name} = ${c.value};`);
  });

  it("每一处 Query/SetInformationJobObject 的长度都是 Marshal.SizeOf(typeof(该类的结构))，缓冲区是这个结构的变量；类 3 例外", () => {
    const calls = jobInfoCalls(ODJOB_SOURCE);
    const seen = new Set<string>();
    for (const c of calls) {
      const where = `${c.fn}(${c.args.join(", ")})`;
      expect(c.args, where).toHaveLength(c.fn === "QueryInformationJobObject" ? 5 : 4);
      const cls = INFO_CLASSES[c.args[1]!];
      expect(cls, `${where}：信息类要用具名常量`).toBeDefined();
      seen.add(c.args[1]!);
      if (cls!.sdk === null) {
        // 长度可变（进程号列表）：缓冲区是按这个长度分配的
        expect(enclosingMethod(ODJOB_SOURCE, c.at), where).toContain(`IntPtr ${c.args[2]} = Marshal.AllocHGlobal(${c.args[3]});`);
        continue;
      }
      const len = /^Marshal\.SizeOf\(typeof\((\w+)\)\)$/.exec(c.args[3]!);
      expect(len, `${where}：长度要写成 Marshal.SizeOf(typeof(结构))`).not.toBeNull();
      const struct = len![1]!;
      expect(SDK[struct]?.sdk, `${where}：${struct} 不是 ${cls!.sdk}`).toBe(cls!.sdk);
      const buf = /^(?:ref|out) (\w+)$/.exec(c.args[2]!);
      expect(buf, `${where}：缓冲区要是 ref/out 结构变量`).not.toBeNull();
      expect(enclosingMethod(ODJOB_SOURCE, c.at), `${where}：${buf![1]} 要声明成 ${struct}`).toMatch(new RegExp(`\\b${struct} ${buf![1]}\\b`));
    }
    // 三个类都查到了（防止改了写法以后这条测试什么都没查）
    expect([...seen].sort()).toEqual(Object.keys(INFO_CLASSES).sort());
  });

  it("类 1 查不了时退到类 3 的进程号列表、写一行标准错误输出；两种都查不了就不再等", () => {
    expect(ODJOB_SOURCE).toContain("odjob: QueryInformationJobObject(JobObjectBasicAccountingInformation) failed with error ");
    expect(ODJOB_SOURCE).toMatch(/List<uint> pids = JobPids\(job\);\s+if \(pids == null\) \{ err = Marshal\.GetLastWin32Error\(\); return -1; \}\s+return pids\.Count;/);
    expect(ODJOB_SOURCE).toContain('if (n < 0) { why = err + " cannot query job"; return false; }');
  });
});
