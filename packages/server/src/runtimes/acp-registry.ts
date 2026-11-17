// SPDX-License-Identifier: GPL-3.0-or-later
// ACP 官方注册表（m4-spec 4.7）：你在网页上点"从注册表添加"时才拉，不定时拉。拉取是一次普通的网络请求，不调模型。
// fetch 由调用方注入（测试用假的，不连外网）。
import { z } from "zod";

export const ACP_REGISTRY_URL = "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json";

const Env = z.record(z.string(), z.string()).catch({});
const Args = z.array(z.string()).catch([]);

const PackageDist = z.object({
  package: z.string().min(1),
  args: Args.default([]),
  env: Env.default({}),
});

const BinaryTarget = z.object({
  /** 只认 https 的下载地址。 */
  archive: z.string().url().refine((u) => u.startsWith("https://"), "下载地址不是 https"),
  /** 有的发布没有 sha256（m4-spec 4.7：要你在网页上确认一次）。 */
  sha256: z
    .string()
    .regex(/^[0-9a-fA-F]{64}$/)
    .transform((s) => s.toLowerCase())
    .nullable()
    .default(null),
  cmd: z.string().min(1),
  args: Args.default([]),
  env: Env.default({}),
});
export type AcpBinaryTarget = z.infer<typeof BinaryTarget>;

/** binary 按平台逐个解析：格式不对的平台（比如 sha256 不是 64 位十六进制）整个丢掉，不当成"没有校验和"。 */
const BinaryTargets = z.record(z.string(), z.unknown()).transform((raw) => {
  const out: Record<string, AcpBinaryTarget> = {};
  for (const [key, value] of Object.entries(raw)) {
    const t = BinaryTarget.safeParse(value);
    if (t.success) out[key] = t.data;
  }
  return out;
});

const Distribution = z.object({
  npx: PackageDist.optional().catch(undefined),
  uvx: PackageDist.optional().catch(undefined),
  binary: BinaryTargets.optional().catch(undefined),
});
export type AcpDistribution = z.infer<typeof Distribution>;

const RawEntry = z.object({
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/),
  name: z.string().min(1),
  version: z.string().min(1),
  description: z.string().catch("").default(""),
  repository: z.string().nullable().catch(null).default(null),
  website: z.string().nullable().catch(null).default(null),
  authors: z.array(z.string()).catch([]).default([]),
  license: z.string().catch("").default(""),
  license_url: z.string().nullable().catch(null).default(null),
  icon: z.string().nullable().catch(null).default(null),
  distribution: Distribution,
});

/** 注册表里的一个智能体（字段名改成驼峰）。 */
export interface AcpRegistryEntry {
  id: string;
  name: string;
  version: string;
  description: string;
  repository: string | null;
  website: string | null;
  authors: string[];
  license: string;
  licenseUrl: string | null;
  icon: string | null;
  distribution: AcpDistribution;
}

export type FetchLike = (url: string, init?: { signal?: AbortSignal; headers?: Record<string, string> }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
  arrayBuffer(): Promise<ArrayBuffer>;
}>;

/** 解析注册表；格式不对的条目跳过（记进 skipped），不让一条坏数据拖垮整个列表。 */
export function parseAcpRegistry(raw: unknown): { entries: AcpRegistryEntry[]; skipped: { id: string; reason: string }[] } {
  const top = z.object({ version: z.string().optional(), agents: z.array(z.unknown()) }).safeParse(raw);
  if (!top.success) throw new Error("ACP 注册表的格式不对：没有 agents 列表");
  const entries: AcpRegistryEntry[] = [];
  const skipped: { id: string; reason: string }[] = [];
  for (const a of top.data.agents) {
    const r = RawEntry.safeParse(a);
    if (!r.success) {
      const id = typeof a === "object" && a !== null && typeof (a as { id?: unknown }).id === "string" ? (a as { id: string }).id : "?";
      skipped.push({ id, reason: r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("；") });
      continue;
    }
    const d = r.data;
    if (!d.distribution.npx && !d.distribution.uvx && !(d.distribution.binary && Object.keys(d.distribution.binary).length)) {
      skipped.push({ id: d.id, reason: "没有可用的发布方式" });
      continue;
    }
    entries.push({
      id: d.id,
      name: d.name,
      version: d.version,
      description: d.description,
      repository: d.repository,
      website: d.website,
      authors: d.authors,
      license: d.license,
      licenseUrl: d.license_url,
      icon: d.icon,
      distribution: d.distribution,
    });
  }
  return { entries, skipped };
}

/** 拉注册表（m4-spec 4.7）。 */
export async function fetchAcpRegistry(fetch: FetchLike, opts: { url?: string; timeoutMs?: number } = {}): Promise<AcpRegistryEntry[]> {
  const url = opts.url ?? ACP_REGISTRY_URL;
  let res: Awaited<ReturnType<FetchLike>>;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000), headers: { Accept: "application/json" } });
  } catch (e) {
    throw new Error(`拉取 ACP 注册表失败：${e instanceof Error ? e.message : String(e)}`);
  }
  if (!res.ok) throw new Error(`拉取 ACP 注册表失败：HTTP ${res.status}`);
  return parseAcpRegistry(await res.json()).entries;
}

/** 本机在注册表里的平台名（`<系统>-<架构>`，Linux 的 musl 另加 `-musl`）。不认识的返回 null。 */
export function registryPlatformKeys(platform: string, arch: string, libc: "glibc" | "musl" | null): string[] {
  const os = platform === "darwin" ? "darwin" : platform === "linux" ? "linux" : platform === "win32" ? "windows" : null;
  const cpu = arch === "arm64" ? "aarch64" : arch === "x64" ? "x86_64" : null;
  if (!os || !cpu) return [];
  const base = `${os}-${cpu}`;
  // musl 的系统只能用 musl 的包；glibc 的系统优先 glibc，没有再试 musl（静态链接的能跑）。
  if (os === "linux") return libc === "musl" ? [`${base}-musl`] : [base, `${base}-musl`];
  return [base];
}

/** 当前进程跑在 musl 还是 glibc 上（只对 Linux 有意义）。 */
export function detectLibc(): "glibc" | "musl" | null {
  if (process.platform !== "linux") return null;
  const report = (process.report?.getReport?.() ?? null) as { header?: { glibcVersionRuntime?: string } } | null;
  return report?.header?.glibcVersionRuntime ? "glibc" : "musl";
}
