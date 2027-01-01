// SPDX-License-Identifier: GPL-3.0-or-later
// Windows 包在 Linux 上的静态检查（m6-spec 11.2 最后一段）：目录（2.1、2.2）、文件、build.json、许可证（9.1、9.3）、
// 产物扫描（3.2 第 3 步，第 13 节第 3、6 条）。这里是纯函数，读文件、解压、跑 monodis 在 check-windows.ts。
// 每个检查返回不合格的说明（空数组 = 通过）。路径一律相对包的顶层目录、正斜杠，目录结尾带 /（和 archive.ts 的 listTree 一样）。
import { MISSING_LICENSE } from "./licenses.ts";
import type { BundleManifest } from "./manifest.ts";
import { configSkillEntries, PACKAGED_SKILLS_DIRECTORY } from "./config-skill.ts";

/**
 * app/ 里的五个 .mjs（和 build.ts 的 ENTRIES 一致）：tsdown.config.ts 打的四个入口，加上传到 SSH 服务器上的助手
 * remote-helper.mjs（m7-spec 3.5、21 B1；它在 Linux 服务器上跑，Windows 包里也带）。
 */
export const ENTRY_NAMES = ["server", "info-worker", "claude-runner", "opendots-mcp", "remote-helper", "builtin-toolhost"] as const;
export const WINDOWS_ENTRY_NAMES = [...ENTRY_NAMES, "windows-mxc-broker"] as const;

/** Windows 包的两种：压缩包版（2.2）和安装版（2.1，多了 Inno 的卸载程序）。 */
export type WinChannel = "zip" | "installer";

/** 2.1 的顶层。 */
export const WIN_TOP_LEVEL = ["OpenDots.exe", "odjob.exe", "od-sandbox.exe", "node/", "app/", "licenses/", "source/"] as const;
/** 只在安装版里的（Inno 写的卸载程序）。 */
export const WIN_INSTALLER_ONLY = ["unins000.exe", "unins000.dat"] as const;
/** app/ 下面的（2.1，加上独立配置技能）。skills 的完整内容另按生成清单逐项核对。 */
export const APP_ENTRIES = [...WINDOWS_ENTRY_NAMES.flatMap((e) => [`app/${e}.mjs`, `app/${e}.mjs.map`]), "app/windows-mxc-sdk/", "app/claude-runner.LICENSE", "app/build.json", "app/migrations/", "app/web/", PACKAGED_SKILLS_DIRECTORY] as const;
/** licenses/ 下面的（9.1、9.3）。 */
export const LICENSE_ENTRIES = ["licenses/COPYING", "licenses/THIRD_PARTY_NOTICES.txt", "licenses/claude-runner.LICENSE", "licenses/SOURCE.txt"] as const;
/** node/ 里服务要用的（S/effects/runtimes.ts 按 node.exe 旁边的 node_modules\npm 找 npm，2.1）。 */
export const WIN_NODE_REQUIRED = ["node/node.exe", "node/LICENSE", "node/node_modules/npm/bin/npm-cli.js"] as const;

/**
 * 装好的目录里可能有的、不是包里的过渡文件（只在检查装好的目录时放过）：
 *   - first-run.json：安装程序写给托盘第一次启动时读的勾选（6.4），托盘读走就删；
 *   - node/node.exe.old-*：安装程序给被占着的 node.exe 改名让路留下的（7.2），托盘下次启动时删。
 */
export const INSTALLED_TRANSIENT: readonly RegExp[] = [/^first-run\.json$/, /^node\/node\.exe\.old-[^/]+$/];

/** entries 里属于 INSTALLED_TRANSIENT 的。 */
export function transientEntries(entries: readonly string[]): string[] {
  return entries.filter((e) => INSTALLED_TRANSIENT.some((re) => re.test(e)));
}

/** entries 里 dir 正下方的一层（dir 为 "" 时是顶层）。 */
export function childrenOf(entries: readonly string[], dir: string): string[] {
  return entries.filter((e) => e.startsWith(dir) && e !== dir && !e.slice(dir.length).replace(/\/$/, "").includes("/"));
}

function sameSet(what: string, actual: readonly string[], expected: readonly string[]): string[] {
  const out: string[] = [];
  const a = new Set(actual);
  const e = new Set(expected);
  for (const x of expected) if (!a.has(x)) out.push(`${what}缺 ${x}`);
  for (const x of actual) if (!e.has(x)) out.push(`${what}多了 ${x}（2.1 里没有）`);
  return out;
}

export interface WinLayoutExpect {
  version: string;
  channel: WinChannel;
  /** packages/server/src/db/migrations/ 里的 .sql 文件名。 */
  migrations: readonly string[];
  /** configSkillFiles 的键，相对 skills/opendots-config/；不能省略技能核验。 */
  configSkillFiles: readonly string[];
}

