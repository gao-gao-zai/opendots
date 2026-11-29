// SPDX-License-Identifier: GPL-3.0-or-later
// 打助手的单文件并扫描（m7-spec 3.5"上传前扫一遍，确认没混进 Claude Agent SDK（照 M6 的模块清单扫描）"）。
// scripts/build.ts（pnpm -F @opendots/remote-helper build）和测试都调这里；B1 块打安装包时也照这个扫。
//
// 扫描：
//   - scripts/package/lib/scan.ts 的全部规则（sdk-module、sdk-signature、import-meta-main、main-check、ts-path、new-url-relative）；
//   - 来源：模块清单里每个模块都要在 ALLOWED_SOURCES 里（助手自己的代码、zod、server 包里复用的那几个进程隔离文件，3.5）；
//   - 外部 import：产物里只许 import Node 内置模块（node: 开头），别的包都得打进来。
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readManifest } from "../../../scripts/package/lib/manifest.ts";
import { type Finding, formatFindings, scanBundle } from "../../../scripts/package/lib/scan.ts";

export const REPO = fileURLToPath(new URL("../../../", import.meta.url)).replace(/[\\/]$/, "");
const REPO_SLASH = REPO.replaceAll("\\", "/");
export const PKG_DIR = join(REPO, "packages", "remote-helper");
export const DEFAULT_OUT = join(PKG_DIR, "dist");
export const ARTIFACT = "remote-helper.mjs";

/** 允许打进助手的来源（绝对路径，正斜杠）。 */
/**
 * 助手复用的 server 包文件（m7-spec 3.5"助手的代码从哪来"），经 server 包 exports 的子路径引用。只许这几个。
 * 进程隔离（H2）；平台 git 的锁的记账和本机的文件操作（G1：git.run 的 lockEvidence、fs.*）；复制被忽略的文件、worktree 列表（G2：ws.*）；
 * Dot 读服务器上的文件（D1：ws.read、ws.docDiff 复用 S/workspace/read.ts，7.2、3.5"读文件复用 S/workspace/read.ts"）。
 * proxy/ports 是转发端口避开的 fetch 禁用端口表（5.1）。agents/host-environment 是电脑任务环境的核对（hostEnv.*，11.2），
 * 它用 runtime/tmp 的 tmpName 算短哈希。
 */
export const REUSED_SERVER_FILES: readonly string[] = [
  ...["backend", "cgroup", "linux", "pgroup", "proctable", "quote", "resolve"].map((n) => `process/${n}.ts`),
  "git/locks.ts",
  "git/git.ts",
  "git/exec.ts",
  "host/local.ts",
  "host/api.ts",
  // G2：ws.copyIgnored 复用复制被忽略的文件，ws.removeWorktreeDir 复用 worktree 列表的解析（6.2）
  "git/worktree-list.ts",
  "git/status.ts",
  "workspace/copy.ts",
  "workspace/glob.ts",
  // D1：ws.read、ws.docDiff 复用读文件（7.2）
  "workspace/read.ts",
  "workspace/docs.ts",
  // W1：sandbox.probe 和项目检查用同一份 codex sandbox 命令行、同一份探测命令和判定（8.3）
  "workspace/sandbox-args.ts",
  "workspace/sandbox-probe-cmd.ts",
  // R1：转发端口避开的端口表（5.1）；O1：电脑任务环境（11.2）
  "proxy/ports.ts",
  "agents/host-environment.ts",
  "runtime/tmp.ts",
].map((n) => `${REPO_SLASH}/packages/server/src/${n}`);

export const ALLOWED_SOURCES: readonly ((p: string) => boolean)[] = [
  (p) => p.startsWith(`${REPO_SLASH}/packages/remote-helper/src/`),
  (p) => /\/node_modules\/zod\//.test(p),
  (p) => REUSED_SERVER_FILES.includes(p),
];

function tsdownBin(): string {
  const dir = join(REPO, "node_modules", "tsdown");
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { bin: string | Record<string, string> };
  const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin.tsdown;
  if (bin === undefined) throw new Error("node_modules/tsdown/package.json 里没有 bin");
  return join(dir, bin);
}

function run(cmd: string, args: string[], env: NodeJS.ProcessEnv, quiet: boolean): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: REPO, env, stdio: quiet ? ["ignore", "pipe", "pipe"] : "inherit" });
    let out = "";
    child.stdout?.on("data", (b: Buffer) => (out += b.toString()));
    child.stderr?.on("data", (b: Buffer) => (out += b.toString()));
    child.on("error", reject);
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`tsdown 失败（退出码 ${code}）\n${out}`))));
  });
}

export interface BuildResult {
  file: string;
  /** 内容的 sha256，就是助手版本（3.5）。 */
  sha256: string;
  size: number;
  findings: Finding[];
}

/** 打包到 outDir（旧的 remote-helper.mjs、.map 先删），然后扫描。 */
export async function buildHelper(outDir = DEFAULT_OUT, opts: { quiet?: boolean } = {}): Promise<BuildResult> {
  for (const f of [ARTIFACT, `${ARTIFACT}.map`]) rmSync(join(outDir, f), { force: true });
  await run(process.execPath, [tsdownBin(), "-c", join(PKG_DIR, "tsdown.config.ts")], { ...process.env, REMOTE_HELPER_OUT: outDir }, opts.quiet ?? false);
  const produced = readdirSync(outDir).filter((f) => f.startsWith("remote-helper")).sort();
  if (produced.join(",") !== [ARTIFACT, `${ARTIFACT}.map`].join(",")) {
    throw new Error(`tsdown 的产物不是预期的两个文件（是不是切出了共享块？）：${produced.join(", ")}`);
  }
  const file = join(outDir, ARTIFACT);
  const code = readFileSync(file);
  return { file, sha256: createHash("sha256").update(code).digest("hex"), size: statSync(file).size, findings: scanHelperBundle(outDir) };
}

/** 外部 import 的说明符（静态、动态、export from）。 */
export function externalImports(code: string): string[] {
  const out = new Set<string>();
  const re = /(?:\bimport\s*(?:[\w*{},\s$]+\s*from\s*)?|\bexport\s*[\w*{},\s$]*\s*from\s*|\bimport\s*\(\s*)["']([^"']+)["']/g;
  for (const m of code.matchAll(re)) if (m[1] !== undefined) out.add(m[1]);
  return [...out];
}

/** 扫 outDir 里的 remote-helper.mjs。空数组 = 通过。 */
export function scanHelperBundle(outDir: string): Finding[] {
  const manifest = readManifest(join(outDir, `${ARTIFACT}.map`), ARTIFACT);
  const code = readFileSync(join(outDir, ARTIFACT), "utf8");
  const findings = scanBundle({ manifest, code, repoRoot: REPO_SLASH });
  for (const s of manifest.sources) {
    if (s !== null && !ALLOWED_SOURCES.some((ok) => ok(s))) {
      findings.push({ rule: "sdk-module", artifact: ARTIFACT, line: null, text: `助手里有不该打进来的模块：${s}`, sources: [s] });
    }
  }
  for (const spec of externalImports(code)) {
    if (!spec.startsWith("node:")) {
      findings.push({ rule: "sdk-module", artifact: ARTIFACT, line: null, text: `助手 import 了外部模块：${spec}`, sources: [] });
    }
  }
  return findings;
}

export { formatFindings };
