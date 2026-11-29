// SPDX-License-Identifier: GPL-3.0-or-later
// 服务器上的 Codex 沙箱（m7-spec 6.6、8.3、8.4）：
// - 沙箱探测（`sandbox.probe`，照 D-165）：每次连上、每次"重新检测"之后跑一次，结果写进 `facts.sandbox`：ok / unavailable{reason}。
// - 项目检查和初始化的沙箱参数按这台机器算：服务器上的 codex、CODEX_HOME、环境（服务器的事实，不是本机的 process.env）、
//   拒绝读取清单（8.4）、私有临时目录（`clients/<实例编号>/tmp/runs/`，走 host.fs）、`SpawnSpec.machine` 填这台机器。
// - 没有沙箱（探测没过、没装 codex）：走现有的"没有沙箱"那条路（m4-spec 第 10 节），文字按机器写。
// 这里不碰本机的 fs、child_process、path，路径只用 node:path/posix（12.4 第 5 条）。
import type { Machine, MachineFacts } from "@opendots/contracts";
import { sandboxProbeResultSchema, type Op, type SandboxProbeParams } from "@opendots/remote-helper/protocol";
import type { Host } from "../host/api.ts";
import { withLoopbackNoProxy } from "../runtime/env.ts";
import { codexHostEnv } from "../workspace/sandbox.ts";
import type { NoSandboxText, SandboxContext } from "../workspace/checks.ts";
import { remoteDenyReadEntries } from "./deny-read.ts";
import { MachineUnavailableError } from "./errors.ts";

/** 探测的时限（照本机的就绪检查：60 秒）。 */
export const REMOTE_SANDBOX_PROBE_TIMEOUT_MS = 60_000;

export type RemoteSandboxFact = NonNullable<MachineFacts["sandbox"]>;

/** 原因最长（MachineFacts.sandbox.reason 上限 2000）。 */
const REASON_MAX = 1800;
const clip = (s: string, max: number): string => (s.length <= max ? s : `${s.slice(0, max - 1)}…`);

/** 这台机器上用的 codex：机器设置里填的优先，没填用探测到的；都没有为 null。 */
export function remoteCodexBinary(m: Pick<Machine, "settings" | "facts">): string | null {
  return m.settings.paths.codex ?? m.facts?.programs.codex?.path ?? null;
}

/** 服务器上起 codex 的环境（D-167 第 3 点照旧挑最少的；值是服务器的事实）。LANG 服务器没有时用 C.UTF-8（8.4）。 */
export function remoteCodexEnv(env: Readonly<Record<string, string | undefined>>, codexHome: string | null): Record<string, string> {
  const out = codexHostEnv({ ...env, LANG: env.LANG ?? "C.UTF-8" }, codexHome, "linux");
  return out;
}

/**
 * 联网的命令（初始化）用的代理（9.1）：机器设置里填了就用它，NO_PROXY、no_proxy 并上回环地址。
 * 没填时应由助手从服务器的登录环境填值（9.1 第 3 条），那条路还没接（助手的"要继承的变量"归 A1、A2），这时不给代理变量。
 */
export function remoteProxyEnv(m: Pick<Machine, "settings">): Record<string, string> {
  const p = m.settings.proxy;
  const out: Record<string, string> = {};
  if (p.https) out.HTTPS_PROXY = out.https_proxy = p.https;
  if (p.http) out.HTTP_PROXY = out.http_proxy = p.http;
  if (p.all) out.ALL_PROXY = out.all_proxy = p.all;
  if (Object.keys(out).length === 0) return out;
  const noProxy = withLoopbackNoProxy(p.noProxy);
  out.NO_PROXY = noProxy;
  out.no_proxy = noProxy;
  return out;
}

/** 没有沙箱时的说明（6.6、8.3）："服务器 gpu1 上 Codex 的沙箱用不了（原因）"。 */
export function remoteNoSandboxText(machineName: string, reason: string): NoSandboxText {
  const why = clip(reason.replace(/\s+/g, " ").trim(), 300);
  const where = `服务器 ${machineName} 上 Codex 的沙箱用不了${why ? `（${why}）` : ""}`;
  return {
    note: `跳过：没有沙箱（${where}，项目检查和初始化命令要在 codex sandbox 里跑）`,
    initMessage: `没有跑初始化命令，需要的依赖自己装（${where}，初始化命令要在 codex sandbox 里跑）`,
  };
}

