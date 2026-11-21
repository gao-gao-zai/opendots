// SPDX-License-Identifier: GPL-3.0-or-later
// helpers.iss 自测的用例和对照（write、check 由 tests/helpers-selftest.sh 调，scan-log 由 tests/smoke-wine.sh 调）：
//   node selftest-cases.ts write <用例文件>             写用例
//   node selftest-cases.ts check <用例文件> <结果文件>   对照 Inno 在 wine 里算出来的结果，全对退出码 0
//   node selftest-cases.ts scan-log <安装日志> <安装目录>  安装日志里记下的 -EncodedCommand 和按这个目录拼的一样，退出码 0
// 对照的标准是 scan-script.ts（同一算法的 TS 版）和下面写死的期望值。
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { extractRunExe, psQuote, scanParams } from "../scan-script.ts";

const PS1 = fileURLToPath(new URL("../scan-processes.ps1", import.meta.url));

/** 照 scan-processes.ps1 的 Esc：控制字符和 | 写成 |xxxx（这里非 ASCII 原样，用例文件是 UTF-8）。 */
function esc(s: string): string {
  let out = "";
  for (const c of s) {
    const n = c.codePointAt(0)!;
    out += n < 32 || n === 124 ? `|${n.toString(16).padStart(4, "0")}` : c;
  }
  return out;
}

/** 照 helpers.iss 的 Unesc。 */
function unesc(s: string): string {
  let out = "";
  let i = 0;
  while (i < s.length) {
    if (s[i] === "|" && i + 5 <= s.length) {
      const hex = s.slice(i + 1, i + 5);
      // 照 helpers.iss：StrToIntDef('$' + 四个字符, 63)，不是十六进制就是 '?'
      out += /^[0-9a-fA-F]{4}$/.test(hex) ? String.fromCharCode(parseInt(hex, 16)) : "?";
      i += 5;
    } else {
      out += s[i];
      i += 1;
    }
  }
  return out;
}

type Case = {
  kind: "psquote" | "b64" | "unesc" | "runexe" | "scan" | "normpath" | "samepath" | "hastask" | "json" | "writable" | "elevation";
  arg: string;
  want: string;
};

/** 两个参数用 Tab 隔开（helpers-selftest.iss 的 Split2）。 */
const two = (a: string, b: string) => `${a}\t${b}`;

/**
 * NormPath、SamePath、HasTask、JsonStringField 的用例和写死的期望值（opendots.iss 判断升级、安装目录、
 * 上次的桌面图标、build.json 的 channel、data-dir.json 的 dataDir 用它们）。json 的结果是 1<值> 或 0，值照 esc 写。
 */
