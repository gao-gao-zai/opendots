// SPDX-License-Identifier: GPL-3.0-or-later
// 打进包的模块清单（m6-spec 9.1、9.2）：按 tsdown 产物的 .map 的 sources 找出每个模块的来源。
// 许可证清单（licenses.ts）和产物扫描（scan.ts）都从这里取，不按字符串猜。
//
// - sources 是相对 .map 所在目录的路径，这里一律换成绝对路径（正斜杠）。
// - 来自 npm 包的模块：路径里最后一个 /node_modules/ 后面是包名（带 @ 的取两段），包目录就是到包名为止，
//   版本取包目录里 package.json 的 version（pnpm 的 .pnpm/<名>@<版本>/ 目录名不可靠：有补丁、peer 后缀）。
// - 不在 node_modules 里的是我们自己的代码（packages/、scripts/）；虚拟模块（rolldown 的运行时等）不是路径，跳过。
import { readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";

/** .map 里我们用到的字段。 */
export interface SourceMapJson {
  sources: string[];
  mappings: string;
}

/** 一个产物的模块清单。 */
export interface BundleManifest {
  /** 产物文件名，比如 server.mjs。 */
  artifact: string;
  /** 每个来源的绝对路径（正斜杠）；虚拟模块为 null。下标和 .map 的 sources 一一对应。 */
  sources: (string | null)[];
  /** 产物每一行（下标 0 是第 1 行）出现的来源下标。 */
  lineSources: number[][];
}

/** 一个打进去的 npm 包。 */
export interface BundledPackage {
  name: string;
  version: string;
  /** 包目录（绝对路径，正斜杠）。 */
  dir: string;
  /** 在哪些产物里。 */
  artifacts: string[];
  /** package.json 的 license 字段（只用来显示，许可证原文另外取）。 */
  license: string | null;
}

const toSlash = (p: string): string => p.replaceAll("\\", "/");

/** 把 .map 的一个 source 换成绝对路径；不像路径的（虚拟模块）返回 null。 */
export function resolveSource(mapDir: string, source: string): string | null {
  if (source === "" || source.startsWith("\0") || (/^[a-z][a-z0-9+.-]*:/i.test(source) && !/^[a-z]:[\\/]/i.test(source))) return null;
  return toSlash(isAbsolute(source) ? source : resolve(mapDir, source));
}

/** 读一个产物的 .map，得到模块清单。 */
export function readManifest(mapFile: string, artifact: string): BundleManifest {
  const map = JSON.parse(readFileSync(mapFile, "utf8")) as SourceMapJson;
  return manifestFromMap(map, dirname(mapFile), artifact);
}

export function manifestFromMap(map: SourceMapJson, mapDir: string, artifact: string): BundleManifest {
  return {
    artifact,
    sources: map.sources.map((s) => resolveSource(mapDir, s)),
    lineSources: decodeLineSources(map.mappings),
  };
}

const B64 = new Map([..."ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"].map((c, i) => [c, i]));

/**
 * 解 source map v3 的 mappings，只取每一行出现了哪些来源下标（去重、按出现顺序）。
 * 每段是 1、4 或 5 个 Base64 VLQ：生成列、来源下标（相对上一段的增量，跨行累计）、原行、原列、名字。
 */
export function decodeLineSources(mappings: string): number[][] {
  const lines: number[][] = [];
  let current: number[] = [];
  let source = 0;
  let i = 0;
  const n = mappings.length;
  const readVlq = (): number => {
    let result = 0;
    let shift = 0;
    for (;;) {
      if (i >= n) throw new Error("mappings 在 VLQ 中间结束");
      const d = B64.get(mappings[i++] as string);
      if (d === undefined) throw new Error(`mappings 里有非法字符：${mappings[i - 1]}`);
      result += (d & 31) * 2 ** shift;
      shift += 5;
      if ((d & 32) === 0) break;
    }
    return result % 2 === 1 ? -Math.floor(result / 2) : result / 2;
  };
  while (i < n) {
    const c = mappings[i];
    if (c === ";") {
      lines.push(current);
      current = [];
      i++;
      continue;
    }
    if (c === ",") {
      i++;
      continue;
    }
    readVlq(); // 生成列
    if (i < n && mappings[i] !== "," && mappings[i] !== ";") {
      source += readVlq();
      readVlq(); // 原行
      readVlq(); // 原列
      if (i < n && mappings[i] !== "," && mappings[i] !== ";") readVlq(); // 名字
      if (!current.includes(source)) current.push(source);
    }
  }
  lines.push(current);
  return lines;
}

/** 来源路径所在的 npm 包目录（最后一个 /node_modules/ 之后的包名为止）；不是 npm 包返回 null。 */
export function packageRootOf(sourcePath: string): string | null {
  const p = toSlash(sourcePath);
  const at = p.lastIndexOf("/node_modules/");
  if (at < 0) return null;
  const rest = p.slice(at + "/node_modules/".length).split("/");
  const first = rest[0];
  if (first === undefined || first === "" || first === ".pnpm" || first === ".bin") return null;
  const nameParts = first.startsWith("@") ? rest.slice(0, 2) : rest.slice(0, 1);
  if (nameParts.length < (first.startsWith("@") ? 2 : 1)) return null;
  return `${p.slice(0, at)}/node_modules/${nameParts.join("/")}`;
}

/** 读 package.json 的方法（单测注入）。 */
export type ReadPackageJson = (dir: string) => { name?: unknown; version?: unknown; license?: unknown };

const defaultReadPackageJson: ReadPackageJson = (dir) => JSON.parse(readFileSync(`${dir}/package.json`, "utf8")) as Record<string, unknown>;

/** 从几个产物的清单里汇总打进去的 npm 包（按 名字@版本 去重、排序）。包目录里没有 package.json、没有名字或版本就报错。 */
export function bundledPackages(manifests: readonly BundleManifest[], readPkg: ReadPackageJson = defaultReadPackageJson): BundledPackage[] {
  const byRoot = new Map<string, BundledPackage>();
  for (const m of manifests) {
    for (const src of m.sources) {
      if (src === null) continue;
      const root = packageRootOf(src);
      if (root === null) continue;
      let pkg = byRoot.get(root);
      if (pkg === undefined) {
        const json = readPkg(root);
        if (typeof json.name !== "string" || typeof json.version !== "string") throw new Error(`${root}/package.json 没有 name 或 version`);
        pkg = { name: json.name, version: json.version, dir: root, artifacts: [], license: typeof json.license === "string" ? json.license : null };
        byRoot.set(root, pkg);
      }
      if (!pkg.artifacts.includes(m.artifact)) pkg.artifacts.push(m.artifact);
    }
  }
  // 同一个 名字@版本 可能在两个目录里（pnpm 的 peer 后缀不同）：合并成一项，许可证从第一个目录取。
  const byId = new Map<string, BundledPackage>();
  for (const pkg of byRoot.values()) {
    const id = `${pkg.name}@${pkg.version}`;
    const seen = byId.get(id);
    if (seen === undefined) byId.set(id, { ...pkg, artifacts: [...pkg.artifacts] });
    else for (const a of pkg.artifacts) if (!seen.artifacts.includes(a)) seen.artifacts.push(a);
  }
  return [...byId.values()].sort((a, b) => (a.name === b.name ? a.version.localeCompare(b.version) : a.name.localeCompare(b.name)));
}
