// SPDX-License-Identifier: GPL-3.0-or-later
// 测试收尾停 systemd 单元（m7 F2）：只停给定实例键的 slice、scope，别的键的不碰；进程管理器试 systemd 之前把实例键记进名单。
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { instanceKey } from "@opendots/server/process/backend";
import { createLinuxBackend, TEST_UNIT_KEYS_ENV as SERVER_ENV } from "@opendots/server/process/linux";
import { isInstanceUnit, stopInstanceUnits, TEST_UNIT_KEYS_ENV } from "../src/systemd-units.ts";

const uid = process.getuid?.() ?? 0;
const userFlag = uid === 0 ? [] : ["--user"];
const busEnv: NodeJS.ProcessEnv = {
  PATH: "/usr/bin:/bin",
  ...(uid === 0 ? {} : { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? `/run/user/${uid}` }),
};
const systemdRun = ["/usr/bin/systemd-run", "/bin/systemd-run"].find((p) => existsSync(p));
const systemctl = ["/usr/bin/systemctl", "/bin/systemctl"].find((p) => existsSync(p));
const haveSystemd = process.platform === "linux" && existsSync("/run/systemd/system") && systemdRun !== undefined && systemctl !== undefined;

function exec(file: string, args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => execFile(file, args, { env: busEnv, timeout: 20_000 }, (err, stdout, stderr) => resolve({ ok: !err, stdout: String(stdout), stderr: String(stderr) })));
}

/** 这个实例键下现在还在的单元。 */
async function unitsOf(key: string): Promise<string[]> {
  const r = await exec(systemctl!, [...userFlag, "list-units", "--all", "--plain", "--no-legend", "--full", `opendots-${key}.slice`, `opendots-${key}-*`]);
  return r.stdout
    .split("\n")
    .map((l) => l.trim().split(/\s+/)[0] ?? "")
    .filter((n) => n !== "");
}

/** 照进程管理器的样子建一个实例的 slice：在 `opendots-<键>.slice` 里起一个马上退出的 scope，slice 留下。 */
async function makeSlice(key: string): Promise<boolean> {
  const r = await exec(systemdRun!, [...userFlag, "--scope", "--quiet", "--collect", `--unit=opendots-${key}-t${randomBytes(3).toString("hex")}.scope`, `--slice=opendots-${key}.slice`, "/bin/true"]);
  return r.ok;
}

const newKey = () => `t${randomBytes(4).toString("hex")}`;

describe("测试收尾停 systemd 单元", () => {
  it("名单文件的环境变量两边一致", () => {
    expect(TEST_UNIT_KEYS_ENV).toBe(SERVER_ENV);
    // setupFiles 已经给了这个测试文件一份名单
    expect(process.env[TEST_UNIT_KEYS_ENV]).toMatch(/opendots-test-units-.*keys$/);
  });

  it("只认正好属于给定实例键的单元名", () => {
    const keys = new Set(["abc1", "r0011aabb"]);
    expect(isInstanceUnit("opendots-abc1.slice", keys)).toBe(true);
    expect(isInstanceUnit("opendots-abc1-platform.slice", keys)).toBe(true);
    expect(isInstanceUnit("opendots-abc1-prc_0f3a.scope", keys)).toBe(true);
    expect(isInstanceUnit("opendots-abc1-probe-1a2b3c4d.scope", keys)).toBe(true);
    expect(isInstanceUnit("opendots-r0011aabb.slice", keys)).toBe(true);
    // 别的键（前缀相同也不算）、父 slice、别的类型
    expect(isInstanceUnit("opendots-abc12.slice", keys)).toBe(false);
    expect(isInstanceUnit("opendots-abc12-platform.slice", keys)).toBe(false);
    expect(isInstanceUnit("opendots-ab.slice", keys)).toBe(false);
    expect(isInstanceUnit("opendots.slice", keys)).toBe(false);
    expect(isInstanceUnit("opendots-abc1.service", keys)).toBe(false);
    expect(isInstanceUnit("opendots-abc1-x.service", keys)).toBe(false);
    expect(isInstanceUnit("xopendots-abc1.slice", keys)).toBe(false);
  });

  it("不合格的实例键不去问 systemd", async () => {
    expect(await stopInstanceUnits(["", "a-b", "*", "ABC", "a".repeat(33)])).toEqual([]);
  });

  it.runIf(haveSystemd)("停掉给定键的 slice 和它下面的单元，别的键的照旧留着", async () => {
    const mine = newKey();
    const other = newKey();
    try {
      if (!(await makeSlice(mine)) || !(await makeSlice(other))) return; // 这台机器上 systemd-run 用不了（比如没有用户实例）
      expect(await unitsOf(mine)).toContain(`opendots-${mine}.slice`);
      const stopped = await stopInstanceUnits([mine]);
      expect(stopped).toContain(`opendots-${mine}.slice`);
      expect(stopped.every((n) => isInstanceUnit(n, new Set([mine])))).toBe(true);
      expect(await unitsOf(mine)).toEqual([]);
      expect(await unitsOf(other)).toContain(`opendots-${other}.slice`);
    } finally {
      await stopInstanceUnits([mine, other]);
    }
    expect(await unitsOf(other)).toEqual([]);
  });

  it.runIf(process.platform === "linux")("进程管理器试 systemd 之前把实例键记进名单", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "odunits-"));
    const key = instanceKey(dataDir);
    try {
      const backend = createLinuxBackend({ dataDir, logger: { warn: () => {}, error: () => {}, info: () => {} } });
      const strategy = await backend.strategy();
      const listed = readFileSync(process.env[TEST_UNIT_KEYS_ENV]!, "utf8").split("\n");
      if (strategy === "systemd") expect(listed).toContain(key);
      await backend.releaseInstance?.();
    } finally {
      await stopInstanceUnits([key]);
      await rm(dataDir, { recursive: true, force: true });
    }
    if (haveSystemd) expect(await unitsOf(key)).toEqual([]);
  });
});
