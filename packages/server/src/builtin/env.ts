// SPDX-License-Identifier: GPL-3.0-or-later
// 内置轻量助手（D-357～D-359）：平台侧计算白名单环境变量、私有工作/临时目录、保护路径清单和工具宿主入口。
import { lstat, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { denyReadWithClientTokens } from "../http/api-tokens.ts";
import type { DenyReadEntry } from "../runtime/env.ts";
import { layout, type Layout } from "../runtime/layout.ts";
import { ensureDir, tmpName } from "../runtime/tmp.ts";
import type { Paths } from "../types.ts";

/** 可从平台环境继承的白名单（全大写）；Windows 沙箱另行生成私有目录和暂存工具链变量。 */
export const BUILTIN_ENV_NAMES: readonly string[] = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "PATHEXT",
  "USERPROFILE",
  "TEMP",
  "TMP",
  "TMPDIR",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
];

const BUILTIN_ENV_SET = new Set(BUILTIN_ENV_NAMES);
const PROXY_ENV_SET = new Set(["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"]);

export interface BuildBuiltinEnvInput {
  hostEnv: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  network: boolean;
  tmpDir: string;
  /** 可选覆盖 HOME（Linux 下若提供必须是存在的目录且不能是 /tmp）。 */
  home?: string | null;
}

/**
 * 严格按白名单构造工具宿主环境：不继承平台凭据、不保留大小写重复键，仅在 network=true 时附带代理变量。
 */
export function buildBuiltinEnv(input: BuildBuiltinEnvInput): Record<string, string> {
  const platform = input.platform ?? process.platform;
  const out: Record<string, string> = {};
  const seen = new Set<string>();

  const set = (canonicalName: string, value: string | undefined): void => {
    if (typeof value !== "string" || value.length === 0 || value.includes("\0")) return;
    const upper = canonicalName.toUpperCase();
    if (!BUILTIN_ENV_SET.has(upper) || seen.has(upper)) return;
    seen.add(upper);
    out[upper] = value;
  };

  // 先按固定顺序挑出宿主机允许的变量（大小写不敏感匹配，按规范大写键写入，避免重复）。
  const hostByUpper = new Map<string, string>();
  for (const [k, v] of Object.entries(input.hostEnv)) {
    if (typeof v !== "string" || v.length === 0 || v.includes("\0")) continue;
    const upper = k.toUpperCase();
    if (!BUILTIN_ENV_SET.has(upper)) continue;
    if (!input.network && PROXY_ENV_SET.has(upper)) continue;
    // 若宿主机同时有大写和小写代理变量，优先保留首次见到的非空值（优先精确大写名）。
    if (!hostByUpper.has(upper) || k === upper) hostByUpper.set(upper, v);
  }

  for (const name of BUILTIN_ENV_NAMES) {
    if (name === "TMPDIR" || name === "TEMP" || name === "TMP") continue;
    if (name === "HOME" && input.home) continue;
    if (!input.network && PROXY_ENV_SET.has(name)) continue;
    set(name, hostByUpper.get(name));
  }

  if (input.home) set("HOME", input.home);
  if (platform === "win32" && !seen.has("USERPROFILE") && input.home) set("USERPROFILE", input.home);

  set("TMPDIR", input.tmpDir);
  if (platform === "win32") {
    set("TEMP", input.tmpDir);
    set("TMP", input.tmpDir);
  }

  return out;
}

export interface BuiltinAgentDirs {
  root: string;
  tmpDir: string;
  /** 必须严格位于 tmpDir 内（builtin-toolhost config/sandbox 硬约束）。 */
  outputDir: string;
}

/** 计算并确保工具宿主使用的 root、tmpDir、outputDir（outputDir 严格位于 tmpDir 下）。 */
export async function ensureBuiltinAgentDirs(input: {
  root: string;
  tmpDir?: string | null;
  outputDir?: string;
  paths: Pick<Paths, "tmpDir">;
  agentId: string;
}): Promise<BuiltinAgentDirs> {
  const root = path.resolve(input.root);
  const tmpDir = path.resolve(input.tmpDir ?? path.join(input.paths.tmpDir, "agents", tmpName(input.agentId)));
  const outputDir = input.outputDir ?? path.join(tmpDir, "output");
  // The supervisor has already prepared and validated a host environment.
  // Its directories must still exist when the sandbox binds them.
  if (!input.outputDir) {
    await ensureDir(tmpDir);
    await ensureDir(outputDir);
  }
  return { root, tmpDir, outputDir };
}

