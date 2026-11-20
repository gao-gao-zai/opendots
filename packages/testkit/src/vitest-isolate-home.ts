// SPDX-License-Identifier: GPL-3.0-or-later
// vitest 的 setupFiles（根目录 vitest.config.ts）：每个测试进程开跑之前把 HOME 换成临时目录，
// 去掉指到真主目录的 XDG_*、CODEX_HOME、CLAUDE_CONFIG_DIR、git 全局配置（test-home.ts 的 isolateProcessHome）。
// 场景自己另给一个干净的主目录（scenario.ts）；这一层兜住没传 hostEnv、直接继承 process.env 的单测和子进程（git、codex）。
import { isolateProcessHome } from "./test-home.ts";

isolateProcessHome();
