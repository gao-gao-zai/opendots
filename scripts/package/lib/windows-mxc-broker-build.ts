// SPDX-License-Identifier: GPL-3.0-or-later
import { spawn } from "node:child_process";
import { isBuiltin } from "node:module";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { externalImports } from "../../../packages/remote-helper/scripts/build-lib.ts";
import { readManifest, type BundleManifest } from "./manifest.ts";
import { writeDevelopmentWindowsMxcSdkManifest } from "./windows-mxc-sdk.ts";

const repo = fileURLToPath(new URL("../../../", import.meta.url)).replace(/[\\/]$/, "");
export const WINDOWS_MXC_BROKER_ARTIFACT = "windows-mxc-broker.mjs";

export function windowsMxcBrokerFindings(manifest: BundleManifest, code: string): string[] {
  const problems: string[] = [];
  const allowed = ["/packages/server/src/builtin/windows-mxc-broker.ts", "/packages/server/src/builtin/windows-mxc-broker-main.ts", "/packages/server/src/process/quote.ts"];
  for (const source of manifest.sources) {
    if (source !== null && (!allowed.some(file => source.endsWith(file)) || source.includes("/node_modules/"))) problems.push(`MXC broker has an unexpected bundled source: ${source}`);
  }
  for (const specifier of externalImports(code)) {
    if (!specifier.startsWith("node:") || !isBuiltin(specifier)) problems.push(`MXC broker has an unexpected external module: ${specifier}`);
  }
  return problems;
}

export async function buildWindowsMxcBroker(outDir = join(repo, "packages", "server", "dist"), options: { sdkManifest?: boolean } = {}): Promise<string> {
  const tsdown = join(repo, "node_modules", "tsdown");
  const metadata = JSON.parse(await readFile(join(tsdown, "package.json"), "utf8")) as { bin: string | Record<string, string> };
  const bin = typeof metadata.bin === "string" ? metadata.bin : metadata.bin.tsdown;
  if (!bin) throw new Error("tsdown is not installed");
  for (const file of [WINDOWS_MXC_BROKER_ARTIFACT, `${WINDOWS_MXC_BROKER_ARTIFACT}.map`]) await rm(join(outDir, file), { force: true });
  await new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, [join(tsdown, bin), "-c", join(repo, "scripts", "package", "windows-mxc-broker.config.ts")], {
      cwd: repo, env: { ...process.env, OPENDOTS_MXC_BROKER_OUT: outDir }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
    });
    let output = "";
    const capture = (chunk: Buffer): void => { output = (output + chunk.toString()).slice(-64 * 1024); };
    child.stdout.on("data", capture); child.stderr.on("data", capture);
    child.once("error", reject); child.once("close", code => code === 0 ? resolve() : reject(new Error(`MXC broker build failed (${code})\n${output}`)));
  });
  const file = join(outDir, WINDOWS_MXC_BROKER_ARTIFACT);
  const problems = windowsMxcBrokerFindings(readManifest(`${file}.map`, WINDOWS_MXC_BROKER_ARTIFACT), await readFile(file, "utf8"));
  if (problems.length) throw new Error(problems.join("\n"));
  if (options.sdkManifest !== false) await writeDevelopmentWindowsMxcSdkManifest(repo, outDir);
  return file;
}
