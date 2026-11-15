// SPDX-License-Identifier: GPL-3.0-or-later
// 命令行的拼接和拆分：记进 processes.command_line（POSIX 风格），以及 Windows 上交给 CreateProcessW 的命令行。

const POSIX_SAFE = /^[A-Za-z0-9_\-+=.,/:@%^]+$/;

/** POSIX shell 的引号写法：不需要时原样，否则用单引号。 */
export function posixQuote(arg: string): string {
  if (POSIX_SAFE.test(arg)) return arg;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

export function posixJoin(argv: readonly string[]): string {
  return argv.map(posixQuote).join(" ");
}

/** 拆分 posixJoin 的结果（也认双引号和反斜杠转义，但不做变量展开）。 */
export function posixSplit(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let has = false;
  let i = 0;
  while (i < line.length) {
    const ch = line[i]!;
    if (ch === " " || ch === "\t" || ch === "\n") {
      if (has) out.push(cur);
      cur = "";
      has = false;
      i++;
      continue;
    }
    has = true;
    if (ch === "'") {
      const end = line.indexOf("'", i + 1);
      if (end < 0) throw new Error("命令行里的单引号没有闭合");
      cur += line.slice(i + 1, end);
      i = end + 1;
    } else if (ch === '"') {
      i++;
      while (i < line.length && line[i] !== '"') {
        if (line[i] === "\\" && i + 1 < line.length && '"\\$`'.includes(line[i + 1]!)) i++;
        cur += line[i]!;
        i++;
      }
      if (i >= line.length) throw new Error("命令行里的双引号没有闭合");
      i++;
    } else if (ch === "\\" && i + 1 < line.length) {
      cur += line[i + 1]!;
      i += 2;
    } else {
      cur += ch;
      i++;
    }
  }
  if (has) out.push(cur);
  return out;
}

/**
 * Windows 上一个参数的引号写法，和 CommandLineToArgvW、MSVCRT 的拆分规则对应：
 * 引号前的反斜杠加倍再转义引号，结尾的反斜杠加倍。
 */
export function windowsQuoteArg(arg: string): string {
  if (arg.length > 0 && !/[ \t\n\v"]/.test(arg)) return arg;
  let out = '"';
  let backslashes = 0;
  for (const ch of arg) {
    if (ch === "\\") {
      backslashes++;
      continue;
    }
    if (ch === '"') out += "\\".repeat(backslashes * 2 + 1) + '"';
    else out += "\\".repeat(backslashes) + ch;
    backslashes = 0;
  }
  out += "\\".repeat(backslashes * 2) + '"';
  return out;
}

/** 程序名的拆分规则不同（不处理反斜杠），路径里也不会有引号。 */
export function windowsQuoteProgram(program: string): string {
  if (program.includes('"')) throw new Error(`程序路径里不能有引号：${program}`);
  return /[ \t]/.test(program) || program.length === 0 ? `"${program}"` : program;
}

/** 拼出 CreateProcessW 的命令行。 */
export function windowsJoin(argv: readonly string[]): string {
  const [program, ...args] = argv;
  if (program === undefined) throw new Error("命令行为空");
  return [windowsQuoteProgram(program), ...args.map(windowsQuoteArg)].join(" ");
}

/** 按 CommandLineToArgvW 的规则拆分（测试和核对用）。 */
export function windowsSplit(line: string): string[] {
  const out: string[] = [];
  let i = 0;
  // 程序名：引号开头到下一个引号为止，否则到空白为止。
  let program = "";
  if (line[0] === '"') {
    const end = line.indexOf('"', 1);
    program = end < 0 ? line.slice(1) : line.slice(1, end);
    i = end < 0 ? line.length : end + 1;
  } else {
    while (i < line.length && line[i] !== " " && line[i] !== "\t") program += line[i++]!;
  }
  out.push(program);
  for (;;) {
    while (i < line.length && (line[i] === " " || line[i] === "\t")) i++;
    if (i >= line.length) break;
    let cur = "";
    let inQuote = false;
    while (i < line.length) {
      let backslashes = 0;
      while (line[i] === "\\") {
        backslashes++;
        i++;
      }
      if (line[i] === '"') {
        cur += "\\".repeat(Math.floor(backslashes / 2));
        if (backslashes % 2 === 1) {
          cur += '"';
          i++;
          continue;
        }
        inQuote = !inQuote;
        i++;
        continue;
      }
      cur += "\\".repeat(backslashes);
      if (i >= line.length) break;
      const ch = line[i]!;
      if (!inQuote && (ch === " " || ch === "\t")) break;
      cur += ch;
      i++;
    }
    out.push(cur);
  }
  return out;
}