/** 目录结构（2.1、2.2）：顶层、app/、licenses/、source/ 正好是这些；node/ 里服务要用的在；没有 .vite/；压缩包版没有 unins000.*。 */
export function checkWinLayout(entries: readonly string[], want: WinLayoutExpect): string[] {
  const out: string[] = [];
  const top = [...WIN_TOP_LEVEL, ...(want.channel === "installer" ? WIN_INSTALLER_ONLY : [])];
  out.push(...sameSet("顶层", childrenOf(entries, ""), top));
  out.push(...sameSet("app/ ", childrenOf(entries, "app/"), APP_ENTRIES));
  out.push(...sameSet("配置技能 ", entries.filter(entry => entry.startsWith(PACKAGED_SKILLS_DIRECTORY)), configSkillEntries(want.configSkillFiles)));
  out.push(...sameSet("licenses/ ", childrenOf(entries, "licenses/"), LICENSE_ENTRIES));
  out.push(...sameSet("source/ ", childrenOf(entries, "source/"), [`source/opendots-${want.version}-source.tar.gz`]));
  out.push(...sameSet("app/migrations/ ", childrenOf(entries, "app/migrations/"), want.migrations.map((m) => `app/migrations/${m}`)));
  const have = new Set(entries);
  for (const p of WIN_NODE_REQUIRED) if (!have.has(p)) out.push(`缺 ${p}`);
  for (const p of ["app/windows-mxc-sdk/manifest.json", "app/windows-mxc-sdk/node_modules/@microsoft/mxc-sdk/dist/v1/index.js", "app/windows-mxc-sdk/node_modules/@microsoft/mxc-sdk/bin/x64/mxc_ffi.dll", "app/windows-mxc-sdk/node_modules/@microsoft/mxc-sdk/bin/x64/wxc-exec.exe", "app/windows-mxc-sdk/node_modules/@koromix/koffi-win32-x64/win32_x64/koffi.node", "app/windows-mxc-sdk/node_modules/node-pty/prebuilds/win32-x64/conpty.node"]) if (!have.has(p)) out.push(`缺 ${p}`);
  if (!have.has("app/web/index.html")) out.push("缺 app/web/index.html");
  for (const e of entries) {
    if (e.startsWith("app/web/.vite/") || e === "app/web/.vite/") out.push(`app/web/ 里有 .vite/（${e}），静态服务会原样给出去（3.2 第 4 步）`);
  }
  return [...new Set(out)];
}

/** 压缩包里的条目名（unzip -Z1）：都在 top/ 下面，没有绝对路径、..、反斜杠。 */
export function checkZipEntries(names: readonly string[], top: string): string[] {
  const out: string[] = [];
  if (names.length === 0) out.push("压缩包是空的");
  for (const n of names) {
    if (n.includes("\\")) out.push(`条目名里有反斜杠：${n}`);
    else if (n.startsWith("/") || /^[a-z]:/i.test(n)) out.push(`条目是绝对路径：${n}`);
    else if (n.split("/").includes("..")) out.push(`条目里有 ..：${n}`);
    else if (n !== `${top}/` && !n.startsWith(`${top}/`)) out.push(`条目不在顶层目录 ${top}/ 下：${n}`);
  }
  return out;
}

export interface BuildJsonExpect {
  version: string;
  node: string;
  platform: "win32" | "linux";
  channel: "installer" | "zip" | "tar";
}

const BUILD_JSON_KEYS = ["version", "commit", "builtAt", "node", "platform", "arch", "channel"] as const;

/** app/build.json（2.1；字段照 S/runtime/layout.ts 的 BuildInfo）。 */
export function checkBuildJson(json: unknown, want: BuildJsonExpect): string[] {
  if (typeof json !== "object" || json === null || Array.isArray(json)) return ["build.json 不是对象"];
  const o = json as Record<string, unknown>;
  const out = sameSet("build.json 的字段", Object.keys(o), BUILD_JSON_KEYS).map((s) => s.replace("（2.1 里没有）", ""));
  const eq = (k: string, v: string): void => {
    if (o[k] !== v) out.push(`build.json 的 ${k} 是 ${JSON.stringify(o[k])}，应该是 ${JSON.stringify(v)}`);
  };
  eq("version", want.version);
  eq("node", want.node);
  eq("platform", want.platform);
  eq("arch", "x64");
  eq("channel", want.channel);
  if (typeof o.commit !== "string" || !/^[0-9a-f]{40}$/.test(o.commit)) out.push(`build.json 的 commit 不是 40 位小写十六进制：${JSON.stringify(o.commit)}`);
  if (typeof o.builtAt !== "string" || Number.isNaN(Date.parse(o.builtAt)) || new Date(o.builtAt).toISOString() !== o.builtAt) {
    out.push(`build.json 的 builtAt 不是 ISO 时间：${JSON.stringify(o.builtAt)}`);
  }
  return out;
}

