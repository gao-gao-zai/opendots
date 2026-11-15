// SPDX-License-Identifier: GPL-3.0-or-later
// 外部智能体的环境变量和拒绝读取的路径（4.4、D-134、D-162）。
import { join } from "node:path";
import type { Paths } from "../types.ts";
import { legacyMasterKeyFile } from "./master-key.ts";
import { codexHostEnv, proxyEnv, windowsCoreExtras } from "../workspace/sandbox.ts";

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

/**
 * 拒绝读取（D-134）：OpenDots 数据目录（worktree 除外）、主密钥文件（新位置和数据目录里的旧位置）、~/.ssh、Codex 的登录凭据、其他 CLI 的凭据。
 * 不整个拒绝 ~/.codex，Codex 自己要用里面的辅助文件。
 */
export function denyReadPaths(input: { paths: Paths; home: string; codexHome: string | null }): string[] {
  const h = input.home;
  const codexHome = input.codexHome ?? join(h, ".codex");
  const p = input.paths;
  // 数据目录里除了 worktree 以外的部分（worktree 就在数据目录下，是 Agent 干活的地方，不能整个拒绝）。
  const list = [
    p.dbFile,
    `${p.dbFile}-wal`,
    `${p.dbFile}-shm`,
    p.masterKeyFile,
    legacyMasterKeyFile(p.dataDir),
    p.outputsDir,
    p.reportsDir,
    p.logsDir,
    join(h, ".ssh"),
    join(codexHome, "auth.json"),
    join(h, ".aws"),
    join(h, ".azure"),
    join(h, ".config", "gcloud"),
    join(h, ".config", "gh"),
    join(h, ".docker", "config.json"),
    join(h, ".kube", "config"),
    join(h, ".netrc"),
    join(h, ".git-credentials"),
    join(h, ".npmrc"),
    join(h, ".pypirc"),
    join(h, ".gnupg"),
    join(h, ".claude", ".credentials.json"),
    join(h, ".config", "opendots"),
  ];
  return [...new Set(list)];
}
