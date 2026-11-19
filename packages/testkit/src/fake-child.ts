// SPDX-License-Identifier: GPL-3.0-or-later
// 假智能体经进程管理器起的那个"睡觉的 node"（FakeCodex、假 runner、假 ACP、假 Codex app-server 共用）。
// 以前它只靠 setInterval 一直睡：测试进程被杀掉（工具超时、vitest 工作进程退出）时，它在 systemd 的 scope 或自建的 cgroup 里
// 活下来，父进程变成 1，一直不退（机器上攒过两百多个）。现在每半秒看一眼父进程，父进程没了（ppid 变了，或者已经是 1）就自己退出。
// 测试进程还活着时（模拟崩溃 `stop({crash: true})` 故意不结束子进程，留给重启的残留清理）行为和以前一样。

/** 父进程没了就退出；同时让事件循环一直活着（代替原来的 setInterval(() => {}, 3600_000)）。 */
export const FAKE_CHILD_PARENT_WATCH = `const __odParent = process.ppid; setInterval(() => { if (process.ppid !== __odParent || process.ppid === 1) process.exit(0); }, 500);`;

/** 读到 crash 以退出码 1 退出，否则一直睡（FakeCodex、假 Codex app-server）。 */
export const FAKE_CHILD_SRC = `process.stdin.on("data", (d) => { if (String(d).includes("crash")) process.exit(1); }); ${FAKE_CHILD_PARENT_WATCH}`;
