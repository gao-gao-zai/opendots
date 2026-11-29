// SPDX-License-Identifier: GPL-3.0-or-later
// S/remote 测试共用：临时目录里的假服务器（只放 PATH 用得到的真工具的符号链接、假程序），假 ssh。
// 不碰真的 home、~/.ssh，不连网；脚本在本机的 dash（/bin/sh）里真跑。
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import * as path from "node:path";
import { MachineFacts } from "@opendots/contracts";
import { resolveCommand } from "../process/resolve.ts";

/** 探测、安装、run.sh 用到的系统工具。 */
const TOOLS = [
  "sh", "uname", "id", "cut", "sed", "awk", "base64", "sha256sum", "tr", "head", "tail", "cat", "grep", "getconf", "ldd",
  "realpath", "readlink", "timeout", "df", "mkdir", "chmod", "ln", "ls", "mv", "rm", "rmdir", "sleep",
];

export async function writeExec(file: string, body: string): Promise<string> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, body, { mode: 0o755 });
  await chmod(file, 0o755);
  return file;
}

export interface FakeServer {
  root: string;
  /**
   * sshd 起命令的工作目录（布局在它下面的 .opendots-remote/）。和 home 是同一个目录（事实校验表要求工作目录就是 home），
   * 用完由测试删掉 `<work>/.opendots-remote`。
   */
  work: string;
  /** 只有工具链接和假程序的 PATH 目录。 */
  bin: string;
  /** 假的 passwd home：就是测试进程的 HOME（vitest 已换成临时目录），不另设 HOME。 */
  home: string;
  env: Record<string, string>;
}

/** 测试进程的 HOME 必须是 vitest 换过的临时目录（vitest-isolate-home），不是真的 home。 */
export function isolatedHome(): string {
  const h = process.env.HOME;
  if (!h || h === userInfo().homedir) throw new Error("测试进程的 HOME 不是临时目录，拒绝跑");
  return h;
}

export async function fakeServer(): Promise<FakeServer> {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "odr-c1-")));
  const bin = path.join(root, "bin");
  await mkdir(bin, { recursive: true });
  for (const t of TOOLS) {
    try {
      const p = resolveCommand(t, { env: { PATH: process.env.PATH ?? "/usr/bin:/bin" }, cwd: "/", platform: "linux" });
      await symlink(p, path.join(bin, t));
    } catch {
      // 没有就算了（ldd、getconf 可选）
    }
  }
  const home = await realpath(isolatedHome());
  const work = home;
  const uid = process.getuid!();
  // 假的 getent：passwd home 是测试进程的 HOME
  await writeExec(path.join(bin, "getent"), `#!/bin/sh\nprintf 'x:x:%s:0::%s:/bin/sh\\n' ${uid} '${home}'\n`);
  await writeExec(path.join(bin, "git"), "#!/bin/sh\necho 'git version 2.43.0'\n");
  return { root, work, bin, home, env: { PATH: bin, HOME: process.env.HOME!, LANG: "C.UTF-8" } };
}

/**
 * 当 /bin/sh 用的 bash：`<dir>/sh` 链到 bash（按 argv[0] 是 sh 进 POSIX 模式，和 /bin/sh 指向 bash 的服务器一样）。
 * 本机没有 bash 时为 null。
 */
export async function bashAsSh(dir: string): Promise<string | null> {
  let bash: string;
  try {
    bash = resolveCommand("bash", { env: { PATH: process.env.PATH ?? "/usr/bin:/bin" }, cwd: "/", platform: "linux" });
  } catch {
    return null;
  }
  await mkdir(dir, { recursive: true });
  const sh = path.join(dir, "sh");
  await symlink(bash, sh);
  return sh;
}

export interface RunResult {
  code: number | null;
  stdout: Buffer;
  stderr: string;
}

/** 在本机的 /bin/sh 里跑（stdin 给 input）；`shell` 换别的 sh（比如 bashAsSh 的）。 */
export function runSh(args: string[], input: string | Buffer, opts: { cwd: string; env: Record<string, string>; shell?: string; timeoutMs?: number }): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = execFile(opts.shell ?? "/bin/sh", args, { cwd: opts.cwd, env: opts.env, encoding: "buffer", windowsHide: true, timeout: opts.timeoutMs ?? 60_000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : null) : 0;
      if (err && code === null && !(err as { killed?: boolean }).killed) {
        reject(err);
        return;
      }
      resolve({ code, stdout, stderr: stderr.toString("utf8") });
    });
    child.stdin!.on("error", () => {});
    child.stdin!.end(input);
  });
}

/**
 * 假 ssh：最后一个参数必须是 `wantRemote`，然后在 `work` 里用 /bin/sh 跑它（stdin 原样交过去）。
 * `extra` 插在 exec 之前（比如按次数失败）。
 */
export async function fakeSsh(dir: string, work: string, wantRemote: string, extra = ""): Promise<string> {
  return writeExec(
    path.join(dir, "fake-ssh"),
    `#!/bin/sh
for a; do last=$a; done
[ "$last" = '${wantRemote}' ] || { echo "fake-ssh: unexpected remote command: $last" >&2; exit 99; }
${extra}
cd '${work}' || exit 98
exec /bin/sh -c "$last"
`,
  );
}

/** 假服务器的 home（只是字符串，事实里用；不碰本机）。 */
export const SAMPLE_HOME = "/home/alice";

/** 一份合格的服务器事实（m7-spec 3.5）。 */
export function sampleFacts(o: Partial<MachineFacts> = {}): MachineFacts {
  return MachineFacts.parse({
    probedAt: "2026-11-29T00:00:00.000Z",
    os: "linux",
    arch: "x64",
    libc: "glibc",
    distro: { id: "ubuntu", idLike: ["debian"], prettyName: "Ubuntu" },
    uid: 1000,
    home: SAMPLE_HOME,
    shell: "/bin/bash",
    bootId: "b".repeat(32),
    machineIdHash: "a".repeat(64),
    programs: { node: null, npm: null, git: null, codex: { path: "/usr/local/bin/codex", version: "0.169.0" }, claude: null, bwrap: null },
    codexHome: null,
    claudeSdk: null,
    systemdUser: true,
    cgroupV2: true,
    isolation: "systemd_user_scope",
    sandbox: null,
    diskFreeBytes: null,
    env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: SAMPLE_HOME, USER: "alice", SHELL: "/bin/bash", names: ["PATH", "HOME", "USER", "SHELL", "HTTPS_PROXY"] },
    proxy: { https: "proxy.lan:3128", http: null, all: null, noProxySet: false },
    ...o,
  });
}
