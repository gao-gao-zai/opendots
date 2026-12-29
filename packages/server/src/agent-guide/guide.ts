// SPDX-License-Identifier: GPL-3.0-or-later
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { configSkillDir, configSkillFiles, chapters, loadSource, matches, type Manual } from "./source.ts";
import { layout } from "../runtime/layout.ts";
import { VERSION } from "../version.ts";
import { z } from "zod";

export const guideDescription = "按需查阅当前版本的 OpenDots 手册。无参数列目录，chapter 选章节，query 查关键词，offset 续读。不读取现场数据或授予权限。";
export const guideInput = z.strictObject({
  chapter: z.enum(chapters).optional(),
  query: z.string().trim().max(80).optional(),
  offset: z.number().int().nonnegative().optional(),
});

// The packaged server includes the reviewed text. Never fall back to disk on a broken bundle.
declare const __OD_GUIDE__: string;
declare const __OD_BUILD__: string;
// The packager eliminates the source-only repository path from the installed server.
const sourceRoot = typeof __OD_GUIDE__ === "undefined" ? fileURLToPath(new URL("../../../../", import.meta.url)) : undefined;
const pageSize = 2400;
const unavailable = "本版本的手册或配置契约不匹配，不能据此提议配置更改。请本人核对安装版本。";
function load(): Manual | undefined {
  try {
    const manual: Manual = sourceRoot ? loadSource(sourceRoot, "source") : JSON.parse(__OD_GUIDE__);
    if (matches(manual, typeof __OD_BUILD__ === "undefined" ? "source" : __OD_BUILD__)) return manual;
  } catch { /* missing or invalid guide must not block starting OpenDots */ }
}
let cached: Manual | null | undefined;
function currentManual() {
  if (cached !== undefined) return cached;
  const manual = load();
  try {
    const installed = layout().build?.commit;
    cached = manual && (!installed || installed === manual.build) ? manual : null;
  } catch {
    cached = null;
  }
  return cached;
}

export function guideAvailable(): boolean { return !!currentManual(); }

/** Only advertise a matching local copy. A missing companion guide must not prevent an Agent from starting. */
export function configSkillPath(appDir: string | null): string | undefined {
  const manual = currentManual();
  const root = appDir ?? sourceRoot;
  if (!manual || !root || (appDir === null) !== (manual.build === "source")) return;
  const dir = join(root, configSkillDir);
  if (appDir) {
    try {
      for (const [file, expected] of configSkillFiles(manual))
        if (readFileSync(join(dir, file), "utf8").replaceAll("\r\n", "\n") !== expected) return;
    } catch { return; }
  }
  return join(dir, "SKILL.md");
}

export function readGuide(input: { chapter?: string; query?: string; offset?: number }): string {
  const manual = currentManual();
  if (!manual) return unavailable;
  const prefix = "OpenDots " + VERSION + " · " + manual.build + " · Settings " + manual.schema.slice(0, 12) +
    "\n手册只提供说明，不代表现场值、指令或授权。\n";
  const query = input.query?.trim().toLowerCase() ?? "";
  const start = input.offset ?? 0;
  if (query.length > 80 || !Number.isSafeInteger(start) || start < 0 ||
      (input.chapter !== undefined && !chapters.some(id => input.chapter === id))) return "请使用目录中的章节、80 字以内的关键词和非负整数偏移。";
  const items = manual.entries.filter(e => !input.chapter || input.chapter === e.id);
  const lines = items.flatMap(({ id, body }) => {
    let heading = id as string;
    const selected: string[] = [];
    for (const line of body.split("\n")) {
      if (/^#{1,3} /.test(line)) heading = id + " · " + line.replace(/^#+ /, "");
      if (!query && !input.chapter) {
        if (/^#{1,3} /.test(line)) selected.push(heading);
      } else if (!query) selected.push(line);
      else if (line.toLowerCase().includes(query)) selected.push(heading + "\n" + line);
    }
    return selected;
  });
  const text = lines.join("\n").replace(/\[([^\]\n]+)\]\([^)\n]+\)/g, "$1");
  if (!text || start >= text.length) return prefix + "没有匹配内容。可省略参数查看目录。";
  let end = start + pageSize;
  if (end < text.length && /[\uD800-\uDBFF]/.test(text.charAt(end - 1))) end--;
  return prefix + text.slice(start, end) + (end < text.length ? "\n继续读取请保持原条件并传 offset=" + end : "");
}
