// SPDX-License-Identifier: GPL-3.0-or-later
// 两个 exe 的静态检查（m6-spec 3.2 第 5 步、第 9.1 节；m6-checks F6）：
//   - PE 头的 Subsystem：托盘 OpenDots.exe 必须是 2（GUI，不然一启动就弹控制台），odjob.exe 必须是 3（控制台：
//     它继承 node 的隐藏控制台、用 stderr 握手）。
//   - 是 .NET 程序（有 CLR 头）。
//   - 引用表里只能有 .NET Framework 的程序集：名字在白名单里、版本 4.x、公钥令牌是微软的。mono 自己的程序集
//     （Mono.*，令牌 0738eb9f132ed756）出现就失败：exe 里不该带进 mono 的东西。
// 读 PE 头是纯函数；引用表用 monodis --assemblyref 列出，解析它的输出也是纯函数。

export interface PeInfo {
  machine: number;
  pe32plus: boolean;
  subsystem: number;
  /** 有没有 CLR 头（.NET 程序）。 */
  clr: boolean;
}

export const SUBSYSTEM_GUI = 2;
export const SUBSYSTEM_CONSOLE = 3;

/** 读 PE 头。不是 PE 文件就抛错。 */
export function readPeInfo(buf: Uint8Array): PeInfo {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const need = (off: number, len: number): void => {
    if (off < 0 || off + len > buf.byteLength) throw new Error("不是 PE 文件：文件太短");
  };
  need(0, 0x40);
  if (dv.getUint16(0, true) !== 0x5a4d) throw new Error("不是 PE 文件：没有 MZ 头");
  const pe = dv.getUint32(0x3c, true);
  need(pe, 24);
  if (dv.getUint32(pe, true) !== 0x00004550) throw new Error("不是 PE 文件：没有 PE 签名");
  const machine = dv.getUint16(pe + 4, true);
  const optSize = dv.getUint16(pe + 20, true);
  const opt = pe + 24;
  need(opt, Math.max(optSize, 70));
  const magic = dv.getUint16(opt, true);
  if (magic !== 0x10b && magic !== 0x20b) throw new Error(`不是 PE 文件：可选头的 magic 是 0x${magic.toString(16)}`);
  const pe32plus = magic === 0x20b;
  const subsystem = dv.getUint16(opt + 68, true);
  // 数据目录：PE32 从可选头第 96 字节起，PE32+ 从 112 起；第 15 项（下标 14）是 CLR 运行时头。
  const dd = opt + (pe32plus ? 112 : 96);
  const numberOfRva = dv.getUint32(opt + (pe32plus ? 108 : 92), true);
  let clr = false;
  if (numberOfRva > 14 && dd + 15 * 8 <= opt + optSize) {
    clr = dv.getUint32(dd + 14 * 8, true) !== 0 && dv.getUint32(dd + 14 * 8 + 4, true) !== 0;
  }
  return { machine, pe32plus, subsystem, clr };
}

/** 引用表里的一项。 */
export interface AssemblyRef {
  name: string;
  version: string;
  /** 公钥或公钥令牌（小写十六进制，没有空格）；没有为空串。 */
  publicKey: string;
}

/** 解析 `monodis --assemblyref <exe>` 的输出。 */
export function parseMonodisAssemblyRefs(text: string): AssemblyRef[] {
  const refs: AssemblyRef[] = [];
  let cur: AssemblyRef | null = null;
  let inKey = false;
  for (const raw of text.split("\n")) {
    const line = raw.trimEnd();
    const head = /^\d+: Version=(\S+)$/.exec(line);
    if (head) {
      cur = { name: "", version: head[1] as string, publicKey: "" };
      refs.push(cur);
      inKey = false;
      continue;
    }
    if (cur === null) continue;
    const name = /^\s+Name=(.+)$/.exec(line);
    if (name) {
      cur.name = (name[1] as string).trim();
      continue;
    }
    if (/^\s+Public Key:/.test(line)) {
      inKey = true;
      continue;
    }
    const bytes = /^0x[0-9a-fA-F]+:\s+((?:[0-9A-Fa-f]{2}\s*)+)$/.exec(line);
    if (inKey && bytes) {
      cur.publicKey += (bytes[1] as string).replace(/\s+/g, "").toLowerCase();
      continue;
    }
    if (line.trim() !== "") inKey = false;
  }
  return refs;
}

/** .NET Framework 4.x 自带、托盘和 odjob 可能用到的程序集。 */
export const FRAMEWORK_ASSEMBLIES = new Set([
  "mscorlib",
  "System",
  "System.Core",
  "System.Drawing",
  "System.Windows.Forms",
  "System.Xml",
  "System.Xml.Linq",
  "System.Runtime.Serialization",
  "System.Web.Extensions",
  "System.Configuration",
  "System.Management",
  "Microsoft.CSharp",
]);

/** 微软给 .NET Framework 程序集用的公钥令牌：ECMA 的 b77a5c561934e089、b03f5f7f11d50a3a，31bf3856ad364e35。 */
export const FRAMEWORK_KEY_TOKENS = new Set(["b77a5c561934e089", "b03f5f7f11d50a3a", "31bf3856ad364e35"]);

/** 检查引用表：返回不合格的说明（空 = 通过）。 */
export function checkAssemblyRefs(refs: readonly AssemblyRef[]): string[] {
  const problems: string[] = [];
  if (refs.length === 0) problems.push("引用表是空的（至少应该引用 mscorlib）");
  for (const r of refs) {
    const label = `${r.name} ${r.version} ${r.publicKey || "（无公钥）"}`;
    if (!FRAMEWORK_ASSEMBLIES.has(r.name)) problems.push(`引用了白名单以外的程序集：${label}`);
    else if (!r.version.startsWith("4.")) problems.push(`程序集版本不是 4.x：${label}`);
    else if (!FRAMEWORK_KEY_TOKENS.has(r.publicKey)) problems.push(`公钥令牌不是 .NET Framework 的：${label}`);
  }
  return problems;
}

/** 检查一个 exe 的 PE 头：返回不合格的说明（空 = 通过）。 */
export function checkPe(info: PeInfo, wantSubsystem: number): string[] {
  const problems: string[] = [];
  if (info.subsystem !== wantSubsystem) problems.push(`Subsystem 是 ${info.subsystem}，应该是 ${wantSubsystem}（${wantSubsystem === SUBSYSTEM_GUI ? "GUI" : "控制台"}）`);
  if (!info.clr) problems.push("没有 CLR 头，不是 .NET 程序");
  return problems;
}
