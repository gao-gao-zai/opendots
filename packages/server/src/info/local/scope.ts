// SPDX-License-Identifier: GPL-3.0-or-later
// 本地读取的范围（m2-spec 4.3 第 3 条"根目录""开始时重新核对"，第 12 节第 30 题）。
// 根目录在登记时算好存进 InfoTask.scope（D 块）；这里在任务开始时重新核对一遍，再按 scope.paths 进一步限定。
import type { InfoTask, Settings } from "@opendots/contracts";
import { workspaceOrderProblem, type StateView } from "@opendots/core";
import { compileGlob, type GlobMatcher } from "./glob.ts";
import { innermostRoot, isWithin, pathApi, pathStringProblem, relPosix } from "./paths.ts";

/** 开始时核对不过：运行器按失败处理，把 message 写进 failure（排队期间工作区被删、项目解绑等）。 */
export class InfoScopeError extends Error {
  override readonly name = "InfoScopeError";
}

/**
 * 任务开始时重新核对范围（4.3 第 3 条）：返回不能开始的原因，可以开始时返回 null。
 * - 专业 Dot：每个工作区还在、是 `ready`、还属于这个 Dot 绑定的项目、路径没变；根目录和工作区一一对应。
 * - 总 Dot：不读工作区；每个根目录还在 `settings.info.allowedDirs` 里（等于其中一项或在它下面）。
 * 排队期间工作区可能被清理、路径可能被新的工作区复用（m1-impl-notes 第 1 节），你也可能把项目从 Dot 解绑了。
 */
export function localScopeProblem(
  task: InfoTask,
  store: Pick<StateView, "get">,
  settings: Settings,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (task.mode !== "local") return "不是本地模式的任务";
  const dot = store.get("dots", task.dotId);
  if (!dot) return "发起它的 Dot 已经不存在";
  const roots = task.scope.roots;
  if (roots.length === 0) return "没有可读的根目录";
  const api = pathApi(platform);
  for (const r of roots) {
    const bad = pathStringProblem(r, platform);
    if (bad) return `根目录 ${r} 不能读：${bad}`;
    if (!api.isAbsolute(r)) return `根目录 ${r} 不是绝对路径`;
  }
  const same = (a: string, b: string) => isWithin(a, b, platform) && isWithin(b, a, platform);
  if (dot.role === "chief") {
    if (task.scope.workspaceIds.length > 0) return "总 Dot 不能读工作区";
    const allowed = settings.info.allowedDirs;
    for (const r of roots) {
      if (!allowed.some((d) => api.isAbsolute(d) && isWithin(d, r, platform))) return `${r} 已经不在允许总 Dot 读取的目录里`;
    }
    return null;
  }
  const wsIds = task.scope.workspaceIds;
  if (wsIds.length === 0) return "没有选定工作区";
  const projects = new Set(dot.projectIds);
  const wsPaths: string[] = [];
  for (const id of wsIds) {
    const ws = store.get("workspaces", id);
    if (!ws) return `工作区 ${id} 已经不存在`;
    const mismatch = workspaceOrderProblem(store, id, task.workOrderId, task.dotId);
    if (mismatch) return mismatch;
    if (ws.status !== "ready") return `工作区 ${id} 现在是 ${ws.status}，不是 ready`;
    if (!projects.has(ws.projectId)) return `工作区 ${id} 所属的项目已经不归这个 Dot 管`;
    if (!roots.some((r) => same(r, ws.path))) return `工作区 ${id} 的路径变了（现在是 ${ws.path}）`;
    wsPaths.push(ws.path);
  }
  for (const r of roots) if (!wsPaths.some((p) => same(p, r))) return `根目录 ${r} 不是选定工作区的目录`;
  return null;
}

const GLOB_CHARS = /[*?[\]{}]/;

interface ScopeRule {
  /** 相对根目录、用 / 分隔，不带首尾的 /。 */
  pattern: string;
  glob: boolean;
  /**
   * 没有 / 的 glob 按文件名匹配：只拿路径的最后一段（文件名）去比，文件在哪一层都行；上级目录的名字不算，
   * 所以 "*.md" 选中 a/b/readme.md，不选中 x.md/secret.txt。和 dot/glob.ts 的规则写法一致（不含 / 的取文件名比）。
   */
  basename: boolean;
  /** glob 里第一个通配段之前的部分（目录导航用）。 */
  prefix: string;
  /** glob 的匹配函数（glob.ts，不用会回溯爆炸的 matchesGlob）。 */
  match: GlobMatcher | null;
}