function inside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${path.sep}`));
}

function overlaps(a: string, b: string): boolean {
  return inside(a, b) || inside(b, a);
}

export interface CollectProtectedPathsInput {
  paths: Paths;
  home: string;
  codexHome?: string | null;
  claudeConfigDirs?: readonly string[];
  env: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  root: string;
  tmpDir: string;
  hostWorkRoot?: string;
  nodePath: string;
  entryPath: string;
  installDir?: string | null;
  appDir?: string | null;
  extraDenyRead?: readonly DenyReadEntry[];
  extraDenyWrite?: readonly string[];
  warn?: (msg: string, meta?: Record<string, unknown>) => void;
}

export interface ProtectedPathsResult {
  /** 仅包含当前存在、类型合法（文件/目录/socket）且不与 root/tmp/系统挂载/入口冲突的规范路径，直接交给 bwrap。 */
  sandboxDenyRead: string[];
  sandboxDenyWrite: string[];
  /** 包含逻辑路径与规范路径，传给 ToolHost initialize，未创建的目标路径同样会被文件工具拦截。 */
  policyDenyRead: string[];
  policyDenyWrite: string[];
}

async function resolveExistingProtected(
  candidates: readonly string[],
  opts: {
    root: string;
    tmpDir: string;
    nodePath: string;
    entryPath: string;
    blockNodeEntry: boolean;
    platform: NodeJS.Platform;
    warn?: (msg: string, meta?: Record<string, unknown>) => void;
  },
): Promise<string[]> {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of candidates) {
    if (!raw || raw.includes("\0") || !path.isAbsolute(raw)) continue;
    let canonical: string;
    try {
      canonical = await realpath(raw);
      const info = await lstat(canonical);
      if (!info.isFile() && !info.isDirectory() && !info.isSocket()) continue;
    } catch {
      // 不存在或坏软链接：bwrap 无法挂载不存在的路径；策略层 policyDeny* 仍保留原始路径。
      continue;
    }
    if (inside(canonical, opts.root) || overlaps(canonical, opts.tmpDir)) {
      throw new Error(`工作目录或私有临时目录与受保护目录冲突：${canonical}`);
    }
    if (opts.platform === "linux" && ["/proc", "/dev"].some((sys) => overlaps(sys, canonical))) {
      continue;
    }
    if (opts.blockNodeEntry && (inside(canonical, opts.nodePath) || inside(canonical, opts.entryPath))) {
      throw new Error(`Node 或工具宿主入口位于拒绝读取的受保护目录内：${canonical}`);
    }
    if (!seen.has(canonical)) {
      seen.add(canonical);
      out.push(canonical);
    }
  }
  return out;
}

/**
 * 收集 OpenDots 自身受保护目录、凭据拒读清单和已存在的控制 socket（D-359、D-134、D-309）。
 * 绝不把整个 dataDir 或整个 tmpDir 直接放进 denyWrite（worktrees、host-work 和当前 Agent 自己的 tmpDir 位于其下），
 * 而是精细保护 dataDir 下的库/日志/记忆/配置/其他 Agent 临时目录及安装目录。
 */
export async function collectProtectedPaths(input: CollectProtectedPathsInput): Promise<ProtectedPathsResult> {
  const platform = input.platform ?? process.platform;
  const rootCanonical = await realpath(input.root).catch(() => path.resolve(input.root));
  const tmpCanonical = await realpath(input.tmpDir).catch(() => path.resolve(input.tmpDir));
  const nodeCanonical = await realpath(input.nodePath).catch(() => path.resolve(input.nodePath));
  const entryCanonical = await realpath(input.entryPath).catch(() => path.resolve(input.entryPath));

  // 1. 拒绝读取清单：复用现有 denyReadWithClientTokens（含密钥库、主密钥、dots/、客户端令牌、CLI 凭据、Linux 控制 socket）。
  const rawDenyRead = denyReadWithClientTokens({
    paths: input.paths,
    home: input.home,
    codexHome: input.codexHome ?? null,
    env: input.env,
    platform,
    claudeConfigDirs: input.claudeConfigDirs ? [...input.claudeConfigDirs] : [],
    extra: input.extraDenyRead ? [...input.extraDenyRead] : undefined,
    warn: input.warn,
  });

  // 2. 拒绝写入清单（D-359）：保护 OpenDots 数据子目录、主密钥、安装目录、其他 Agent 临时目录与当前宿主入口。
  const rawDenyWrite = new Set<string>([
    input.paths.dbFile,
    `${input.paths.dbFile}-wal`,
    `${input.paths.dbFile}-shm`,
    input.paths.masterKeyFile,
    input.paths.logsDir,
    input.paths.memoryDir,
    input.paths.outputsDir,
    input.paths.reportsDir,
    input.paths.emptyHooksDir,
    path.join(input.paths.dataDir, "dots"),
    path.join(input.paths.dataDir, "agents"),
    path.join(input.paths.dataDir, "bin"),
    path.join(input.paths.dataDir, "claude-sdk"),
    path.join(input.paths.dataDir, "info"),
    path.join(input.paths.dataDir, "opendots.lock"),
    path.join(input.paths.tmpDir, "runs"),
    nodeCanonical,
    entryCanonical,
    ...(input.installDir ? [path.resolve(input.installDir)] : []),
    ...(input.appDir ? [path.resolve(input.appDir)] : []),
    ...(input.extraDenyWrite ?? []).map((p) => path.resolve(p)),
  ]);

  // 保护同级的其他 Agent 私有临时目录，同时保留当前 Agent 自己的 tmpDir 例外。
  const agentsTmpRoot = path.join(input.paths.tmpDir, "agents");
  try {
    const entries = await readdir(agentsTmpRoot);
    for (const name of entries) {
      const sibling = path.join(agentsTmpRoot, name);
      const siblingCanonical = await realpath(sibling).catch(() => path.resolve(sibling));
      if (!overlaps(siblingCanonical, tmpCanonical)) {
        rawDenyWrite.add(siblingCanonical);
        rawDenyRead.push(siblingCanonical);
      }
    }
  } catch {
    // tmp/agents 尚未创建时忽略
  }

  if (input.hostWorkRoot) {
    const hostWork = await realpath(input.hostWorkRoot);
    const currentEnv = path.dirname(rootCanonical);
    const currentAgent = path.dirname(currentEnv);
    for (const parent of [hostWork, currentAgent]) {
      const current = parent === hostWork ? currentAgent : currentEnv;
      for (const name of await readdir(parent)) {
        const sibling = path.join(parent, name);
        if (sibling !== current) rawDenyRead.push(sibling);
      }
    }
    rawDenyRead.push(path.join(currentEnv, "owner.json"));
  }

  // 安全防线：绝不允许工作目录本身落在 OpenDots 受保护的核心目录里。
  const coreProtected = [input.paths.logsDir, input.paths.memoryDir, input.paths.outputsDir, input.paths.reportsDir, path.join(input.paths.dataDir, "dots")];
  for (const dir of coreProtected) {
    const canon = await realpath(dir).catch(() => path.resolve(dir));
    if (inside(canon, rootCanonical)) {
      throw new Error(`工作目录不能位于 OpenDots 受保护目录内：${canon}`);
    }
  }

  const sandboxDenyRead = await resolveExistingProtected(rawDenyRead, {
    root: rootCanonical,
    tmpDir: tmpCanonical,
    nodePath: nodeCanonical,
    entryPath: entryCanonical,
    blockNodeEntry: true,
    platform,
    warn: input.warn,
  });

  const sandboxDenyWrite = await resolveExistingProtected([...rawDenyWrite], {
    root: rootCanonical,
    tmpDir: tmpCanonical,
    nodePath: nodeCanonical,
    entryPath: entryCanonical,
    blockNodeEntry: false,
    platform,
    warn: input.warn,
  });

  // policy 清单保留逻辑路径与规范路径（排除与 root/tmp/node/entry 冲突项），以便 ToolHost 拦截尚未创建的敏感文件。
  const filterPolicy = (list: readonly string[], blockNodeEntry: boolean): string[] => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const p of list) {
      if (!p || p.includes("\0") || !path.isAbsolute(p)) continue;
      const norm = path.resolve(p);
      if (inside(norm, rootCanonical) || overlaps(norm, tmpCanonical)) {
        throw new Error(`工作目录或私有临时目录与受保护目录冲突：${norm}`);
      }
      if (blockNodeEntry && (inside(norm, nodeCanonical) || inside(norm, entryCanonical))) {
        throw new Error(`Node 或工具宿主入口位于拒绝读取的受保护目录内：${norm}`);
      }
      if (!seen.has(norm)) {
        seen.add(norm);
        out.push(norm);
      }
    }
    return out;
  };

  const policyDenyRead = filterPolicy([...rawDenyRead, ...sandboxDenyRead], true);
  const policyDenyWrite = filterPolicy([...rawDenyWrite, ...sandboxDenyWrite], false);

  return { sandboxDenyRead, sandboxDenyWrite, policyDenyRead, policyDenyWrite };
}

/** 入口集中由 layout 定位；发布版缺文件必须报安装不完整，不回退源码。 */
export function resolveToolHostEntry(opts: { layout?: Pick<Layout, "builtinToolHost"> | null; override?: string | null } = {}): string {
  if (opts.override) return path.resolve(opts.override);
  return (opts.layout ?? layout()).builtinToolHost;
}
