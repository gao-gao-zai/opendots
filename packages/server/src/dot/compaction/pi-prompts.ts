// SPDX-License-Identifier: GPL-3.0-or-later
// 摘要用的提示词（m3-spec 7.5、7.13）。归 C 块（m3-spec 第 11 节）；第 0 步只定下常量名。
// C 块从 pi 1.5.2 的 compaction.ts、utils.ts 原样复制这三段，加上 OpenDots 的两处改写；
// 复制后文件头改成 `GPL-3.0-or-later AND MIT` 并注明出处（7.13，THIRD_PARTY_NOTICES.md 里有 pi 的许可证）。

/** 序列化办法的系统提示词（pi 的 SUMMARIZATION_SYSTEM_PROMPT，原样）。TODO(C 块)：复制原文。 */
export const SUMMARIZATION_SYSTEM_PROMPT = "";

/** 第一次压缩的摘要提示词（pi 的 SUMMARIZATION_PROMPT，原样）。TODO(C 块)：复制原文。 */
export const SUMMARIZATION_PROMPT = "";

/** 已有上一份摘要时的提示词（pi 的 UPDATE_SUMMARIZATION_PROMPT，原样）。TODO(C 块)：复制原文。 */
export const UPDATE_SUMMARIZATION_PROMPT = "";
