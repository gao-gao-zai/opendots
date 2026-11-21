// SPDX-License-Identifier: GPL-3.0-or-later
// 验证 5（顺带）：能否不启动 pi-coding-agent 的 TUI / 会话管理，只 import 压缩相关函数来用。
// 用 pi-ai 自带的 faux provider 生成"摘要"，不调用真实模型。
const tImport = performance.now();
const before = new Set(Object.keys((globalThis as any).process?.moduleLoadList ?? {}));
const ca = await import("@earendil-works/pi-coding-agent");
const importMs = Math.round(performance.now() - tImport);
import { createModels, fauxProvider, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { check, finish } from "./lib.ts";
import { createRequire } from "node:module";

console.log(`import "@earendil-works/pi-coding-agent" 用时 ${importMs}ms；导出名 ${Object.keys(ca).length} 个`);
const want = ["compact", "prepareCompaction", "generateSummary", "shouldCompact", "estimateTokens", "findCutPoint", "serializeConversation", "DEFAULT_COMPACTION_SETTINGS", "calculateContextTokens"];
for (const n of want) console.log(`  ${n}: ${typeof (ca as any)[n]}`);
console.log("  DEFAULT_COMPACTION_SETTINGS =", JSON.stringify((ca as any).DEFAULT_COMPACTION_SETTINGS));

// 深路径 import 被 package.json exports 挡住？
let deepErr = "";
try { await import("@earendil-works/pi-coding-agent/dist/core/compaction/index.js" as string); } catch (e: any) { deepErr = e.code ?? e.message; }
console.log(`  深路径 import .../dist/core/compaction/index.js -> ${deepErr || "成功"}`);

// 是否把 TUI 包也加载了（看 ESM 缓存不方便，改看 require.cache 无效；用 import.meta.resolve 只能看可解析性）
const req = createRequire(import.meta.url);
console.log("  pi-tui 可解析:", !!import.meta.resolve("@earendil-works/pi-tui"));

// 1) 纯函数：估算 token、判断是否该压缩
const msgs: any[] = [];
for (let i = 0; i < 40; i++) {
  msgs.push({ role: "user", content: `第 ${i} 轮：` + "用户说了很多话。".repeat(50), timestamp: Date.now() });
  msgs.push(fauxAssistantMessage("好的，" + "这是比较长的回答。".repeat(50)));
}
const tokens = msgs.reduce((s, m) => s + ca.estimateTokens(m), 0);
console.log(`\n估算 80 条消息共 ${tokens} token；shouldCompact(窗口 20000) = ${ca.shouldCompact(tokens, 20000, ca.DEFAULT_COMPACTION_SETTINGS)}`);

// 2) prepareCompaction 不从包根导出（ERR: undefined），改用导出的 findCutPoint + 手工组装 CompactionPreparation。
//    findCutPoint 需要 SessionEntry[]（会话树条目），这里自己拼最小的 message 条目，不用 SessionManager。
console.log(`prepareCompaction 从包根导出: ${typeof (ca as any).prepareCompaction}`);
const entries = msgs.map((m, i) => ({ type: "message", id: `e${i}`, parentId: i ? `e${i - 1}` : null, timestamp: new Date().toISOString(), message: m }));
const cut = ca.findCutPoint(entries as any, 0, entries.length, 3000);
const prep = {
  firstKeptEntryId: entries[cut.firstKeptEntryIndex].id,
  messagesToSummarize: msgs.slice(0, cut.isSplitTurn ? cut.turnStartIndex : cut.firstKeptEntryIndex),
  turnPrefixMessages: cut.isSplitTurn ? msgs.slice(cut.turnStartIndex, cut.firstKeptEntryIndex) : [],
  isSplitTurn: cut.isSplitTurn,
  tokensBefore: tokens,
  fileOps: { read: new Set<string>(), written: new Set<string>(), edited: new Set<string>() },
  settings: { enabled: true, reserveTokens: 4000, keepRecentTokens: 3000 },
};
console.log(`findCutPoint：firstKeptEntryIndex=${cut.firstKeptEntryIndex} isSplitTurn=${cut.isSplitTurn}；要摘要 ${prep.messagesToSummarize.length} 条，保留 ${msgs.length - cut.firstKeptEntryIndex} 条`);

// 3) compact()：用 faux 模型当摘要模型，传 streamFn
const faux = fauxProvider();
const models = createModels();
models.setProvider(faux.provider);
let seenPrompt = "";
faux.setResponses([
  (ctx: any) => {
    seenPrompt = JSON.stringify(ctx.messages).slice(0, 300);
    return fauxAssistantMessage("## Goal\n测试\n## Progress\n已完成 40 轮\n## Next Steps\n继续");
  },
]);
const result = await ca.compact(prep as any, faux.getModel(), "fake-key", undefined, undefined, undefined, undefined, models.streamSimple.bind(models) as any);
console.log(`compact() 返回 summary 前 80 字："${result.summary.slice(0, 80).replace(/\n/g, "⏎")}" firstKeptEntryId=${result.firstKeptEntryId}`);
console.log(`摘要请求开头：${seenPrompt.slice(0, 200)}`);

console.log("\n检查：");
check(want.filter((n) => n !== "prepareCompaction").every((n) => (ca as any)[n] !== undefined), "compact/generateSummary/shouldCompact/estimateTokens/findCutPoint 等从包根导出");
check(typeof (ca as any).prepareCompaction !== "function", "prepareCompaction 没有从包根导出（只能自己组装 preparation 或照抄源码）");
check(prep.messagesToSummarize.length > 0 && cut.firstKeptEntryIndex > 0, "findCutPoint 能用手拼的 SessionEntry[] 工作，不需要 SessionManager 实例/会话文件");
check(result.summary.includes("Goal"), "compact() 接受自定义 streamFn，用假模型跑通");
finish();
void before; void req;