/**
 * `scope.paths` 的进一步限定（4.2）：专业 Dot 写相对工作区根目录的路径或 glob；总 Dot 写 allowedDirs 下的路径（绝对路径
 * 只对包含它的那个根目录生效）。为空时不限定。目录给"整个在范围里"和"只是通往范围的上级"两种结果，后者列目录时只列出通往范围的项。
 */
export class ScopeFilter {
  private readonly rules: ScopeRule[][];
  private readonly platform: NodeJS.Platform;
  /** 给了限定（哪怕一条都用不上）：用不上的写法（带 ..、不在任何根目录下、glob 太复杂）不放宽，一律什么都不匹配。 */
  private readonly limited: boolean;

  constructor(paths: readonly string[], roots: readonly string[], platform: NodeJS.Platform) {
    this.platform = platform;
    const api = pathApi(platform);
    this.rules = roots.map(() => []);
    this.limited = paths.some((p) => p.trim() !== "");
    for (const raw of paths) {
      const p = raw.trim();
      if (p === "") continue;
      let targets: number[];
      let rel: string;
      if (api.isAbsolute(p)) {
        // 根目录套在一起时，只对最里面那个根目录生效（innermostRoot）
        const i = innermostRoot(roots, p, platform);
        if (i < 0) continue;
        targets = [i];
        rel = relPosix(roots[i]!, p, platform);
      } else {
        targets = roots.map((_, i) => i);
        rel = p;
      }
      rel = rel.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
      if (platform === "win32") rel = rel.toLowerCase();
      if (rel.split("/").includes("..")) continue;
      const glob = GLOB_CHARS.test(rel);
      let match: GlobMatcher | null = null;
      if (glob) {
        try {
          match = compileGlob(rel);
        } catch {
          continue; // 太复杂的 glob：这条不生效（limited 仍为 true，不会因此放宽）
        }
      }
      const segs = rel.split("/");
      const firstGlob = segs.findIndex((s) => GLOB_CHARS.test(s));
      const rule: ScopeRule = {
        pattern: rel === "." ? "" : rel,
        glob,
        basename: glob && !rel.includes("/"),
        prefix: glob ? segs.slice(0, Math.max(0, firstGlob)).join("/") : rel,
        match,
      };
      for (const t of targets) this.rules[t]!.push(rule);
    }
  }

  get active(): boolean {
    return this.limited;
  }

  private norm(rel: string): string {
    return this.platform === "win32" ? rel.toLowerCase() : rel;
  }

  /** 这个文件（或目录）整个在范围里。 */
  covers(root: number, relIn: string): boolean {
    const rules = this.rules[root] ?? [];
    if (!this.active) return true;
    const rel = this.norm(relIn);
    return rules.some((r) => {
      if (r.pattern === "") return true;
      if (!r.glob) return rel === r.pattern || rel.startsWith(r.pattern + "/");
      const m = r.match!;
      if (r.basename) return m(rel.slice(rel.lastIndexOf("/") + 1));
      // 本身匹配，或者某一层上级目录匹配（"src/*" 选中的目录下面的文件也算）。
      const segs = rel.split("/");
      for (let i = segs.length; i >= 1; i--) if (m(segs.slice(0, i).join("/"))) return true;
      return false;
    });
  }

  /** 目录：`inside` 整个在范围里；`ancestor` 是通往范围的上级（只能看它下面通往范围的项）；`no` 不相干。 */
  dir(root: number, relIn: string): "inside" | "ancestor" | "no" {
    if (this.covers(root, relIn)) return "inside";
    const rel = this.norm(relIn);
    const rules = this.rules[root] ?? [];
    const leads = rules.some((r) => {
      if (r.basename) return true; // 按文件名匹配：任何目录下都可能有匹配的文件（目录本身的名字匹配不算把整个目录选进来）
      if (rel === "") return true;
      if (r.prefix.startsWith(rel + "/") || r.prefix === rel) return true;
      // glob 的通配部分可能落在这个目录下面
      return r.glob && (r.prefix === "" || rel.startsWith(r.prefix + "/"));
    });
    return leads ? "ancestor" : "no";
  }
}
