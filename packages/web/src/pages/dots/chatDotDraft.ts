// SPDX-License-Identifier: GPL-3.0-or-later
import { dotNameProblem } from "../../lib/dotName.ts";

export type ChatDotDraft = { name: string; charter: string };

// This recognizes a small, explicit request grammar. It supplies editable text
// only: callers still open DotForm, and only that form may submit dot.create.
const createDot = /^(?:(?:请|麻烦)(?:你)?\s*)?(?:(?:帮我|给我|为我|替我)\s*)?(?:新建|创建|建立|添加|建)\s*(?:一个|个)?\s*(?:专业\s*)?dot(?![a-z0-9_])\s*(.*)$/iu;
const purpose = /^(?:专门|主要)?(?:用于|用来|负责)\s*(.+)$/u;
const named = /^(?:命名为|取名为|名字叫|叫作|叫)\s*([^，,]+?)(?:\s*[，,]\s*((?:专门|主要)?(?:用于|用来|负责).+))?$/u;

export function chatDotDraft(raw: string): ChatDotDraft | null {
  const text = raw.trim();
  if (!text || text.length > 1500) return null;
  // Questions, quotations, restrictions and extra operations need the ordinary
  // conversation path. Never extract a creation command from their contents.
  if (/[\r\n?？;；`"'“”‘’「」『』<>]/u.test(text) ||
      /怎么|如何|为什么|是否|能否|可否|可以吗|能不能|可不可以|要不要|不要|不用|不必|不能|不得|禁止|暂不|先不|先别|不创建|不新建|不建/u.test(text) ||
      /(?:吗|么|呢)[。！!\s]*$/u.test(text) ||
      /然后|接着|随后|同时|并且|顺便|另外|接下来|(?:并|再|以及|和|及)(?:立即|自动|帮我)?(?:启动|运行|执行|部署|发布|删除|安装|发送|创建|新建|授权)/u.test(text)) return null;
  const match = createDot.exec(text);
  if (!match) return null;
  let rest = match[1]!.replace(/^[，,]\s*/u, "").replace(/[。！!]+$/u, "").trim();
  if (!rest) return { name: "", charter: "" };

  let name = "";
  const nameMatch = named.exec(rest);
  if (nameMatch) {
    name = nameMatch[1]!.trim();
    // A missing comma must not turn a purpose or another sentence into a name.
    if (dotNameProblem(name) || /[。！!：:]|用于|用来|负责/u.test(name)) return null;
    rest = nameMatch[2] ?? "";
  }
  if (!rest) return { name, charter: "" };
  const purposeMatch = purpose.exec(rest);
  if (!purposeMatch) return null;
  const charter = purposeMatch[1]!.trim();
  // Keep this initial grammar to one purpose clause; additional instructions
  // and explicit authority settings must not be swallowed into the charter.
  if (!charter || /[，,。！!：:]|权限|授权|预算|密钥|凭据|full_access|workspace_write|read_only/iu.test(charter)) return null;
  if (!name) {
    const development = /^开发\s*([a-z0-9][a-z0-9._-]*)(?:\s*项目)?$/iu.exec(charter);
    if (development) name = `${development[1]} 开发`;
  }
  return { name: name && !dotNameProblem(name) ? name : "", charter };
}
