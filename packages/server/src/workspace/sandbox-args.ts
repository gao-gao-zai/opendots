// SPDX-License-Identifier: GPL-3.0-or-later
// `codex sandbox` 的命令行（m1-spec 6.4，D-133、D-166、D-167、D-170）：纯函数，不碰文件、进程。
// 本机的项目检查（sandbox.ts）和服务器上助手的沙箱探测（m7-spec 8.3，remote-helper 的 platform/sandbox.ts）共用这一份，
// 两边的权限配置、环境策略逐字相同。

export type SandboxPreset = "read_only" | "workspace_write";

export const SANDBOX_PROFILE = "opendots_check";

/** TOML 基本字符串（JSON 的转义规则是它的子集）。 */
export function tomlString(s: string): string {
  return JSON.stringify(s);
}

export function tomlInlineTable(obj: Record<string, string>): string {
  return `{${Object.entries(obj)
    .map(([k, v]) => `${tomlString(k)}=${tomlString(v)}`)
    .join(", ")}}`;
}

/**
 * 权限配置：只读继承 :read-only，工作区可写继承 :workspace，加上拒绝读取和联网开关（4.6）。
 * restrictSlashTmp：/tmp 改为只读（D-170），临时文件写进私有的 TMPDIR（`:tmpdir` 仍可写）。
 */
export function permissionProfileToml(preset: SandboxPreset, network: boolean, denyRead: readonly string[], restrictSlashTmp = false): string {
  const parts = [`extends=${tomlString(preset === "read_only" ? ":read-only" : ":workspace")}`];
  const fs = denyRead.map((p) => `${tomlString(p)}="deny"`);
  if (restrictSlashTmp && preset === "workspace_write") fs.push(`":slash_tmp"="read"`);
  if (fs.length > 0) parts.push(`filesystem={${fs.join(", ")}}`);
  parts.push(`network={enabled=${network ? "true" : "false"}}`);
  return `{${parts.join(", ")}}`;
}

/** D-167：沙箱里不留代理、Codex 和 OpenDots 自己的变量（联网时代理用 set 显式补上）。 */
export const SANDBOX_ENV_EXCLUDE = ["*_PROXY", "CODEX_*", "OPENDOTS_*"];

export interface SandboxArgsInput {
  cwd: string;
  commandLine: string;
  preset: SandboxPreset;
  network: boolean;
  denyRead: readonly string[];
  /** 沙箱里的命令能看到的额外变量。 */
  env?: Record<string, string>;
  /** 额外的 -c 配置，比如 Windows 上的 `windows.sandbox="mxc"`（D-164）。 */
  extraConfig?: readonly string[];
  platform?: NodeJS.Platform;
  /** /tmp 改为只读（D-170）。 */
  restrictSlashTmp?: boolean;
}

/**
 * Windows 上命令前面加的一段（WIN-09）：Windows PowerShell 5.1 被重定向时按 OEM 代码页输出（简体中文系统是 936），
 * 服务按 UTF-8 解码，中文的报错就成了乱码；这里改成不带 BOM 的 UTF-8。没有控制台时设它会抛错（.NET Framework 要调
 * SetConsoleOutputCP），所以包 try。副作用：PowerShell 解码它截获的原生程序输出时也按 UTF-8，node、git 这样的正好；
 * 少数按 OEM 代码页输出的老程序（cmd 的内置命令之类）反而成了乱码。
 */
export const WINDOWS_PS_UTF8_PREFIX = "try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch {}; ";

/**
 * 跑命令用的 shell。Windows 上是 Windows PowerShell 5.1：
 * - `-ExecutionPolicy Bypass`（WIN-01）：Windows 客户端默认的执行策略是 Restricted，npm、npx 和 npm 全局装的 pnpm、tsc 之类
 *   先解析到同目录的 .ps1 shim，会被拦下（"running scripts is disabled on this system"）。elevated 下命令以沙箱账户跑，
 *   你给自己账户设的 CurrentUser 策略也不管用。执行策略不是安全边界（Microsoft 文档 about_Execution_Policies），
 *   这里跑的本来就是沙箱里的不可信命令，设成 Bypass 不降低安全性。组策略设的 MachinePolicy、UserPolicy 仍然盖过它，
 *   那样的机器上 .ps1 照样被拦，就绪检查会报出来（sandbox-probe.ts）。命令里再起的 powershell 靠环境变量
 *   PSExecutionPolicyPreference 继承（windowsCoreExtras）。
 * - 命令前面加 WINDOWS_PS_UTF8_PREFIX（WIN-09）。
 */
export function shellFor(platform: NodeJS.Platform, commandLine: string): string[] {
  return platform === "win32"
    ? ["powershell", "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", `${WINDOWS_PS_UTF8_PREFIX}${commandLine}`]
    : ["sh", "-c", commandLine];
}

export function sandboxArgs(input: SandboxArgsInput): string[] {
  const c = (kv: string) => ["-c", kv];
  return [
    "sandbox",
    "-C",
    input.cwd,
    ...c(`permissions.${SANDBOX_PROFILE}=${permissionProfileToml(input.preset, input.network, input.denyRead, input.restrictSlashTmp ?? false)}`),
    ...c(`shell_environment_policy.inherit="core"`),
    ...c(`shell_environment_policy.ignore_default_excludes=false`),
    ...c(`shell_environment_policy.exclude=[${SANDBOX_ENV_EXCLUDE.map(tomlString).join(", ")}]`),
    ...(input.env && Object.keys(input.env).length > 0 ? c(`shell_environment_policy.set=${tomlInlineTable(input.env)}`) : []),
    ...(input.extraConfig ?? []).flatMap(c),
    "-P",
    SANDBOX_PROFILE,
    "--",
    ...shellFor(input.platform ?? process.platform, input.commandLine),
  ];
}
