// SPDX-License-Identifier: GPL-3.0-or-later
// control/early.ts 的约束（m6-spec 4.5）：main.ts 第一个 import 它；它在运行时只引用 ../version.ts，version.ts 不引用任何模块。
// 这样带 --control-stdio 时，console 改走 stderr、发 hello 一定在 main.ts 顶层定数据目录（会打 console）之前。
// 只看源码里的 import，不跑 main.ts。`import type` 擦除后不留引用，不算。
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

function source(rel: string): string {
  return readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
}

/** 运行时的 import（含 import "x"、export ... from "x"、动态 import()），去掉 import type、export type。 */
function runtimeImports(src: string): string[] {
  const out: string[] = [];
  const stmt = /^\s*(import|export)\s+(?!type\s)([^;'"]*?\bfrom\s+)?["']([^"']+)["']/gm;
  for (const m of src.matchAll(stmt)) {
    if (m[1] === "export" && !m[2]) continue;
    out.push(m[3]!);
  }
  for (const m of src.matchAll(/\bimport\s*\(\s*["']([^"']+)["']/g)) out.push(m[1]!);
  return out;
}

describe("control/early.ts 最先跑（m6-spec 4.5）", () => {
  it("main.ts 的第一个 import 是 ./control/early.ts", () => {
    const first = /^\s*import\s[^;]*?["']([^"']+)["']/m.exec(source("../main.ts"));
    expect(first?.[1]).toBe("./control/early.ts");
  });

  it("early.ts 在运行时只引用 ../version.ts", () => {
    for (const spec of runtimeImports(source("./early.ts"))) expect(spec).toBe("../version.ts");
  });

  it("version.ts 不引用任何模块", () => {
    expect(runtimeImports(source("../version.ts"))).toEqual([]);
  });

  it("扫描本身认得出各种写法", () => {
    const src = [
      'import type { A } from "@opendots/contracts";',
      'import "./x.ts";',
      'import { b } from "./b.ts";',
      'export { c } from "./c.ts";',
      'export type { D } from "./d.ts";',
      "const e = await import('./e.ts');",
    ].join("\n");
    expect(runtimeImports(src)).toEqual(["./x.ts", "./b.ts", "./c.ts", "./e.ts"]);
  });
});
