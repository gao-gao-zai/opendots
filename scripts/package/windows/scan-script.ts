// SPDX-License-Identifier: GPL-3.0-or-later
// opendots.iss 列进程那一段的 TS 版（m6-spec 7.2 第 2 步）：同一个算法写两遍，测试拿这边的结果对照 Inno 里跑出来的。
//   - embeddedScanScript：照 helpers.iss 的 ScanScriptTemplate（ISPP 编译时）的规则，去掉 scan-processes.ps1 里 # 开头的整行和空行
//   - psQuote：PowerShell 单引号字符串，' 和 U+2018～U+201B 都写两个（PowerShell 把这几个都当单引号）
//   - scanParams：给 powershell.exe 的参数，照 helpers.iss 的 ScanParams：-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass，
//     脚本整段转成 UTF-16LE 的 Base64 用 -EncodedCommand 给（不经命令行的引号转义，安装目录里有空格、引号也拆不开命令）
// 只给测试和 wine 冒烟（tests/smoke-wine.sh）用，不进安装包。

export const APP_PLACEHOLDER = "__OD_APP__";

/** PowerShell 认作单引号的字符：' 和 U+2018～U+201B。 */
const SINGLE_QUOTES = new Set(["'", "‘", "’", "‚", "‛"]);

export function psQuote(s: string): string {
  let out = "'";
  for (const c of s) out += SINGLE_QUOTES.has(c) ? c + c : c;
  return `${out}'`;
}

/** ISPP 嵌进 [Code] 的样子：每行原样，去掉 trim 后为空或以 # 开头的行，每行后面跟 \n。 */
export function embeddedScanScript(ps1: string): string {
  return ps1
    .split("\n")
    .filter((l) => {
      const t = l.trim();
      return t !== "" && !t.startsWith("#");
    })
    .map((l) => `${l}\n`)
    .join("");
}

export function scanScriptFor(ps1: string, app: string): string {
  const q = psQuote(app);
  return embeddedScanScript(ps1).replaceAll(APP_PLACEHOLDER, () => q);
}

export function scanParams(ps1: string, app: string): string {
  const b64 = Buffer.from(scanScriptFor(ps1, app), "utf16le").toString("base64");
  return `-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ${b64}`;
}

/** 照 helpers.iss 的 ExtractRunExe（也就是托盘 Autostart.ExtractExePath 的认法，不查是不是盘符开头的绝对路径）。 */
export function extractRunExe(v: string): string {
  const s = v.replace(/^[ \t]+/, "");
  if (s === "") return "";
  if (s.startsWith('"')) {
    const close = s.indexOf('"', 1);
    return close < 0 ? "" : s.slice(1, close);
  }
  for (let i = 0; i + 4 <= s.length; i++) {
    if (s.slice(i, i + 4).toLowerCase() === ".exe" && (i + 4 === s.length || s[i + 4] === " " || s[i + 4] === "\t")) return s.slice(0, i + 4);
  }
  const sp = s.search(/[ \t]/);
  return sp < 0 ? s : s.slice(0, sp);
}
