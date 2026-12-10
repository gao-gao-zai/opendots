// SPDX-License-Identifier: GPL-3.0-or-later
// Local instructions from repository-verified facts: README.zh-CN.md, D-329,
// remote/install-hints.ts (2026-11-29). No unverified installation scripts.
export function localInstallHints(platform: NodeJS.Platform): string[] {
  return [
    "本机安装与配置提示（只提供说明，不执行安装）：",
    "- 轻量助手随 OpenDots 自带。在设置 → 外部智能体选择模型及已录入的密钥，再启用；电脑任务验收前保持关闭。",
    "- Claude：在设置 → 外部智能体的 Claude 条目中，由用户点击安装锁定版本的 Agent SDK；使用安装包附带的 Node/npm，不需要另装 Node。模型密钥仍由用户在网页上填写。",
    "- Codex：仓库已核对 npm 安装命令 npm install -g @openai/codex；需要可写的 npm 全局目录。装好后由用户在自己的终端登录。",
    ...(platform === "win32" ? ["- Windows 的 Codex：npm 的 codex.cmd 不能直接作为入口。在设置中填包内原生 codex.exe 的完整路径（README.zh-CN.md、D-329）。"] : []),
    "- Git：参考 https://git-scm.com/downloads；当前本机发行版未核对时不提供系统安装命令。",
    ...(platform === "linux" ? ["- bubblewrap：参考 https://github.com/containers/bubblewrap；需要实际探测通过才算有系统沙箱，不自动执行 sudo 或安装脚本。"] : []),
    "- ACP：在设置 → 外部智能体从注册表添加或填写已经安装的本机命令；安装与权限由用户确认。",
  ];
}
