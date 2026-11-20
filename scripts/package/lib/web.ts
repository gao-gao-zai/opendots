// SPDX-License-Identifier: GPL-3.0-or-later
// 构建网页（m6-spec 3.2 第 4 步；m6-checks F4）：编程调用 vite 的 build()，配置文件就用产品的 packages/web/vite.config.ts，
// 只覆盖输出目录和 build.license（产品配置不改）。build.license 写成 JSON，读完删掉 .vite/，app/web/ 里不留它
// （不然静态服务会把 /.vite/license.json 原样给出去，F2 第 7 条）。
import { existsSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseWebLicenses, type WebLicense } from "./licenses.ts";

const LICENSE_FILE = ".vite/license.json";

export async function buildWeb(repo: string, outDir: string): Promise<WebLicense[]> {
  const webRoot = join(repo, "packages", "web");
  const viteEntry = join(webRoot, "node_modules", "vite", "dist", "node", "index.js");
  if (!existsSync(viteEntry)) throw new Error(`找不到 vite：${viteEntry}（先 pnpm install）`);
  const vite = (await import(pathToFileURL(viteEntry).href)) as { build(config: Record<string, unknown>): Promise<unknown> };
  await vite.build({
    root: webRoot,
    configFile: join(webRoot, "vite.config.ts"),
    logLevel: "warn",
    build: { outDir, emptyOutDir: true, license: { fileName: LICENSE_FILE } },
  });
  const licensePath = join(outDir, LICENSE_FILE);
  if (!existsSync(licensePath)) throw new Error(`vite 没有写出 ${licensePath}`);
  const licenses = parseWebLicenses(JSON.parse(readFileSync(licensePath, "utf8")));
  await rm(join(outDir, ".vite"), { recursive: true, force: true });
  if (existsSync(join(outDir, ".vite"))) throw new Error(`删不掉 ${join(outDir, ".vite")}`);
  if (!existsSync(join(outDir, "index.html"))) throw new Error(`网页没有 index.html：${outDir}`);
  return licenses;
}
