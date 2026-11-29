// SPDX-License-Identifier: GPL-3.0-or-later
// 测试收尾：停掉测试建的 systemd 单元（slice、scope）。
// 平台的进程管理器（S/process/linux.ts）和服务器助手都按实例键建 `opendots-<键>.slice`（平台 git 在
// `opendots-<键>-platform.slice`，进程在 `opendots-<键>-<进程编号>.scope`）。测试用临时数据目录，每次一个新键，
// 模拟崩溃、SIGKILL 助手、不走正常关闭的测试都会把空 slice 留在 systemd 里，跑一次完整检查多出一批。
// 这里只停名字正好属于给定实例键的单元，别的一概不碰（开发版、正式版和别的测试的单元名字带的是别的键）。
// root 用系统的 systemd，否则用 --user（和 linux.ts 选的一样）。没有 systemd 时什么都不做。
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";

/**
 * 测试收尾的名单文件的环境变量，和 S/process/linux.ts 的 TEST_UNIT_KEYS_ENV 一样
 * （这里不引用 server，免得每个测试文件的准备都多加载一遍；systemd-units.test.ts 核对两边一致）。
 */
export const TEST_UNIT_KEYS_ENV = "OPENDOTS_TEST_UNIT_KEYS_FILE";

/** 实例键只许小写字母和数字（和 linux.ts 的校验一样）：横线在 slice 名字里表示层级，`opendots-<键>-` 这个前缀只属于这一个键。 */
const KEY_RE = /^[a-z0-9]{1,32}$/;

function systemctlPath(): string | null {
  if (process.platform !== "linux" || !existsSync("/run/systemd/system")) return null;
  for (const p of ["/usr/bin/systemctl", "/bin/systemctl"]) if (existsSync(p)) return p;
  return null;
}

function run(ctl: string, args: string[], env: NodeJS.ProcessEnv): Promise<{ ok: boolean; stdout: string }> {
  return new Promise((resolve) => {
    execFile(ctl, args, { env, timeout: 20_000 }, (err, stdout) => resolve({ ok: !err, stdout: String(stdout) }));
  });
}

/** 名字是不是属于这几个实例键的单元：`opendots-<键>.slice`，或 `opendots-<键>-….slice/.scope`。 */
export function isInstanceUnit(name: string, keys: ReadonlySet<string>): boolean {
  const m = /^opendots-([a-z0-9]{1,32})(?:\.slice|-[A-Za-z0-9_.@:-]+\.(?:slice|scope))$/.exec(name);
  return m !== null && keys.has(m[1]!);
}

/**
 * 停掉这几个实例键的 systemd 单元。停 slice 时它下面的 scope、平台的 slice 一起停（里面还有进程的一起结束）。
 * 返回停了的单元名。出错（没有 systemd、systemctl 失败）只是不停，不抛错：这是测试收尾。
 */
export async function stopInstanceUnits(keys: Iterable<string>): Promise<string[]> {
  const valid = new Set([...keys].filter((k) => KEY_RE.test(k)));
  if (valid.size === 0) return [];
  const ctl = systemctlPath();
  if (!ctl) return [];
  const uid = process.getuid?.() ?? 0;
  const scope = uid === 0 ? [] : ["--user"];
  const env: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin" };
  if (uid !== 0) {
    env.XDG_RUNTIME_DIR = process.env.XDG_RUNTIME_DIR ?? `/run/user/${uid}`;
    if (process.env.DBUS_SESSION_BUS_ADDRESS) env.DBUS_SESSION_BUS_ADDRESS = process.env.DBUS_SESSION_BUS_ADDRESS;
  }
  const patterns = [...valid].flatMap((k) => [`opendots-${k}.slice`, `opendots-${k}-*`]);
  const listed = await run(ctl, [...scope, "list-units", "--all", "--plain", "--no-legend", "--full", "--type=slice,scope", ...patterns], env);
  if (!listed.ok) return [];
  const names = [
    ...new Set(
      listed.stdout
        .split("\n")
        .map((l) => l.trim().split(/\s+/)[0] ?? "")
        .filter((n) => isInstanceUnit(n, valid)),
    ),
  ];
  if (names.length === 0) return [];
  await run(ctl, [...scope, "stop", "--", ...names], env);
  return names;
}