export interface NoticesExpect {
  version: string;
  commit: string;
  nodeVersion: string;
  /** 按模块清单汇总的、打进 app/*.mjs 的 npm 包。 */
  packages: readonly { name: string; version: string }[];
  /** node\LICENSE 的全文（包里的）。 */
  nodeLicense: string;
  /** "node\\LICENSE"（Windows）或 "node/LICENSE"。 */
  nodeLicensePath: string;
  channel: WinChannel | "tar";
  /** 安装版：Inno 的 license.txt 原文（给了就查声明里附的是不是它）。 */
  innoLicense?: string;
}

const INNO_SECTION = "Inno Setup（安装程序和卸载程序 unins000.exe）";

/**
 * THIRD_PARTY_NOTICES.txt（9.1）：开头写着版本和 commit、Node 的 LICENSE 在哪；模块清单里的每个包都有一节、没有"缺原文"；
 * 附了 node\LICENSE 的全文；Inno 只在安装版里有（压缩包版没有 Inno 的东西，不列），给了 innoLicense 时附的是它的原文。
 */
export function checkNotices(text: string, want: NoticesExpect): string[] {
  const out: string[] = [];
  const lines = text.split("\n");
  if (!lines[0]?.startsWith(`OpenDots ${want.version}（commit ${want.commit}）`)) out.push(`第一行不是 "OpenDots ${want.version}（commit ${want.commit}）…"：${JSON.stringify(lines[0] ?? "")}`);
  if (!text.includes(`安装目录的 ${want.nodeLicensePath}`)) out.push(`开头没有写 Node 的 LICENSE 在 ${want.nodeLicensePath}`);
  if (!text.includes(`1. 打进 app/*.mjs 的 npm 包（${want.packages.length} 个）`)) out.push(`第 1 节的包数不是模块清单里的 ${want.packages.length} 个`);
  const heads = new Set(lines.map((l) => l.replace(/（[^）]*）$/, "")));
  for (const p of want.packages) if (!heads.has(`${p.name}@${p.version}`)) out.push(`没有 ${p.name}@${p.version} 那一节`);
  if (text.includes(MISSING_LICENSE)) out.push(`有的包缺许可证原文（${MISSING_LICENSE}）`);
  if (want.nodeLicense.trim() === "" || !text.includes(want.nodeLicense.trimEnd())) out.push(`没有附 ${want.nodeLicensePath} 的全文（或者和包里的不一样）`);
  if (!text.includes(`Node.js ${want.nodeVersion}（${want.nodeLicensePath} 原文）`)) out.push(`没有 "Node.js ${want.nodeVersion}（${want.nodeLicensePath} 原文）" 那一节`);
  const hasInno = text.includes(INNO_SECTION);
  if (want.channel === "installer" && !hasInno) out.push("安装版的声明里没有 Inno Setup 那一节（9.1）");
  if (want.channel !== "installer" && hasInno) out.push("压缩包版的声明里有 Inno Setup 那一节（压缩包版没有 Inno 的东西，9.1）");
  if (want.innoLicense !== undefined && (want.innoLicense.trim() === "" || !text.includes(want.innoLicense.trimEnd()))) out.push("声明里附的不是这份 Inno 的 license.txt 原文");
  return out;
}

export interface SourceInfoExpect {
  version: string;
  commit: string;
  sourceArchive: string;
  nodeFile: string;
  nodeSha256: string;
}

/** licenses/SOURCE.txt（9.3）：版本、commit、源码包、附带 Node 的官方文件名和钉住的哈希。 */
export function checkSourceInfo(text: string, want: SourceInfoExpect): string[] {
  const out: string[] = [];
  const need: [string, string][] = [
    [`版本：${want.version}`, "版本"],
    [`commit：${want.commit}`, "commit"],
    [`source/${want.sourceArchive}`, "源码包的位置"],
    [want.nodeFile, "Node 的官方文件名"],
    [`SHA-256：${want.nodeSha256}`, "Node 的哈希（scripts/package/node.json）"],
  ];
  for (const [s, what] of need) if (!text.includes(s)) out.push(`SOURCE.txt 里没有${what}：${s}`);
  return out;
}

/** claude-runner.mjs 只能含 runner 自己的代码（9.1，MIT）：来源不在 packages/claude-runner/src/ 下的。 */
export function runnerForeignSources(manifest: BundleManifest, repoSlash: string): string[] {
  return manifest.sources.filter((s): s is string => s !== null && !s.startsWith(`${repoSlash}/packages/claude-runner/src/`));
}

