// SPDX-License-Identifier: GPL-3.0-or-later
// 外部智能体的环境变量和拒绝读取的路径（4.4、D-134、D-162）。
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, posix, win32 } from "node:path";
import type { Paths } from "../types.ts";
import { isInsideDir, legacyMasterKeyFile, masterKeyConfigDir } from "./master-key.ts";
import { codexHostEnv, proxyEnv, windowsCoreExtras } from "../workspace/sandbox.ts";

/**
 * 平台环境（hostEnv）里的主目录：Windows 取 USERPROFILE，其余取 HOME；没有、为空或者不是绝对路径时退回 fallback
 * （默认 os.homedir()）。正式运行时 hostEnv 就是 process.env，两者一样；场景测试经 hostEnv 给一个干净的主目录，
 * 信息搜集的本地读取按它算浏览器配置、凭据目录的位置，不碰开发机真的主目录。
 */
export function hostHomeDir(
  hostEnv: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
  fallback: () => string = homedir,
): string {
  const v = (platform === "win32" ? hostEnv.USERPROFILE : hostEnv.HOME)?.trim();
  const api = platform === "win32" ? win32 : posix;
  return v && api.isAbsolute(v) ? v : fallback();
}

/**
 * app-server 进程自己的环境：白名单里的系统变量，加上代理设置（它要连模型服务）。
 * 模型执行的命令看不到代理变量：线程配置里 shell_environment_policy 排除了 *_PROXY（ENV_EXCLUDE），
 * 联网的 Agent 再通过 agentEnv 显式补上（D-162 第 4 点）。
 */
export function codexBaseEnv(hostEnv: Readonly<Record<string, string | undefined>>, _platform: NodeJS.Platform): Record<string, string> {
  return { ...codexHostEnv(hostEnv, null), ...proxyEnv(hostEnv) };
}

/**
 * Agent 执行命令时补上的变量（shell_environment_policy.set）：Windows 上每个 Agent 都补 D-167 第 1 点那几个系统变量，
 * 代理变量只给联网的 Agent（D-162 第 4 点）。
 */
export function agentEnvFrom(
  hostEnv: Readonly<Record<string, string | undefined>>,
  network: boolean,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  return { ...windowsCoreExtras(hostEnv, platform), ...(network ? proxyEnv(hostEnv) : {}) };
}

/** 拒绝读取列表里的一条：是文件还是目录（elevated 遇到不存在的文件会建一个同名目录，见 denyReadFilesToCreate）。 */
export interface DenyReadEntry {
  path: string;
  kind: "file" | "dir";
}

type DenyReadInput = {
  paths: Paths;
  home: string;
  codexHome: string | null;
  env?: Readonly<Record<string, string | undefined>>;
  platform?: NodeJS.Platform;
};

function codexAuthFile(input: DenyReadInput): string {
  return join(input.codexHome ?? join(input.home, ".codex"), "auth.json");
}

/**
 * 拒绝读取（D-134）：OpenDots 数据目录（worktree 除外）、主密钥文件（新位置和数据目录里的旧位置）、~/.ssh、Codex 的登录凭据、其他 CLI 的凭据。
 * 不整个拒绝 ~/.codex，Codex 自己要用里面的辅助文件。每条标出是文件还是目录。
 * 主密钥：
 * - 文件本身总是拒绝；数据目录里的旧位置只在它还存在时才列进来（不存在的文件型条目在 Windows 上会被补建成空文件）。
 * - OpenDots 专用的配置目录（默认位置所在的目录，含各数据目录的 keys/ 子目录、搬迁中途留下的临时文件）在主密钥就放在里面、
 *   或者目录已经存在时整个拒绝；用 OPENDOTS_MASTER_KEY_FILE 指到别处时只拒绝文件本身，那个目录可能是 home。
 */
