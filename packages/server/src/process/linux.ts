// SPDX-License-Identifier: GPL-3.0-or-later
// Linux：每个受管进程一个 cgroup v2（4.5、D-138）。
// 优先 systemd-run --scope（root 用系统的 systemd，否则 --user）；不行就在本进程所在的 cgroup 下自建子树；
// 都不行才退回到进程组，并打一条警告。
// 进程先由一个 sh 包装进入 cgroup、经 fd 3 报告所在的 cgroup，再 exec 成真正的命令，所以真正的命令一开始就在容器里。
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync } from "node:fs";
import { access, mkdir, readFile } from "node:fs/promises";
import * as path from "node:path";
import type { ChildProcess } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import type { ManagedProcess } from "@opendots/contracts";
import type { Logger } from "./api.ts";
import { assertLocalRecord, instanceKey, readFirstLine, waitExit, type Backend, type ContainerHandle, type LaunchInput, type Launched } from "./backend.ts";
import {
  CGROUP_ROOT,
  cgroupPopulated,
  cgroupRemove,
  cgroupSubdirs,
  cgroupTerminate,
  parseProcCgroup,
} from "./cgroup.ts";
import { createPgroupBackend, spawnChild } from "./pgroup.ts";
import { linuxProcTable } from "./proctable.ts";

export type LinuxStrategy = "systemd" | "cgroup" | "pgroup";

/**
 * 测试收尾用的环境变量（packages/testkit/src/vitest-systemd-units.ts）：给了一个绝对路径时，
 * 第一次试 systemd 之前把本实例的实例键追加一行写进去。systemd-run 按名字建的 slice 在 systemd 里一直留着，
 * 测试用的是临时数据目录、每次一个新实例键，测试文件跑完照这份名单停掉自己建的单元。
 * 测试进程起的子进程（服务端、助手）继承这个变量，也记进同一份名单。正常运行时没有这个变量，什么都不做。
 */
export const TEST_UNIT_KEYS_ENV = "OPENDOTS_TEST_UNIT_KEYS_FILE";

function noteInstanceKeyForTests(key: string): void {
  const file = process.env[TEST_UNIT_KEYS_ENV];
  if (!file || !path.isAbsolute(file)) return;
  try {
    appendFileSync(file, `${key}\n`);
  } catch {
    // 名单只用来收尾，写不进去不影响起进程。
  }
}

export interface LinuxBackendOptions {
  /** 数据目录，用来算本实例的名字，几个实例互不干扰。给了 instanceKey 时不用。 */
  dataDir: string;
  /**
   * 直接给本实例的短名字（服务器上的临时助手用：按实例编号算，m7-spec 4.1"实例键"）。
   * 只许小写字母和数字（slice 名字里的横线表示层级）。
   */
  instanceKey?: string;
  logger?: Logger;
  /** 指定方案（测试用）；不给就自动探测。 */
  force?: LinuxStrategy;
  cgroupRoot?: string;
  /** cgroup 方案的父目录，默认是本进程所在的 cgroup。 */
  delegateParent?: string;
  uid?: number;
}

/** 包装进程：$0 是绝对路径时先把自己写进那个 cgroup.procs；然后经 fd 3 报告所在的 cgroup，关掉 fd 3，exec。 */
export const WRAPPER_SCRIPT = [
  'case "$0" in /*) echo $$ > "$0" || exit 125;; esac',
  "cg=",
  'while IFS= read -r l; do case "$l" in 0::*) cg=${l#0::};; esac; done < /proc/self/cgroup',
  'printf "%s\\n" "$cg" >&3 || exit 125',
  "exec 3>&-",
  'exec "$@"',
].join("\n");

/** sh 和 systemd-run 可能加进环境变量里的名字；探测时再补上实际看到的。 */
export const DEFAULT_STRIP = ["INVOCATION_ID", "PWD", "OLDPWD", "SHLVL", "_"];

/**
 * env 那一段的参数：去掉包装过程加进来、spec 里没有的变量；spec 里有、可能被包装过程改掉的，显式设回去。
 * 只有 PWD、SHLVL 这类不敏感的值会出现在参数里。
 */