/** 只检查源码包，测试所用的已脱敏 JSONL/NDJSON 夹具与原始探针日志分开处理。 */
export function sourcePathProblem(path: string): string | null {
  if (path === "") return null;
  const parts = path.normalize("NFC").toLowerCase().replace(/\/$/, "").split("/");
  if (parts.some((p) => !p || /[. ]$/.test(p) || /[\\:\p{Cc}]/u.test(p))) return "不安全的路径";
  if (parts.some((p) => /^(?:\.git|\.ssh|\.aws|\.gnupg|\.opendots|\.codex|\.claude|node_modules|logs|release|coverage)$/.test(p))) return "本地目录或原始日志";
  const file = parts.at(-1)!;
  if (/^交接-\d{4}-\d{2}-\d{2}.*\.md$/.test(file)) return "私有交接文档";
  if (/^(?:\.env(?:\..*)?|\.build-test\.json|\.npmrc|\.netrc|_netrc|\.git-credentials|id_(?:rsa|ed25519|ecdsa|dsa)(?:\..*)?|credentials\.json|auth\.json)$/.test(file)) return "本地配置或凭据";
  if (/\.(?:pem|p12|pfx|key|jks|kdbx|bundle|db|sqlite3?|log|strace|thread|bak|dump)(?:-(?:wal|shm|journal))?$/.test(file)) return "密钥、数据库、日志或备份";
  return null;
}

/** 源码包（tar -tzf 的列表）：都在 opendots-<版本>-source/ 下，带构建要的文件（9.3：源码、锁文件、构建脚本、托盘源码）。 */
export function checkSourceArchiveList(names: readonly string[], version: string): string[] {
  const top = `opendots-${version}-source/`;
  const out: string[] = [];
  for (const n of names) {
    if (!n.startsWith(top)) out.push(`源码包里有不在 ${top} 下的条目：${JSON.stringify(n)}`);
    else {
      const problem = sourcePathProblem(n.slice(top.length));
      if (problem) out.push(`源码包包含${problem}：${JSON.stringify(n)}`);
    }
  }
  for (const f of ["LICENSE", "package.json", "pnpm-lock.yaml", "scripts/package/build.ts", "scripts/package/node.json", "native/windows/tray/build.sh", "packages/server/src/version.ts", "packages/server/src/builtin/windows-native-source.ts"]) {
    if (!names.includes(`${top}${f}`)) out.push(`源码包里没有 ${f}`);
  }
  return out;
}

/** buf 里有没有 s 的 UTF-8 或 UTF-16LE 编码。 */
export function containsString(buf: Uint8Array, s: string, encoding: "utf8" | "utf16le"): boolean {
  return Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength).indexOf(Buffer.from(s, encoding)) >= 0;
}

/**
 * OpenDots.exe 的版本（native/windows/tray/build.sh）：程序集的 InformationalVersion（UTF-8，在元数据里）和版本信息资源的
 * ProductVersion（UTF-16LE，ResGen 写的，资源管理器里看到的）都是 `<版本>+<commit 前 12 位>`。
 */
export function checkTrayVersion(exe: Uint8Array, version: string, commit: string): string[] {
  const v = `${version}+${commit.slice(0, 12)}`;
  const out: string[] = [];
  if (!containsString(exe, v, "utf8")) out.push(`OpenDots.exe 的 AssemblyInformationalVersion 不是 ${v}`);
  if (!containsString(exe, v, "utf16le")) out.push(`OpenDots.exe 的版本信息里 ProductVersion 不是 ${v}`);
  return out;
}

/** 两份 路径 → 哈希 的对照：a 有 b 没有、b 有 a 没有、内容不同的（最多列 limit 条）。 */
export function diffHashes(a: ReadonlyMap<string, string>, b: ReadonlyMap<string, string>, names: [string, string], limit = 20): string[] {
  const out: string[] = [];
  for (const [k, v] of a) {
    if (!b.has(k)) out.push(`${names[0]}有、${names[1]}没有：${k}`);
    else if (b.get(k) !== v) out.push(`内容不同：${k}`);
  }
  for (const k of b.keys()) if (!a.has(k)) out.push(`${names[1]}有、${names[0]}没有：${k}`);
  return out.length > limit ? [...out.slice(0, limit), `……一共 ${out.length} 处`] : out;
}

/** SHA256SUMS.txt 里 file 那一行的哈希；没有为 null。 */
export function sumFor(sums: string, file: string): string | null {
  for (const line of sums.split("\n")) {
    const m = /^([0-9a-f]{64}) {2}(.+)$/.exec(line.trim());
    if (m && m[2] === file) return m[1] as string;
  }
  return null;
}
