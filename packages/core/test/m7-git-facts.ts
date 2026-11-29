// SPDX-License-Identifier: GPL-3.0-or-later
// 服务器上的项目要 git 2.38 以上才能登记（contracts 的 remoteGitProblem，m7-spec 第 20 节第 5 题）。
// 测试里不关心别的事实时，把这一份并进机器的 facts（按需 `as unknown as MachineFacts`）。
export const GIT_OK_FACTS = {
  programs: { node: null, npm: null, git: { path: "/usr/bin/git", version: "2.43.0" }, codex: null, claude: null, bwrap: null },
} as const;
