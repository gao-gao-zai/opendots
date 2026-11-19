// SPDX-License-Identifier: GPL-3.0-or-later
// 核对脚本的小工具。
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Note } from "./app-server.ts";

export function writeJson(path: string, v: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(v, null, 1));
}

export function completedItemsOf(notes: Note[], type?: string): Record<string, unknown>[] {
  return notes
    .filter((n) => n.method === "item/completed")
    .map((n) => n.params.item as Record<string, unknown>)
    .filter((i) => !type || i.type === type);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** 目录下所有普通文件（不跟符号链接）。 */
export function walkFiles(dir: string): string[] {
  const out: string[] = [];
  const visit = (d: string) => {
    let names: string[];
    try {
      names = readdirSync(d);
    } catch {
      return;
    }
    for (const n of names) {
      const p = join(d, n);
      let st;
      try {
        st = statSync(p, { throwIfNoEntry: false });
      } catch {
        continue;
      }
      if (!st) continue;
      if (st.isDirectory()) visit(p);
      else if (st.isFile()) out.push(p);
    }
  };
  visit(dir);
  return out;
}

/** 目录下哪些文件含有这段文字（按字节找，也找 SQLite 之类的二进制文件）。 */
export function filesContaining(dir: string, needle: string): string[] {
  const n = Buffer.from(needle, "utf8");
  return walkFiles(dir).filter((f) => {
    try {
      return readFileSync(f).includes(n);
    } catch {
      return false;
    }
  });
}

/** 一段通知时间线（给报告用）：毫秒、方法、简要。 */
export function timeline(notes: Note[], t0 = 0): string[] {
  return notes.map((n) => {
    const p = n.params as Record<string, unknown>;
    const item = p.item as { type?: string; status?: string } | undefined;
    const turn = p.turn as { status?: string } | undefined;
    const extra = item ? `${item.type}${item.status ? `/${item.status}` : ""}` : turn?.status ? `status=${turn.status}` : "";
    return `${String(n.at - t0).padStart(6)} ${n.method} ${extra}`.trimEnd();
  });
}