export interface RemoteSandboxDeps {
  machine: Machine;
  host: Host;
  instanceId: string;
  /** 远端 Claude 条目实际用的配置目录（8.4）。 */
  claudeConfigDir?: string | null;
  /**
   * 远端 Codex 条目实际用的 CODEX_HOME（`remoteCodexHome(机器, rt:codex@<机器>)`，8.4）：拒绝读取清单、codex sandbox 的 CODEX_HOME
   * 都按它（和 Codex Agent 一致；本机的检查也用 Codex 设置里的那个）。不给（undefined）用探测到的 `facts.codexHome`。
   */
  codexHome?: string | null;
  redactText?: (text: string) => string;
}

/**
 * 项目检查、初始化、合并检查在这台服务器上跑用的沙箱参数（6.6）。还没探测过沙箱的推迟（MachineUnavailableError：
 * 探测完了执行器会被叫醒）；探测没过、没装 codex 的走"没有沙箱"的路（noSandbox），一条命令都不跑，更不在本机跑。
 */
export async function remoteSandboxOptions(d: RemoteSandboxDeps): Promise<Omit<SandboxContext, "processes" | "outputsDir" | "signal">> {
  const m = d.machine;
  const facts = m.facts;
  if (facts === null) throw new MachineUnavailableError(m.id, `服务器 ${m.name} 还没连上过`);
  if (facts.sandbox === null) throw new MachineUnavailableError(m.id, `服务器 ${m.name} 的沙箱还没探测完，探测完再跑检查`);
  const codex = remoteCodexBinary(m);
  const codexHome = d.codexHome !== undefined ? d.codexHome : facts.codexHome;
  const base = {
    machine: { kind: "remote" as const, machineId: m.id },
    host: d.host,
    platform: "linux" as const,
    tmpRoot: d.host.dirs.tmp,
    hostEnv: { ...d.host.env, LANG: d.host.env.LANG ?? "C.UTF-8" },
    codexHome,
    networkEnv: remoteProxyEnv(m),
    ...(d.redactText ? { redactText: d.redactText } : {}),
  };
  const reason = facts.sandbox.state === "unavailable" ? facts.sandbox.reason : codex === null ? "没有找到 codex" : null;
  if (reason !== null) return { ...base, denyRead: [], noSandbox: true, noSandboxText: remoteNoSandboxText(m.name, reason) };
  const denyRead = await remoteDenyReadEntries({ facts, host: d.host, instanceId: d.instanceId, claudeConfigDir: d.claudeConfigDir ?? null, codexHome });
  return { ...base, denyRead, codexBinary: codex!, noSandboxText: remoteNoSandboxText(m.name, "没有找到 codex") };
}

export interface ProbeDeps extends RemoteSandboxDeps {
  /** 经这条连接上的助手发一个请求（连不上抛错）。 */
  request: (op: Op, params: unknown) => Promise<unknown>;
  timeoutMs?: number;
}

/**
 * 跑一次沙箱探测（8.3）。codex、node、git 缺的直接算没过（不发请求）；助手的回复按 schema 校验（助手不可信）。
 * 连接断了等抛出来的错误照样往外抛（调用方下次连上再探测）。
 */
export async function probeRemoteSandbox(d: ProbeDeps): Promise<RemoteSandboxFact> {
  const m = d.machine;
  const facts = m.facts;
  if (facts === null) throw new MachineUnavailableError(m.id, `服务器 ${m.name} 还没连上过`);
  const codex = remoteCodexBinary(m);
  if (codex === null) return { state: "unavailable", reason: "没有找到 codex" };
  const node = m.settings.paths.node ?? facts.programs.node?.path ?? null;
  if (node === null) return { state: "unavailable", reason: "没有找到 node，没法探测" };
  const git = m.settings.paths.git ?? facts.programs.git?.path ?? null;
  if (git === null) return { state: "unavailable", reason: "没有找到 git，没法探测" };
  const codexHome = d.codexHome !== undefined ? d.codexHome : facts.codexHome;
  const denyRead = await remoteDenyReadEntries({ facts, host: d.host, instanceId: d.instanceId, claudeConfigDir: d.claudeConfigDir ?? null, codexHome });
  const params: SandboxProbeParams = {
    codex,
    node,
    git,
    env: remoteCodexEnv(d.host.env, codexHome),
    denyRead,
    timeoutMs: d.timeoutMs ?? REMOTE_SANDBOX_PROBE_TIMEOUT_MS,
  };
  const raw = await d.request("sandbox.probe", params);
  const r = sandboxProbeResultSchema.parse(raw);
  if (r.ok) return { state: "ok" };
  const reason = clip((d.redactText ? d.redactText(r.message ?? "") : (r.message ?? "")).trim(), REASON_MAX);
  return { state: "unavailable", reason: reason || "就绪检查没通过" };
}
