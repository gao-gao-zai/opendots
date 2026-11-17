// SPDX-License-Identifier: GPL-3.0-or-later
// 一代 Agent 进程怎么起（m4-spec 4.2、4.8、3.2、3.7、9.2）：命令和参数、启动目录、环境变量、要写进 home 的文件。
// 只算出计划，不写文件系统（只读启动文件开头一行，判断是不是 node 脚本）；落地在 driver.ts。
import { closeSync, openSync, readSync } from "node:fs";
import { isAbsolute, join, sep } from "node:path";
import type { AgentPreset, AgentRuntime, OpenSessionInput, RuntimeLevelLaunch } from "@opendots/contracts";
import { PRESET_LABEL } from "@opendots/contracts";
import { DSH_CREDENTIAL_FILES, DSH_INSTRUCTIONS_FILE, DSH_PATCH_FILE, dshPatchYaml, dshPermissionMode, isDshRuntime } from "./dsh.ts";

/** 档位没配置、配置对不上（m4-spec 3.7：只有填了的档位才算支持，不悄悄放宽）。 */
export class AcpLevelError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AcpLevelError";
  }
}

export interface LaunchPlan {
  command: string;
  args: string[];
  /** 启动目录：Agent 自己的空目录（dsh 会读启动目录下的 .env，acp 验证 5.1）。 */
  cwd: string;
  env: Record<string, string>;
  /** 智能体自己的状态目录（dsh 的 DSH_HOME）；通用 ACP 为 null。 */
  homeDir: string | null;
  /** 开会话前写进 home 的文件（dsh 的 patch、AGENTS.md）。 */
  files: { path: string; content: string }[];
  /** 开会话前从 home 里删掉的文件（dsh 能读的凭据文件）。 */
  removeFiles: string[];
  /** 档位设置（通用 ACP，m4-spec 3.7）；dsh 和没填设置的完全访问为 null。 */
  level: RuntimeLevelLaunch | null;
  isDsh: boolean;
}

const JS_ENTRY = /\.(?:m|c)?js$/i;
const NODE_SHEBANG = /^#!.*\bnode\b/;

/** 装在 node_modules 里、没有扩展名、开头是 `#!/usr/bin/env node` 的入口（有的 npm 包的 bin 就是这样）。 */
function isNodeScript(command: string): boolean {
  if (!isAbsolute(command) || !command.includes(`${sep}node_modules${sep}`)) return false;
  let fd: number | null = null;
  try {
    fd = openSync(command, "r");
    const buf = Buffer.alloc(128);
    const n = readSync(fd, buf, 0, buf.length, 0);
    return NODE_SHEBANG.test(buf.subarray(0, n).toString("utf8").split("\n")[0] ?? "");
  } catch {
    return false;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** 启动命令是 JS 入口（装到数据目录的 npm 包）时用附带的 node 跑它，不靠 PATH 里的 node。 */
export function resolveCommand(command: string, args: string[], nodePath: string): { command: string; args: string[] } {
  if (JS_ENTRY.test(command) || isNodeScript(command)) return { command: nodePath, args: [command, ...args] };
  return { command, args };
}

/** 两个逗号分隔的列表取并集（NO_PROXY：条目的设置不能把本机地址挤掉，m4-spec 9.3）。 */
function unionList(a: string | undefined, b: string | undefined): string {
  const out: string[] = [];
  for (const part of `${a ?? ""},${b ?? ""}`.split(",")) {
    const p = part.trim();
    if (p !== "" && !out.includes(p)) out.push(p);
  }
  return out.join(",");
}

/** 通用 ACP 这一档的设置：完全访问可以不填，其他档位没填就是不支持（m4-spec 3.7）。 */
export function levelFor(runtime: Pick<AgentRuntime, "launch">, preset: AgentPreset): RuntimeLevelLaunch | null {
  const lv = runtime.launch?.levels[preset];
  if (lv) return lv;
  if (preset === "full_access") return null;
  throw new AcpLevelError(`这个智能体条目没有配置「${PRESET_LABEL[preset]}」档位，OpenDots 不会悄悄放宽到别的档位`);
}

export interface PlanOptions {
  nodePath: string;
}

export function planLaunch(runtime: AgentRuntime, input: OpenSessionInput, opts: PlanOptions): LaunchPlan {
  const launch = runtime.launch;
  if (!launch || launch.command.trim() === "") throw new Error("这个 ACP 条目没有填启动命令");
  if (!input.stateDir) throw new Error("没有给 Agent 的状态目录（stateDir），ACP 智能体需要它");
  const isDsh = isDshRuntime(runtime);
  const cwd = join(input.stateDir, "launch");
  const homeDir = isDsh ? join(input.stateDir, "home") : null;

  // 环境变量：后台给的白名单 + 条目自己的（不含密钥）+ 档位的 + 这一种类的（m4-spec 4.2、9.3）。
  const env: Record<string, string> = { ...input.env };
  // dsh 不设私有临时目录（D-275：它的沙箱给每条命令一个 tmpfs 的 /tmp，私有临时目录在里面是只读的）。
  // 其他 ACP 条目照 m4-spec 9.3 保留后台给的私有临时目录（D-170）。
  if (isDsh) delete env.TMPDIR;
  Object.assign(env, launch.env);
  const level = isDsh ? null : levelFor(runtime, input.preset);
  if (level) Object.assign(env, level.env);

  const files: LaunchPlan["files"] = [];
  const removeFiles: string[] = [];
  let args: string[];
  if (isDsh && homeDir) {
    const patch = join(homeDir, DSH_PATCH_FILE);
    env.DSH_HOME = homeDir;
    env.DSH_AGENTS_HOME = homeDir;
    env.DSH_PERMISSION_MODE = dshPermissionMode(input.preset);
    env.DSH_TELEMETRY_DISABLED = "1";
    files.push({ path: patch, content: dshPatchYaml(input.preset) });
    files.push({ path: join(homeDir, DSH_INSTRUCTIONS_FILE), content: input.developerInstructions ? `${input.developerInstructions.trimEnd()}\n` : "" });
    for (const f of DSH_CREDENTIAL_FILES) removeFiles.push(join(homeDir, f));
    // launcher 的参数（--profile、--patch）要在最前面（acp 验证 4.1）。
    args = [...launch.args, "--patch", patch];
  } else {
    args = [...launch.args, ...(level?.args ?? [])];
  }

  // 模型接口（m4-spec 9.2）：走代理时密钥填令牌、地址填代理；关了代理时真密钥已经由后台按 secretEnv 放进 env。
  const api = runtime.modelApi;
  const keyEnv = isDsh ? "DEEPSEEK_API_KEY" : (api?.tokenEnv ?? null);
  const urlEnv = isDsh ? "DEEPSEEK_BASE_URL" : (api?.baseUrlEnv ?? null);
  if (input.modelApi) {
    if (keyEnv) env[keyEnv] = input.modelApi.token;
    if (urlEnv) env[urlEnv] = input.modelApi.baseUrl;
  } else if (api && urlEnv && env[urlEnv] === undefined) {
    env[urlEnv] = api.upstreamUrl;
  }

  for (const k of ["NO_PROXY", "no_proxy"]) {
    if (input.env[k] !== undefined || env[k] !== undefined) env[k] = unionList(input.env[k], env[k]);
  }

  const cmd = resolveCommand(launch.command, args, opts.nodePath);
  return { command: cmd.command, args: cmd.args, cwd, env, homeDir, files, removeFiles, level, isDsh };
}