function pathAndJsonCases(): Case[] {
  return [
    ...[
      ["C:/Users/a/OpenDots/", "C:\\Users\\a\\OpenDots"],
      ["\\\\?\\C:\\a\\b\\", "C:\\a\\b"],
      ["C:\\", "C:\\"],
      ["C:\\a\\.\\b\\..\\c", "C:\\a\\c"],
      ["  C:\\x y\\  ", "C:\\x y"],
      ["\\\\srv\\share\\x\\", "\\\\srv\\share\\x"],
      ["", ""],
    ].map(([a, w]) => ({ kind: "normpath" as const, arg: a!, want: w! })),
    ...[
      [two("C:\\Users\\A\\OpenDots", "c:/users/a/opendots/"), "1"],
      [two("C:\\Users\\张 三\\Ä\\OpenDots", "c:\\users\\张 三\\ä\\opendots\\"), "1"],
      [two("\\\\?\\C:\\a", "C:\\a"), "1"],
      [two("C:\\a", "C:\\ab"), "0"],
      [two("C:\\a\\..\\b", "C:\\b"), "1"],
      [two("", ""), "0"],
      [two("C:\\a", ""), "0"],
    ].map(([a, w]) => ({ kind: "samepath" as const, arg: a!, want: w! })),
    ...[
      [two("autostart,desktopicon", "desktopicon"), "1"],
      [two("Autostart, DesktopIcon", "desktopicon"), "1"],
      [two("autostart", "desktopicon"), "0"],
      [two("desktopicon2,xdesktopicon", "desktopicon"), "0"],
      [two("", "desktopicon"), "0"],
    ].map(([a, w]) => ({ kind: "hastask" as const, arg: a!, want: w! })),
    ...[
      [two("dataDir", '{"version":1,"dataDir":"C:\\\\x y\\\\张三"}'), "1C:\\x y\\张三"],
      [two("dataDir", '{"a":{"dataDir":"inner"},"dataDir":"outer"}'), "1outer"],
      [two("dataDir", '{"note":"\\"dataDir\\": \\"fake\\" {","dataDir" : "real"}'), "1real"],
      [two("dataDir", '{"dataDir":"a\\u4e2d\\n\\/\\"x"}'), "1a中|000a/\"x"],
      [two("dataDir", '{"dataDir":5}'), "0"],
      [two("dataDir", '{"dataDir":"bad\\x"}'), "0"],
      [two("dataDir", '{"dataDir":"unterminated'), "0"],
      [two("dataDir", '{"dataDir":"\\u00"}'), "0"],
      [two("dataDir", '{"dataDir":"raw\ttab"}'), "0"],
      [two("dataDir", '{"other":"dataDir"}'), "0"],
      [two("channel", '\uFEFF{\r\n  "channel": "installer",\r\n  "list": ["channel", "zip"]\r\n}'), "1installer"],
      [two("channel", '[{"channel":"zip"}]'), "0"],
      [two("channel", '["channel","zip"]'), "0"],
    ].map(([a, w]) => ({ kind: "json" as const, arg: a!, want: w! })),
  ];
}

/**
 * ProbeWritable、TokenElevationKind 的用例（opendots.iss 的 DecideTarget、RefuseElevated 用它们，v1.0 补）。
 * 这两个不是纯函数，期望值照 wine 前缀写死：C:\windows\temp 写得进去；Z:\proc 是 Linux 的 /proc，建不了目录
 * （wine 不管 ACL，只能这样模拟写不进去的目录）；Q: 盘不存在；wine 9 里的进程都是 TokenElevationTypeFull（2）。
 * writable 的结果是 1 或 0 接着实际试的目录，探测目录没删干净的话再接 |leftover。
 */
function probeCases(): Case[] {
  return [
    ...[
      ["C:\\windows\\temp\\od-selftest-missing\\a\\OpenDots", "1C:\\windows\\temp"],
      ["C:\\windows\\temp\\", "1C:\\windows\\temp"],
      ["Z:\\proc\\od-selftest\\OpenDots", "0Z:\\proc"],
      ["Q:\\nope\\OpenDots", "1"],
    ].map(([a, w]) => ({ kind: "writable" as const, arg: a!, want: w! })),
    { kind: "elevation", arg: "", want: "2" },
  ];
}