export function denyReadEntries(input: DenyReadInput): DenyReadEntry[] {
  const h = input.home;
  const p = input.paths;
  const file = (path: string): DenyReadEntry => ({ path, kind: "file" });
  const dir = (path: string): DenyReadEntry => ({ path, kind: "dir" });
  // 数据目录里除了 worktree 以外的部分（worktree 就在数据目录下，是 Agent 干活的地方，不能整个拒绝）。
  const list = [
    file(p.dbFile),
    file(`${p.dbFile}-wal`),
    file(`${p.dbFile}-shm`),
    file(p.masterKeyFile),
    ...[legacyMasterKeyFile(p.dataDir)].filter((f) => existsSync(f)).map(file),
    dir(p.outputsDir),
    dir(p.reportsDir),
    dir(p.logsDir),
    // 信息搜集任务的文件（m2-spec 4.8）：本地模式读到的内容、抓到的网页存在这里，不该让 Codex Agent 读到。
    dir(join(p.dataDir, "info")),
    // Dot 的记忆和用户档案的 git 仓库（m3-spec 3.3、6.6）：只给 Dot 看，Codex Agent 不该读到。
    dir(join(p.dataDir, "memory")),
    dir(join(h, ".ssh")),
    file(codexAuthFile(input)),
    dir(join(h, ".aws")),
    dir(join(h, ".azure")),
    dir(join(h, ".config", "gcloud")),
    dir(join(h, ".config", "gh")),
    file(join(h, ".docker", "config.json")),
    file(join(h, ".kube", "config")),
    file(join(h, ".netrc")),
    file(join(h, ".git-credentials")),
    file(join(h, ".npmrc")),
    file(join(h, ".pypirc")),
    dir(join(h, ".gnupg")),
    file(join(h, ".claude", ".credentials.json")),
    ...masterKeyDirs(p.masterKeyFile, h, input.env, input.platform).map(dir),
  ];
  const seen = new Set<string>();
  return list.filter((e) => (seen.has(e.path) ? false : (seen.add(e.path), true)));
}

export function denyReadPaths(input: DenyReadInput): string[] {
  return denyReadEntries(input).map((e) => e.path);
}

/** 先建好的空文件里写什么：.json 写 `{}`（docker 等工具解析空文件会报错）；Codex 的 auth.json 留空（写 `{}` 会被当成"已用 ChatGPT 登录"）。 */
function placeholderFor(file: string, input: DenyReadInput): string {
  if (file === codexAuthFile(input)) return "";
  return file.endsWith(".json") ? "{}\n" : "";
}

/**
 * 用 elevated 之前要先建好的文件（docs/spikes/windows.md 4.1、D-166）：拒绝读取的路径如果是一个不存在的文件，
 * elevated 会在那里建一个同名目录，之后 npm、git 之类读它就坏了。主密钥文件这时已经存在；
 * 旧位置的主密钥不建（建出来的空文件会被当成要迁移的旧密钥）。
 */
export function denyReadFilesToCreate(input: DenyReadInput): { path: string; content: string }[] {
  const skip = new Set([input.paths.masterKeyFile, legacyMasterKeyFile(input.paths.dataDir)]);
  return denyReadEntries(input)
    .filter((e) => e.kind === "file" && !skip.has(e.path))
    .map((e) => ({ path: e.path, content: placeholderFor(e.path, input) }));
}

/**
 * 把不存在的文件建出来（父目录 mkdir -p，文件用 `wx` 打开，已经有了就不动）。返回这次新建的文件；
 * 有一个建不了（比如那里已经是个目录）就抛错，不能带着缺口用 elevated。
 */
export function ensureFilesExist(files: readonly { path: string; content: string }[]): string[] {
  const created: string[] = [];
  const problems: string[] = [];
  for (const f of files) {
    try {
      if (existsSync(f.path)) {
        if (!statSync(f.path).isFile()) problems.push(`${f.path} 不是文件`);
        continue;
      }
      mkdirSync(dirname(f.path), { recursive: true });
      writeFileSync(f.path, f.content, { flag: "wx", mode: 0o600 });
      created.push(f.path);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") continue;
      problems.push(`${f.path}：${(e as Error).message}`);
    }
  }
  if (problems.length > 0) throw new Error(`没能先建好拒绝读取的文件：${problems.join("；")}`);
  return created;
}

/** OpenDots 专用、可能放着主密钥的配置目录：当前系统的配置目录，以及 Linux 习惯的 ~/.config/opendots。 */
function masterKeyDirs(masterKeyFile: string, home: string, env: Readonly<Record<string, string | undefined>> | undefined, platform: NodeJS.Platform | undefined): string[] {
  const dirs = new Set([masterKeyConfigDir({ home, ...(env ? { env } : {}), ...(platform ? { platform } : {}) }), join(home, ".config", "opendots")]);
  return [...dirs].filter((d) => isInsideDir(d, masterKeyFile) || existsSync(d));
}
