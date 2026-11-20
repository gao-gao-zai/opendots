// SPDX-License-Identifier: GPL-3.0-or-later
// 主密钥文件和数据目录分开放（design 10.2、D-78 第 2 点）：场景里主密钥不在数据目录下，重启后已保存的密钥照样能解开；
// 旧版本留在数据目录里的主密钥，启动时搬走；新旧两份不一样时拒绝启动。
import { existsSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { Scenario, scenarioMasterKeyFile } from "../src/index.ts";
import { isInRealHome } from "../src/test-home.ts";

let s: Scenario | null = null;
const scratch: string[] = [];
afterEach(async () => {
  await s?.close();
  s = null;
  for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true });
});

function newRoot(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "opendots-s33-")));
  scratch.push(root);
  return root;
}

async function putSecret(sc: Scenario, name: string, value: string): Promise<void> {
  await sc.run("user", { type: "secret.put", payload: { name, ...sc.app.vault.encrypt(value) } });
}

test("场景 34：主密钥文件在数据目录外面，重启后已保存的密钥照样能解开", async () => {
  const root = newRoot();
  s = await Scenario.create({ bare: true, dataDir: join(root, "data") });
  const keyFile = s.app.paths.masterKeyFile;
  expect(keyFile).toBe(scenarioMasterKeyFile(root));
  expect(keyFile.startsWith(join(root, "data"))).toBe(false);
  expect(isInRealHome(keyFile)).toBe(false);
  await putSecret(s, "DEMO_TOKEN", "demo-token-value-0123456789");
  expect(existsSync(keyFile)).toBe(true);
  expect(existsSync(join(s.dataDir, "master.key"))).toBe(false);
  if (process.platform !== "win32") expect(statSync(keyFile).mode & 0o777).toBe(0o600);

  s = await s.restart();
  expect(s.app.paths.masterKeyFile).toBe(keyFile);
  expect(s.app.vault.reveal("DEMO_TOKEN")).toBe("demo-token-value-0123456789");
});

test("场景 34：旧版本放在数据目录里的主密钥，启动时搬到单独的位置，密钥仍能解开", async () => {
  const root = newRoot();
  s = await Scenario.create({ bare: true, dataDir: join(root, "data") });
  await putSecret(s, "DEMO_TOKEN", "old-layout-secret-value");
  const keyFile = s.app.paths.masterKeyFile;
  const original = readFileSync(keyFile);
  const repo = s.repo;
  await s.close();
  s = null;
  // 模拟旧版本的布局：主密钥在数据目录里，新位置还没有。
  const legacy = join(root, "data", "master.key");
  renameSync(keyFile, legacy);

  s = await Scenario.create({ bare: true, dataDir: join(root, "data"), repo });
  expect(existsSync(legacy)).toBe(false);
  expect(readFileSync(keyFile).equals(original)).toBe(true);
  expect(s.app.vault.reveal("DEMO_TOKEN")).toBe("old-layout-secret-value");
});

test("场景 34：数据目录里和单独位置各有一份不同的主密钥：拒绝启动，两份都不动", async () => {
  const root = newRoot();
  s = await Scenario.create({ bare: true, dataDir: join(root, "data") });
  await putSecret(s, "DEMO_TOKEN", "conflict-secret-value");
  const keyFile = s.app.paths.masterKeyFile;
  const current = readFileSync(keyFile);
  const repo = s.repo;
  await s.close();
  s = null;
  const legacy = join(root, "data", "master.key");
  const other = Buffer.alloc(32, 7);
  writeFileSync(legacy, other, { mode: 0o600 });

  await expect(Scenario.create({ bare: true, dataDir: join(root, "data"), repo })).rejects.toThrow(/主密钥文件冲突.*拒绝启动/);
  expect(readFileSync(keyFile).equals(current)).toBe(true);
  expect(readFileSync(legacy).equals(other)).toBe(true);
});