export function cases(ps1: string): Case[] {
  const apps = [
    "C:\\Users\\张 三\\AppData\\Local\\Programs\\OpenDots",
    "C:\\it's [x]\\Open‘Dots’‚‛",
    "D:\\$a$&\\$'b`c\\",
  ];
  const list: Case[] = [
    ...["", "it's", "‘a’‚b‛", "C:\\Users\\张 三\\[x]*?", "''"].map((a) => ({ kind: "psquote" as const, arg: a, want: psQuote(a) })),
    ...["", "a", "ab", "abc", "中文", "😀x", "'\n|"].map((a) => ({ kind: "b64" as const, arg: a, want: Buffer.from(a, "utf16le").toString("base64") })),
    ...["a|4e2db|007c|0009", "|zzzzq", "abc|12", "|d83d|de00"].map((a) => ({ kind: "unesc" as const, arg: a, want: unesc(a) })),
    ...[
      ['"C:\\a b\\OpenDots.exe" --autostart', "C:\\a b\\OpenDots.exe"],
      ["  C:\\a\\OpenDots.exe --autostart", "C:\\a\\OpenDots.exe"],
      ["C:\\a b\\OpenDots.EXE --x", "C:\\a b\\OpenDots.EXE"],
      ["C:\\a.exe.bak\\b.exe x", "C:\\a.exe.bak\\b.exe"],
      ["C:\\no-exe arg", "C:\\no-exe"],
      ["C:\\tab\targ", "C:\\tab"],
      ['"unterminated', ""],
      ['\t"C:\\x.exe"', "C:\\x.exe"],
      ["", ""],
    ].map(([a, w]) => ({ kind: "runexe" as const, arg: a!, want: w! })),
    ...apps.map((a) => ({ kind: "scan" as const, arg: a, want: scanParams(ps1, a) })),
    ...pathAndJsonCases(),
    ...probeCases(),
  ];
  // 写死的期望值和 TS 版对一遍，免得两边一起错
  for (const c of list) if (c.kind === "runexe" && extractRunExe(c.arg) !== c.want) throw new Error(`scan-script.ts 的 extractRunExe(${JSON.stringify(c.arg)}) 不对`);
  return list;
}

function main(argv: string[]): number {
  const ps1 = readFileSync(PS1, "utf8");
  const list = cases(ps1);
  if (argv[0] === "write" && argv[1]) {
    writeFileSync(argv[1], list.map((c) => `${c.kind}\t${c.kind === "unesc" ? c.arg : esc(c.arg)}\n`).join(""));
    return 0;
  }
  if (argv[0] === "check" && argv[1] && argv[2]) {
    const got = readFileSync(argv[2], "utf8").split(/\r?\n/).filter((l) => l !== "");
    let bad = 0;
    if (got.length !== list.length) {
      console.log(`FAIL 结果行数 ${got.length}，应该是 ${list.length}`);
      bad++;
    }
    list.forEach((c, i) => {
      const line = got[i] ?? "";
      const tab = line.indexOf("\t");
      const kind = line.slice(0, tab);
      const value = line.slice(tab + 1);
      const ok = kind === c.kind && value === c.want;
      if (!ok) bad++;
      const show = (s: string) => (s.length > 80 ? `${s.slice(0, 40)}…（${s.length} 个字符）…${s.slice(-20)}` : JSON.stringify(s));
      console.log(`${ok ? "PASS" : "FAIL"} ${c.kind} ${JSON.stringify(c.arg)} → ${show(value)}${ok ? "" : `，应该是 ${show(c.want)}`}`);
    });
    console.log(bad === 0 ? `helpers 自测：${list.length} 条全对` : `helpers 自测：${bad} 条不对`);
    return bad === 0 ? 0 : 1;
  }
  if (argv[0] === "scan-log" && argv[1] && argv[2]) {
    // 安装日志里"列进程："那一行的 -EncodedCommand，解开应该正好是按这个目录拼的脚本
    const log = readFileSync(argv[1], "utf8");
    const m = /列进程：.* -EncodedCommand ([A-Za-z0-9+/=]+)/.exec(log);
    if (!m) {
      console.log(`FAIL ${argv[1]} 里没有"列进程："那一行`);
      return 1;
    }
    const want = scanParams(ps1, argv[2]).split(" ").at(-1)!;
    const ok = m[1] === want;
    const got = Buffer.from(m[1]!, "base64").toString("utf16le");
    const appLine = got.split("\n").find((l) => l.startsWith("$app = ")) ?? "（没有 $app 那一行）";
    console.log(`${ok ? "PASS" : "FAIL"} -EncodedCommand 解开 ${got.length} 个字符，${appLine}${ok ? "" : "，和 scan-script.ts 拼的不一样"}`);
    return ok ? 0 : 1;
  }
  console.error("用法：node selftest-cases.ts write <用例文件> | check <用例文件> <结果文件> | scan-log <安装日志> <安装目录>");
  return 2;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exitCode = main(process.argv.slice(2));