export function envStageArgs(strip: readonly string[], env: Record<string, string>, argv: readonly string[]): string[] {
  if (argv[0]?.includes("=")) throw new Error(`命令路径里不能有等号：${argv[0]}`);
  const out: string[] = [];
  for (const n of strip) if (!Object.hasOwn(env, n)) out.push("-u", n);
  out.push("--");
  for (const n of strip) if (Object.hasOwn(env, n)) out.push(`${n}=${env[n]}`);
  out.push(...argv);
  return out;
}

type Mode =
  | {
      kind: "systemd";
      run: string;
      envBin: string;
      user: boolean;
      slice: string;
      platformSlice: string;
      /** 两个 slice 的 cgroup 目录（探测时从实际的 cgroup 得出）。 */
      sliceDir: string;
      platformSliceDir: string;
      busEnv: Record<string, string>;
      strip: string[];
    }
  | { kind: "cgroup"; envBin: string; baseDir: string; strip: string[] }
  | { kind: "pgroup" };

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

async function firstExisting(list: string[]): Promise<string | null> {
  for (const p of list) if (await exists(p)) return p;
  return null;
}

interface WrappedSpawn {
  mode: Exclude<Mode, { kind: "pgroup" }>;
  argv: readonly string[];
  cwd: string;
  env: Record<string, string>;
  /** cgroup 方案：要加入的 cgroup 目录（已建好）。 */
  joinDir: string | null;
  /** systemd 方案：scope 的名字和放在哪个 slice；不给名字时由 systemd 起。 */
  unit: string | null;
  slice: string | null;
  strip: readonly string[];
  extraEmptyPipes?: { startFd: number; count: number };
}

/** 启动包装进程；返回子进程和 fd 3 上报来的 cgroup（相对路径）。 */
async function spawnWrapped(w: WrappedSpawn): Promise<{ child: ChildProcess; cgroupLine: Promise<string | null> }> {
  const extra = w.extraEmptyPipes && w.extraEmptyPipes.count > 0 ? w.extraEmptyPipes : null;
  if (extra) {
    if (!Number.isInteger(extra.startFd) || extra.startFd < 4 || !Number.isInteger(extra.count) || extra.count < 1) {
      throw new Error(`Linux 受管包装器占用 fd 3，extraEmptyPipes.startFd 必须 >= 4（收到 startFd=${extra.startFd}, count=${extra.count}）`);
    }
  }
  const tail = ["/bin/sh", "-c", WRAPPER_SCRIPT, w.joinDir ? path.posix.join(w.joinDir, "cgroup.procs") : "opendots", w.mode.envBin, ...envStageArgs(w.strip, w.env, w.argv)];
  let file: string;
  let args: string[];
  let env: Record<string, string>;
  if (w.mode.kind === "systemd") {
    file = w.mode.run;
    args = [
      ...(w.mode.user ? ["--user"] : []),
      "--scope",
      "--quiet",
      "--collect",
      "--no-ask-password",
      ...(w.slice ? [`--slice=${w.slice}`] : []),
      ...(w.unit ? [`--unit=${w.unit}`] : []),
      "--",
      ...tail,
    ];
    env = { ...w.mode.busEnv, ...w.env };
  } else {
    file = tail[0]!;
    args = tail.slice(1);
    env = { ...w.env };
  }
  const stdio: ("pipe" | "ignore")[] = ["pipe", "pipe", "pipe", "pipe"];
  if (extra) {
    for (let fd = 4; fd < extra.startFd; fd++) stdio.push("ignore");
    for (let i = 0; i < extra.count; i++) stdio.push("pipe");
  }
  const child = await spawnChild(file, args, { cwd: w.cwd, env, stdio });
  if (extra) {
    for (let i = 0; i < extra.count; i++) {
      const s = child.stdio[extra.startFd + i] as Writable;
      s.on("error", () => {});
      s.end();
    }
  }
  const fd3 = child.stdio[3] as Readable;
  const cgroupLine = readFirstLine(fd3).then((r) => {
    fd3.destroy();
    return r ? r.line : null;
  });
  return { child, cgroupLine };
}

function collect(stream: Readable): () => string {
  const chunks: Buffer[] = [];
  stream.on("data", (c: Buffer) => chunks.push(c));
  return () => Buffer.concat(chunks).toString("utf8");
}

