// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 153、154、158（m5-spec 第 10 节，E2）共用的小工具：数据目录服务的 DataDirContext（配置目录、主密钥位置都在临时目录里，
// 绝不碰真的 ~/.config）、在另一个数据目录上接着起服务（main.ts 的循环做的事）、建一个 worktree 工作区。
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { OpenDotsOptions } from "@opendots/server";
import type { DataDirContext } from "../../server/src/runtime/data-dir/service.ts";
import { Scenario, type ScenarioOptions } from "../src/index.ts";

export interface MoveEnv {
  /** 指针、搬家记录放在这里。 */
  configDir: string;
  /** requestExit 收到的原因。 */
  exits: string[];
  /** perDirKey 时按数据目录区分的主密钥文件（像 D-171 的默认位置）。 */
  keyFor(dataDir: string): string;
  ctx(o?: { source?: DataDirContext["source"]; hooks?: DataDirContext["hooks"] }): DataDirContext;
  cleanup(): void;
}

/**
 * perDirKey：主密钥按数据目录区分（D-171 的默认位置），搬家时要复制、删旧目录时要删；
 * 不给时所有数据目录用场景的同一个主密钥文件（像设了 OPENDOTS_MASTER_KEY_FILE）。
 */
export function moveEnv(o: { perDirKey?: boolean } = {}): MoveEnv {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "od-e2-cfg-")));
  const exits: string[] = [];
  const keyFor = (dataDir: string) => join(root, "keys", basename(dataDir), "master.key");
  return {
    configDir: join(root, "config"),
    exits,
    keyFor,
    ctx: (c = {}) => ({
      configDir: join(root, "config"),
      source: c.source ?? "default",
      // 不按目录区分时：新服务的主密钥由 masterKeyFile 选项给（场景的那一个），这里只用来算"旧目录对应的"（同一个）
      masterKeyFileFor: o.perDirKey ? keyFor : () => join(root, "unused", "master.key"),
      masterKeyFromEnv: !o.perDirKey,
      requestExit: (r) => exits.push(r),
      ...(c.hooks ? { hooks: c.hooks } : {}),
    }),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

/**
 * 旧服务已经停了：在 dataDir 上起下一个服务（同一个项目目录、假模型、时钟），临时目录交给它管。
 * extra 给新服务的假 Codex 脚本（不给就没有脚本）。
 */
export async function startAt(prev: Scenario, dataDir: string, app: Partial<OpenDotsOptions>, extra: Pick<ScenarioOptions, "script" | "fakeCodex"> = {}): Promise<Scenario> {
  const next = await Scenario.create({ dataDir, repo: prev.repo, model: prev.model, info: prev.info, clock: prev.clock ?? "real", app, ...extra });
  next.ownsRoot = prev.ownsRoot;
  prev.ownsRoot = false;
  if (prev.dotId) next.dotId = prev.dotId;
  next.dots = { ...prev.dots };
  return next;
}

/** Dot 要一个 worktree 工作区，等它建好。 */
export async function worktree(s: Scenario, shortName: string): Promise<{ id: string; path: string }> {
  const r = (await s.run("dot", { type: "workspace.request", payload: { dotId: s.dotId, projectId: s.projectId, kind: "worktree", shortName } })) as { workspaceId: string };
  await s.until(`worktree ${shortName} 建好`, () => s.get("workspaces", r.workspaceId).status === "ready");
  return { id: r.workspaceId, path: s.get("workspaces", r.workspaceId).path };
}
