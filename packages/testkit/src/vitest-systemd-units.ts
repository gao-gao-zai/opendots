// SPDX-License-Identifier: GPL-3.0-or-later
// vitest 的 setupFiles（根目录 vitest.config.ts）：每个测试文件跑完，停掉这个文件建的 systemd 单元。
// 开跑前给 OPENDOTS_TEST_UNIT_KEYS_FILE 一份空名单（S/process/linux.ts 的 TEST_UNIT_KEYS_ENV）：本进程和继承环境的子进程
// （服务端、助手）里的进程管理器第一次试 systemd 之前把实例键追加进去；文件里所有用例和它们自己的收尾跑完以后
// （setupFiles 里的 afterAll 最先登记、最后跑），照名单停掉 `opendots-<键>…` 的 slice、scope（systemd-units.ts）。
// 不继承环境的（假 ssh 后面的助手）由各自的收尾停（fake-remote.ts 的 dispose）。
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";
import { stopInstanceUnits, TEST_UNIT_KEYS_ENV } from "./systemd-units.ts";

const dir = mkdtempSync(join(tmpdir(), "opendots-test-units-"));
const file = join(dir, "keys");
writeFileSync(file, "");
process.env[TEST_UNIT_KEYS_ENV] = file;

afterAll(async () => {
  let text = "";
  try {
    text = readFileSync(file, "utf8");
  } catch {
    text = "";
  }
  const keys = text.split("\n").filter((k) => k !== "");
  if (keys.length > 0) await stopInstanceUnits(keys);
  if (process.env[TEST_UNIT_KEYS_ENV] === file) delete process.env[TEST_UNIT_KEYS_ENV];
  rmSync(dir, { recursive: true, force: true });
}, 60_000);
