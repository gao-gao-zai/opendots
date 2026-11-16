# 第三方声明（Third-party notices）

OpenDots 整体按 GPL-3.0-or-later 发布。下面这些第三方代码以各自的许可证并入，这里列出出处、用途和许可证全文。

## pi-coding-agent 1.5.2

- 出处：https://github.com/earendil-works/pi
- 用途：`packages/server/src/dot/compaction/` 里压缩用的代码（摘要提示词、对话序列化、切点、摘要请求）改编自它（m3-spec 7.13）。改编过的文件开头写 `SPDX-License-Identifier: GPL-3.0-or-later AND MIT`，并注明原文件和改了什么。
- 改编过的文件（npm 包 `@earendil-works/pi-coding-agent@1.5.2` 里的原文件）：
  - `pi-prompts.ts`：`dist/core/compaction/compaction.js` 的 `SUMMARIZATION_PROMPT`、`UPDATE_SUMMARIZATION_INSTRUCTIONS`、`UPDATE_SUMMARIZATION_PROMPT`，`dist/core/compaction/utils.js` 的 `SUMMARIZATION_SYSTEM_PROMPT`（原样）
  - `serialize.ts`：`dist/core/compaction/utils.js` 的 `serializeConversation`、`truncateForSummary`，`dist/core/tools/truncate.js` 的 `sliceHead`
  - `summarize-serialized.ts`：`dist/core/compaction/compaction.js` 的 `generateSummaryWithUsage`、`completeSummarization`、`getSummarizationFailure`
  - `cut-point.ts`：`dist/core/compaction/compaction.js` 的 `findCutPoint`、`isCutPointMessage` 的算法（按 OpenDots 的消息结构重写）
- 1.5.2 的 npm 包里没有 LICENSE 文件；许可证全文和版权行照 pi 源码仓库根目录的 LICENSE（m3-spec 第 12 节第 3 项）。
- 许可证：MIT

```
MIT License

Copyright (c) 2025 Mario Zechner

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
