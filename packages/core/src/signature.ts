// SPDX-License-Identifier: GPL-3.0-or-later
// 错误签名和命令指纹（m2-spec 5.4）：同一个错误反复出现、同一条命令连跑、停滞检测的"一直报同一个错"都用它比较。
// 纯函数，不依赖 Node API。

/** 签名里规范化后的消息最多多少字（m2-spec 5.4）。 */
export const SIGNATURE_MAX_CHARS = 200;

/** 绝对路径：前面是行首、空白或引号括号之类，Unix 的 `/…` 或 Windows 的 `c:\…`（已经转成小写）。 */
const ABS_PATH_RE = /(^|[\s'"`(=[<,])((?:[a-z]:)?[\\/][^\s'"`)\]>,:;]+)/g;
/** 整个词都是十六进制字符、而且带数字的（提交号、地址、编号），可以带 0x。 */
const HEX_WORD_RE = /\b(?:0x)?[0-9a-f]*\d[0-9a-f]*\b/g;

function baseName(path: string): string {
  const parts = path.split(/[\\/]/).filter((p) => p !== "");
  return parts.length > 0 ? parts[parts.length - 1]! : path;
}

/**
 * 规范化错误消息（m2-spec 5.4）：取第一行（跳过开头的空行），转小写，绝对路径只留文件名，
 * 十六进制串和数字换成 `#`，连续空白并成一个，截到 200 字。
 */
export function normalizeErrorMessage(text: string): string {
  const first = (text.split(/\r?\n/).find((l) => l.trim() !== "") ?? "").trim().toLowerCase();
  const noPaths = first.replace(ABS_PATH_RE, (_m, pre: string, path: string) => `${pre}${baseName(path)}`);
  const s = noPaths.replace(HEX_WORD_RE, "#").replace(/\d+/g, "#").replace(/\s+/g, " ");
  return s.slice(0, SIGNATURE_MAX_CHARS);
}

/** `<种类>:<规范化后的消息>`。错误条目和失败的轮次用同一个种类 `error`：Codex 一次失败会先发错误通知、再报这一轮失败，两者要能认成同一个错。 */
export function errorSignature(kind: string, message: string): string {
  return `${kind}:${normalizeErrorMessage(message)}`;
}

/** 项目检查失败：`check:<命令名>:<退出码>`；超时之类没有退出码的写状态（m2-spec 5.4）。 */
export function checkSignature(name: string, exitCode: number | null, status: string): string {
  return `check:${name.trim().slice(0, SIGNATURE_MAX_CHARS)}:${exitCode ?? status}`;
}

/** FNV-1a（32 位）。 */
function fnv1a(text: string, seed: number): number {
  let h = seed >>> 0;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** 字符串的短指纹（16 个十六进制字符）：两个不同起点的 FNV-1a 拼起来，存进快照时不用存整条命令。 */
export function shortHash(text: string): string {
  const a = fnv1a(text, 0x811c9dc5).toString(16).padStart(8, "0");
  const b = fnv1a(text, 0x01234567).toString(16).padStart(8, "0");
  return `${a}${b}`;
}

/** 同一条命令（命令行加目录，m2-spec 5.4）的指纹。 */
export function commandHash(command: string, cwd: string | null): string {
  return shortHash(`${cwd ?? ""}\n${command.trim()}`);
}