export function createLinuxBackend(opts: LinuxBackendOptions): Backend {
  const root = opts.cgroupRoot ?? CGROUP_ROOT;
  if (opts.instanceKey !== undefined && !/^[a-z0-9]{1,32}$/.test(opts.instanceKey)) throw new Error(`实例键不合格：${opts.instanceKey}`);
  const K = opts.instanceKey ?? instanceKey(opts.dataDir);
  const logger = opts.logger;
  const table = linuxProcTable();
  const pgroup = createPgroupBackend({ table, platform: "linux", logger, name: "pgroup" });
  const uid = opts.uid ?? process.getuid?.() ?? 0;
  let modePromise: Promise<Mode> | null = null;
  let platformSeq = 0;

  /** 跑一次探测：在要用的容器里执行 env，确认能进容器，顺便看包装过程加了哪些变量。 */
  const probe = async (mode: Exclude<Mode, { kind: "pgroup" }>, joinDir: string | null, unit: string | null, slice: string | null) => {
    const { child, cgroupLine } = await spawnWrapped({ mode, argv: [mode.envBin], cwd: "/", env: {}, joinDir, unit, slice, strip: [] });
    child.stdin?.end();
    const out = collect(child.stdout!);
    const err = collect(child.stderr!);
    const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
    timer.unref?.();
    const [line, exit] = await Promise.all([cgroupLine, waitExit(child)]);
    clearTimeout(timer);
    if (!line || exit.code !== 0) throw new Error(`探测失败（退出码 ${exit.code}）：${err().trim().slice(0, 500)}`);
    const added = out()
      .split("\n")
      .map((l) => l.split("=")[0] ?? "")
      .filter((n) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(n));
    return { line, added };
  };

  const trySystemd = async (envBin: string): Promise<Mode | null> => {
    const run = await firstExisting(["/usr/bin/systemd-run", "/bin/systemd-run"]);
    if (!run || !(await exists("/run/systemd/system"))) return null;
    const user = uid !== 0;
    const busEnv: Record<string, string> = {};
    if (user) {
      busEnv.XDG_RUNTIME_DIR = process.env.XDG_RUNTIME_DIR ?? `/run/user/${uid}`;
      if (process.env.DBUS_SESSION_BUS_ADDRESS) busEnv.DBUS_SESSION_BUS_ADDRESS = process.env.DBUS_SESSION_BUS_ADDRESS;
    }
    const slice = `opendots-${K}.slice`;
    // 下面的探测就会建出 slice（探测失败也留着），所以在这之前记。
    noteInstanceKeyForTests(K);
    const mode: Extract<Mode, { kind: "systemd" }> = {
      kind: "systemd",
      run,
      envBin,
      user,
      slice,
      platformSlice: `opendots-${K}-platform.slice`,
      sliceDir: "",
      platformSliceDir: "",
      busEnv,
      strip: [],
    };
    try {
      const unit = `opendots-${K}-probe-${randomBytes(4).toString("hex")}.scope`;
      const { line, added } = await probe(mode, null, unit, slice);
      if (!line.endsWith(`/${unit}`)) throw new Error(`scope 不在预期的位置：${line}`);
      mode.sliceDir = path.posix.dirname(path.posix.join(root, line));
      // slice 名字里的横线表示层级，平台的 slice 在实例的 slice 下面。
      mode.platformSliceDir = path.posix.join(mode.sliceDir, mode.platformSlice);
      mode.strip = [...new Set([...DEFAULT_STRIP, ...Object.keys(busEnv), ...added])];
      return mode;
    } catch (e) {
      logger?.info?.("systemd-run 不可用", { error: String(e) });
      return null;
    }
  };

  const tryDelegated = async (envBin: string, selfCg: string): Promise<Mode | null> => {
    const parent = opts.delegateParent ?? path.posix.join(root, selfCg);
    const baseDir = path.posix.join(parent, `opendots-${K}`);
    const mode: Extract<Mode, { kind: "cgroup" }> = { kind: "cgroup", envBin, baseDir, strip: [] };
    const probeDir = path.posix.join(baseDir, `probe-${randomBytes(4).toString("hex")}`);
    try {
      await mkdir(probeDir, { recursive: true });
      const { line, added } = await probe(mode, probeDir, null, null);
      if (path.posix.join(root, line) !== probeDir) throw new Error(`没有进入预期的 cgroup：${line}`);
      mode.strip = [...new Set([...DEFAULT_STRIP, ...added])];
      return mode;
    } catch (e) {
      logger?.info?.("不能自建 cgroup 子树", { parent, error: String(e) });
      return null;
    } finally {
      await cgroupRemove(probeDir).catch(() => {});
    }
  };

  const detect = async (): Promise<Mode> => {
    if (opts.force === "pgroup") return { kind: "pgroup" };
    let selfCg: string | null = null;
    try {
      selfCg = parseProcCgroup(await readFile("/proc/self/cgroup", "utf8"));
    } catch {
      selfCg = null;
    }
    const unified = selfCg !== null && (await exists(path.posix.join(root, "cgroup.controllers")));
    const envBin = await firstExisting(["/usr/bin/env", "/bin/env"]);
    if (unified && envBin && (await exists("/bin/sh"))) {
      if (opts.force !== "cgroup") {
        const m = await trySystemd(envBin);
        if (m) return m;
      }
      if (opts.force !== "systemd") {
        const m = await tryDelegated(envBin, selfCg!);
        if (m) return m;
      }
    }
    if (opts.force) throw new Error(`进程隔离方案 ${opts.force} 在这台机器上不可用`);
    logger?.warn("没有可用的 cgroup v2，退回到进程组：沙箱里另开会话的命令可能结束不掉（D-138）");
    return { kind: "pgroup" };
  };

  const getMode = () => (modePromise ??= detect());

  const onSlow = (dir: string) => (ms: number) => logger?.warn("cgroup 结束得很慢，还在重试", { dir, ms });

  const launchCgroup = async (mode: Exclude<Mode, { kind: "pgroup" }>, input: LaunchInput): Promise<Launched> => {
    let joinDir: string | null = null;
    let unit: string | null = null;
    let slice: string | null = null;
    let expect: (dir: string) => boolean;
    if (mode.kind === "systemd") {
      if (input.target.kind === "managed") {
        unit = `opendots-${K}-${input.target.processId}.scope`;
        slice = mode.slice;
        const u = unit;
        expect = (d) => d === path.posix.join(mode.sliceDir, u);
      } else {
        slice = mode.platformSlice;
        expect = (d) => d.startsWith(`${mode.platformSliceDir}/`);
      }
    } else {
      joinDir =
        input.target.kind === "managed"
          ? path.posix.join(mode.baseDir, input.target.processId)
          : path.posix.join(mode.baseDir, "platform", `r${++platformSeq}-${randomBytes(3).toString("hex")}`);
      await mkdir(joinDir, { recursive: true });
      const j = joinDir;
      expect = (d) => d === j;
    }
    const removeDir = mode.kind === "cgroup";
    let child: ChildProcess;
    let cgroupLine: Promise<string | null>;
    try {
      ({ child, cgroupLine } = await spawnWrapped({
        mode,
        argv: input.argv,
        cwd: input.cwd,
        env: input.env,
        joinDir,
        unit,
        slice,
        strip: mode.strip,
        ...(input.extraEmptyPipes ? { extraEmptyPipes: input.extraEmptyPipes } : {}),
      }));
    } catch (e) {
      if (joinDir) await cgroupRemove(joinDir).catch(() => {});
      throw e;
    }
    const ready = (async (): Promise<ContainerHandle> => {
      const line = await cgroupLine;
      const dir = line ? path.posix.join(root, line) : null;
      if (!dir || !expect(dir)) {
        // 不在预期的 cgroup 里：只结束这个进程，不碰别人的 cgroup。
        child.kill("SIGKILL");
        await waitExit(child);
        if (joinDir) await cgroupTerminate(joinDir, { remove: true }).catch(() => {});
        throw new Error(dir ? `进程没有进入预期的 cgroup：${line}` : "进程没能进入 cgroup");
      }
      const pid = child.pid!;
      return {
        pid,
        container: `cgroup:${dir}`,
        startedAtOs: (await table.startTime(pid)) ?? new Date().toISOString(),
        ensureGone: () => cgroupTerminate(dir, { remove: false, onSlow: onSlow(dir) }),
        release: async () => {
          if (removeDir) await cgroupRemove(dir).catch(() => {});
        },
      };
    })();
    return { child, stdin: child.stdin!, stdout: child.stdout!, stderr: child.stderr!, ready };
  };

  const cleanupCgroupRecord = async (dir: string): Promise<boolean> => {
    // 只动 cgroup 文件系统里、根目录以下的路径。
    const norm = path.posix.normalize(dir);
    if (!norm.startsWith(`${root}/`) || norm.includes("/../")) return false;
    await cgroupTerminate(norm, { remove: !norm.endsWith(".scope"), onSlow: onSlow(norm) });
    return !(await cgroupPopulated(norm));
  };

  return {
    async strategy() {
      return (await getMode()).kind;
    },
    async launch(input) {
      const mode = await getMode();
      if (mode.kind === "pgroup") return pgroup.launch(input);
      return launchCgroup(mode, input);
    },
    async cleanupRecord(rec: ManagedProcess) {
      assertLocalRecord(rec);
      if (rec.container.startsWith("cgroup:")) return cleanupCgroupRecord(rec.container.slice("cgroup:".length));
      if (rec.container.startsWith("pgid:")) return pgroup.cleanupRecord(rec);
      logger?.warn("不认识的容器记录，跳过", { processId: rec.id, container: rec.container });
      return false;
    },
    async cleanupOrphans() {
      const mode = await getMode();
      if (mode.kind === "systemd") {
        for (const dir of await cgroupSubdirs(mode.sliceDir)) {
          const name = path.posix.basename(dir);
          if (name.startsWith(`opendots-${K}-`) && name.endsWith(".scope")) {
            await cgroupTerminate(dir, { remove: false, onSlow: onSlow(dir) });
          }
        }
      } else if (mode.kind === "cgroup") {
        for (const dir of await cgroupSubdirs(mode.baseDir)) {
          if (path.posix.basename(dir) === "platform") continue;
          await cgroupTerminate(dir, { remove: true, onSlow: onSlow(dir) });
        }
      }
    },
    async cleanupPlatform() {
      const mode = await getMode();
      // cgroupTerminate 等到容器里一个进程都不剩才返回。
      if (mode.kind === "systemd") {
        await cgroupTerminate(mode.platformSliceDir, { remove: false, onSlow: onSlow(mode.platformSliceDir) });
        return true;
      }
      if (mode.kind === "cgroup") {
        const dir = path.posix.join(mode.baseDir, "platform");
        await cgroupTerminate(dir, { remove: true, onSlow: onSlow(dir) });
        return true;
      }
      // 回退到进程组：平台的 git 起在各自的进程组里、不登记，崩溃前的那些找不到，确认不了。
      return false;
    },
    async releaseInstance() {
      // 没探测过就没建过容器。
      if (!modePromise) return;
      const mode = await getMode();
      if (mode.kind === "systemd") {
        // 实例的 slice（平台 git 的 slice 在它下面）是 systemd-run 按名字建的，不收的话每个数据目录都留一个。
        if (!mode.sliceDir || (await cgroupPopulated(mode.sliceDir))) return;
        const ctl = await firstExisting(["/usr/bin/systemctl", "/bin/systemctl"]);
        if (!ctl) return;
        await new Promise<void>((resolve) => {
          execFile(ctl, [...(mode.user ? ["--user"] : []), "stop", mode.slice], { env: { ...mode.busEnv, PATH: "/usr/bin:/bin" }, timeout: 10_000 }, (err) => {
            if (err) logger?.info?.("收掉实例的 slice 失败", { slice: mode.slice, error: String(err) });
            resolve();
          });
        });
      } else if (mode.kind === "cgroup") {
        if (await cgroupPopulated(mode.baseDir)) return;
        await cgroupRemove(mode.baseDir).catch((e: unknown) => logger?.info?.("删掉实例的 cgroup 目录失败", { dir: mode.baseDir, error: String(e) }));
      }
    },
  };
}
