// SPDX-License-Identifier: GPL-3.0-or-later
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { isBuiltin } from "node:module";
import { readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type BundleManifest, readManifest } from "../../../scripts/package/lib/manifest.ts";
import { type Finding, formatFindings, scanBundle } from "../../../scripts/package/lib/scan.ts";
import { externalImports } from "../../remote-helper/scripts/build-lib.ts";

const repo = fileURLToPath(new URL("../../../", import.meta.url)).replace(/[\\/]$/, "");
const repoSlash = repo.replaceAll("\\", "/");
const pkg = join(repo, "packages", "builtin-toolhost");
export const ARTIFACT = "builtin-toolhost.mjs";
export const DEFAULT_OUT = join(pkg, "dist");
// 只复用进程生命周期实现，不把平台、模型供应商或凭据代码带进工具宿主。
export function toolHostForeignFindings(manifest: BundleManifest, code: string, repoRoot = repoSlash): Finding[] {
  const serverFiles = new Set(["api", "backend", "pgroup", "proctable", "quote", "windows", "odjob-source"].map((name) => `${repoRoot}/packages/server/src/process/${name}.ts`));
  const findings: Finding[] = [];
  for (const source of manifest.sources) {
    // The sole bundled third-party runtime dependency is the fixed gitignore parser.
    const ignoreSource = source !== null && source.startsWith(`${repoRoot}/node_modules/`) && /^\/(?:\.pnpm\/ignore@5\.3\.2\/node_modules\/)?ignore\/(?:index|legacy)\.js$/.test(source.slice(`${repoRoot}/node_modules`.length));
    if (source !== null && !source.startsWith(`${repoRoot}/packages/builtin-toolhost/src/`) && !serverFiles.has(source) && !ignoreSource) {
      findings.push({ rule: "sdk-module", artifact: manifest.artifact, line: null, text: `不允许的工具宿主来源：${source}`, sources: [source] });
    }
  }
  for (const specifier of externalImports(code)) {
    if (!specifier.startsWith("node:") || !isBuiltin(specifier)) findings.push({ rule: "sdk-module", artifact: manifest.artifact, line: null, text: `不允许的外部模块：${specifier}`, sources: [] });
  }
  return findings;
}

export async function buildToolHost(outDir = DEFAULT_OUT): Promise<{ file: string; size: number; sha256: string; sources: string[] }> {
  const tsdown = join(repo, "node_modules", "tsdown");
  const metadata = JSON.parse(await readFile(join(tsdown, "package.json"), "utf8")) as { bin: string | Record<string, string> };
  const bin = typeof metadata.bin === "string" ? metadata.bin : metadata.bin.tsdown;
  if (!bin) throw new Error("tsdown 未安装");
  for (const file of [ARTIFACT, `${ARTIFACT}.map`]) await rm(join(outDir, file), { force: true });
  await new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, [join(tsdown, bin), "-c", join(pkg, "tsdown.config.ts")], { cwd: repo, env: { ...process.env, BUILTIN_TOOLHOST_OUT: outDir }, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const capture = (chunk: Buffer): void => { output = (output + chunk.toString()).slice(-64 * 1024); };
    child.stdout.on("data", capture); child.stderr.on("data", capture);
    child.once("error", reject);
    child.once("close", (code) => code === 0 ? resolve() : reject(new Error(`工具宿主构建失败 (${code})\n${output}`)));
  });
  const produced = (await readdir(outDir)).filter((f) => f.startsWith("builtin-toolhost")).sort();
  if (produced.join(",") !== [ARTIFACT, `${ARTIFACT}.map`].join(",")) throw new Error(`工具宿主产物不完整或包含共享块：${produced.join(", ")}`);
  const file = join(outDir, ARTIFACT), bytes = await readFile(file), code = bytes.toString("utf8");
  const manifest = readManifest(`${file}.map`, ARTIFACT);
  const findings = formatFindings(scanBundle({ manifest, code, repoRoot: repoSlash }));
  const sources = manifest.sources.filter((s): s is string => s !== null);
  findings.push(...formatFindings(toolHostForeignFindings(manifest, code)));
  if (findings.length) throw new Error(`工具宿主产物审计失败：\n${findings.join("\n")}`);
  return { file, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), sources };
}
