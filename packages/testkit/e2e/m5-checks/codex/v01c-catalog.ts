// SPDX-License-Identifier: GPL-3.0-or-later
// V1 的补充（V1C）：改模型目录（model_catalog_json）这条路能不能长期用。
// - `codex debug models --bundled` 能不能直接拿到内置目录（不用从程序里抠）；不带 --bundled（要刷新）离线时怎样；
// - 用它生成的目录下发后，各模型只剩什么工具，内置提示词（请求的 instructions）变没变；
// - 目录条目最少要哪些字段（逐个补，直到 thread/start 不报缺字段）。
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { CODEX_BIN, codexEnv } from "./app-server.ts";
import { openEnv } from "./env.ts";
import { inputOf, itemText } from "./fake-responses.ts";
import { nonDotTools, toolSnapshot } from "./tool-snapshot.ts";
import { dotParams } from "./v03-v10-turns.ts";
import { bundledCatalog, dotCatalog } from "./v01-tools.ts";

type Catalog = { models: Record<string, unknown>[] };

/** 内置提示词：请求的 instructions；0.169.0 对自定义提供方（responses-lite）放在 input 里第一条 developer 消息。 */
function instructionsOf(body: unknown): string {
  const v = (body as { instructions?: unknown } | null)?.instructions;
  if (typeof v === "string" && v) return v;
  const first = inputOf(body).find((i) => i.type === "message" && (i.role === "developer" || i.role === "system"));
  return first ? itemText(first) : "";
}

export async function checkV1Catalog(): Promise<unknown> {
  const env = await openEnv("v01c-catalog");
  try {
    const out: Record<string, unknown> = {};
    const run = (args: string[]) => spawnSync(CODEX_BIN, args, { env: codexEnv(env.h), cwd: env.h.home, encoding: "utf8", timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
    const dm = run(["debug", "models", "--bundled"]);
    let fromDebug: Catalog | null = null;
    try {
      fromDebug = JSON.parse(dm.stdout) as Catalog;
    } catch {
      /* 留空 */
    }
    const fromBinary = bundledCatalog();
    out.debugModelsBundled = {
      status: dm.status,
      models: fromDebug?.models.map((m) => m.slug) ?? null,
      sameAsEmbeddedJson: !!fromDebug && !!fromBinary && JSON.stringify(fromDebug) === JSON.stringify(fromBinary),
      stderrTail: dm.stderr.replace(/WARNING: proceeding[^\n]*\n?/g, "").slice(-300),
    };
    const dm2 = run(["debug", "models"]);
    let refreshed: Catalog | null = null;
    try {
      refreshed = JSON.parse(dm2.stdout) as Catalog;
    } catch {
      /* 留空 */
    }
    out.debugModelsRefreshOffline = { status: dm2.status, models: refreshed?.models.map((m) => m.slug) ?? null, sameAsBundled: !!refreshed && JSON.stringify(refreshed) === JSON.stringify(fromDebug), stderrTail: dm2.stderr.replace(/WARNING: proceeding[^\n]*\n?/g, "").slice(-300) };
    if (!fromDebug) return out;
    // 用 debug models 的输出生成目录。
    const catPath = join(env.root, "dot-catalog-from-debug.json");
    writeFileSync(catPath, JSON.stringify(dotCatalog(fromDebug)));
    const rows: Record<string, unknown> = {};
    for (const model of ["gpt-6-luna", "gpt-6.1-sol", "gpt-5.6-luna", "gpt-5.5"]) {
      const plain = await toolSnapshot(env.s, env.fake, dotParams(env, { model }));
      const over = await toolSnapshot(env.s, env.fake, dotParams(env, { model, extraConfig: { model_catalog_json: catPath } }));
      const ip = instructionsOf(plain.request?.body);
      const io = instructionsOf(over.request?.body);
      rows[model] = {
        nonDotWithout: nonDotTools(plain),
        nonDotWithCatalog: nonDotTools(over),
        dotToolsWithCatalog: over.tools.filter((t) => t.startsWith("mcp__opendots_dot/")),
        instructionsSame: ip === io,
        instructionsLen: [ip.length, io.length],
        warnings: over.warnings,
      };
    }
    out.withDebugCatalog = rows;
    // 目录里只放一个模型，线程用别的模型：走兜底？
    const onePath = join(env.root, "dot-catalog-one.json");
    writeFileSync(onePath, JSON.stringify(dotCatalog({ models: fromDebug.models.filter((m) => m.slug === "gpt-6-luna") })));
    const other = await toolSnapshot(env.s, env.fake, dotParams(env, { model: "gpt-5.5", extraConfig: { model_catalog_json: onePath } }));
    out.modelMissingFromOverride = { ok: other.ok, nonDot: nonDotTools(other), warnings: other.warnings, error: other.error?.message ?? null };
    // 最少要哪些字段。
    const full = fromDebug.models.find((m) => m.slug === "gpt-6-luna")!;
    const fields = ["slug"];
    const attempts: { fields: number; error: string | null }[] = [];
    let last: Awaited<ReturnType<typeof toolSnapshot>> | null = null;
    for (let i = 0; i < 60; i++) {
      const entry: Record<string, unknown> = {};
      for (const f of fields) entry[f] = full[f];
      if ("shell_type" in entry) entry.shell_type = "disabled";
      if ("experimental_supported_tools" in entry) entry.experimental_supported_tools = [];
      if ("supports_search_tool" in entry) entry.supports_search_tool = false;
      const p = join(env.root, `dot-catalog-min-${i}.json`);
      writeFileSync(p, JSON.stringify({ models: [entry] }));
      last = await toolSnapshot(env.s, env.fake, dotParams(env, { model: "gpt-6-luna", extraConfig: { model_catalog_json: p } }));
      const err = last.error?.message ?? null;
      attempts.push({ fields: fields.length, error: err ? err.slice(0, 400) : null });
      const m = err ? /missing field `([^`]+)`/.exec(err) : null;
      // "missing both `base_instructions` and `model_messages`"：补目录里有的那个。
      const both = err ? /missing both `([^`]+)` and `([^`]+)`/.exec(err) : null;
      const next = m?.[1] ?? (both ? [both[2]!, both[1]!].find((f) => f in full) : undefined);
      if (!next) break;
      if (fields.includes(next) || !(next in full)) break;
      fields.push(next);
    }
    out.minimalEntry = {
      requiredFields: fields,
      attempts,
      ok: last?.ok ?? false,
      nonDot: last ? nonDotTools(last) : [],
      dotTools: last?.tools.filter((t) => t.startsWith("mcp__opendots_dot/")) ?? [],
      instructionsLen: instructionsOf(last?.request?.body).length,
      instructionsHead: instructionsOf(last?.request?.body).slice(0, 120),
      warnings: last?.warnings ?? [],
    };
    return out;
  } finally {
    await env.close();
  }
}
