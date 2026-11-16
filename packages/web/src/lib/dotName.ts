// SPDX-License-Identifier: GPL-3.0-or-later
// Dot 的名字（dot.create、dot.update、dot.propose）：和 core 的 checkDotName（handlers/dot.ts）同样的规则、同样的话，
// 网页上当场提示，不用等服务端拒绝。名字原样拼进每个 Dot 的系统提示词，带换行就能冒充平台写的角色行，太长会撑大提示词。
// 网页只从 contracts 引类型，上限在这里另写一份，测试（lib/dotName.test.ts）和 core 的核对。

/** 名字的字数上限（core 的 DOT_NAME_MAX_CHARS）。字数按 UTF-16 码元算，和服务端的 length、输入框的 maxLength 一样。 */
export const DOT_NAME_MAX_CHARS = 100;

/** C0、DEL、C1 控制字符和 Unicode 的行分隔符、段分隔符（和 core 的 hasControlChar 一样）。 */
function hasControlChar(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c <= 0x1f || (c >= 0x7f && c <= 0x9f) || c === 0x2028 || c === 0x2029) return true;
  }
  return false;
}

/** 名字有什么问题（按去掉首尾空白后的名字核对，服务端也是先去掉首尾空白）；没问题返回 null。 */
export function dotNameProblem(raw: string): string | null {
  const name = raw.trim();
  if (!name) return "请填写名字";
  if (hasControlChar(name)) return "Dot 的名字不能有换行或控制字符";
  if (name.length > DOT_NAME_MAX_CHARS) return `Dot 的名字不能超过 ${DOT_NAME_MAX_CHARS} 字（现在 ${name.length} 字）`;
  return null;
}
