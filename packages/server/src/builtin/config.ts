// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { RuntimeBuiltin, type ModelRef } from "@opendots/contracts";

/** Only configuration references are persisted; plaintext credentials stay in the platform. */
export async function sessionConfig(input: {
  stateDir: string | null;
  resume: boolean;
  current: RuntimeBuiltin | null;
  model: string | null;
  reasoning: string | null;
}): Promise<RuntimeBuiltin> {
  const file = input.stateDir ? path.join(input.stateDir, "builtin-config.json") : null;
  if (input.resume) {
    if (!file) throw new Error("恢复轻量助手缺少配置快照目录");
    // Missing or corrupt snapshots must never silently switch providers or limits.
    const saved = JSON.parse(await readFile(file, "utf8"));
    if (saved.version !== 1) throw new Error("轻量助手配置快照版本不受支持");
    return RuntimeBuiltin.parse(saved.config);
  }
  const config = RuntimeBuiltin.parse(input.current);
  if (config.model) {
    const model: ModelRef = { ...config.model };
    if (input.model) model.modelId = input.model;
    if (input.reasoning !== null) model.reasoning = input.reasoning;
    config.model = model;
  }
  if (file) {
    await mkdir(input.stateDir!, { recursive: true });
    const tmp = `${file}.${randomUUID()}.tmp`;
    await writeFile(tmp, JSON.stringify({ version: 1, config }), { mode: 0o600 });
    await rename(tmp, file);
  }
  return config;
}
