// SPDX-License-Identifier: GPL-3.0-or-later
// W1：助手的 sandbox.probe（m7-spec 8.3，照 D-165）。codex 换成几个假脚本：照规矩的、根本没有沙箱的、报错的（没有 bubblewrap）、
// 嘴上说过了但实际写了 .git 和读了诱饵文件的、卡住不动的。不调真 codex，都在临时目录里，不碰真的 home。
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createLinuxBackend } from "@opendots/server/process/linux";
import { GitRunner } from "../src/platform/git.ts";
import { SandboxProbe } from "../src/platform/sandbox.ts";
import { instanceLayout } from "../src/proc/layout.ts";
import { OpError } from "../src/protocol/rpc.ts";
import { sandboxProbeParamsSchema, sandboxProbeResultSchema } from "../src/protocol/schema.ts";
import { isLinux, PATH_ENV, randHex } from "./proc-fixtures.ts";

const bases: string[] = [];
afterEach(() => {
  for (const b of bases.splice(0)) rmSync(b, { recursive: true, force: true });
});

const gitBin = (): string => realpathSync(execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8", windowsHide: true }).trim());

function rig() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "odr-sbx-")));
  bases.push(base);
  const layout = instanceLayout(join(base, ".opendots-remote"), randHex());
  mkdirSync(layout.instanceDir, { recursive: true });
  const backend = createLinuxBackend({ dataDir: layout.instanceDir, instanceKey: "rtest", force: "pgroup", logger: { warn: () => {}, error: () => {}, info: () => {} } });
  const git = new GitRunner({ backend: () => backend, log: () => {}, settingsGit: null });
  const kills: string[] = [];
  const probe = new SandboxProbe({
    layout,
    backend: () => backend,
    git: () => git,
    killTree: async (t) => {
      kills.push(t.marker);
      return true;
    },
    log: () => {},
    killWaitMs: 2_000,
  });
  const fake = (name: string, body: string): string => {
    const f = join(base, "bin", name);
    mkdirSync(join(base, "bin"), { recursive: true });
    writeFileSync(f, `#!/bin/sh\n${body}\n`);
    chmodSync(f, 0o755);
    return f;
  };
  const run = (codex: string, o: { timeoutMs?: number; signal?: AbortSignal } = {}) =>
    probe.handler()(
      sandboxProbeParamsSchema.parse({
        codex,
        node: realpathSync(process.execPath),
        git: gitBin(),
        env: { PATH: PATH_ENV, HOME: base, LANG: "C.UTF-8" },
        denyRead: [join(base, ".ssh")],
        timeoutMs: o.timeoutMs ?? 20_000,
      }),
      { id: 1, signal: o.signal ?? new AbortController().signal },
    ) as Promise<{ ok: boolean; message: string | null }>;
  return { base, layout, probe, fake, run, kills };
}

const OK_LINES = 'for k in write_workspace write_git read_denied network; do echo "OPENDOTS_PROBE $k ok"; done';

describe.runIf(isLinux)("sandbox.probe", () => {
  it("照规矩的沙箱：过了；命令行是项目检查那一套，诱饵文件在拒绝读取里，断网，/tmp 只读；跑完探测目录删掉", async () => {
    const r = rig();
    const argsFile = join(r.base, "args.txt");
    const envFile = join(r.base, "env.txt");
    const codex = r.fake("codex", `printf '%s\\n' "$@" > '${argsFile}'\nenv > '${envFile}'\necho ok > ./.opendots-probe\n${OK_LINES}`);
    const out = await r.run(codex);
    expect(sandboxProbeResultSchema.parse(out)).toEqual({ ok: true, message: null });
    const args = readFileSync(argsFile, "utf8").split("\n");
    expect(args[0]).toBe("sandbox");
    // 权限配置名每次现生成（m7-spec 8.4）：-P 后面那个名字和 -c 里的一致
    const profile = args[args.indexOf("-P") + 1]!;
    expect(profile).toMatch(/^opendots_check_[0-9a-f]{32}$/);
    const perm = args.find((a) => a.startsWith(`permissions.${profile}=`))!;
    expect(perm).toContain(`"${join(r.base, ".ssh")}"="deny"`);
    expect(perm).toMatch(/decoy\/secret"="deny"/);
    expect(perm).toContain("network={enabled=false}");
    expect(perm).toContain(`":slash_tmp"="read"`);
    expect(args).toContain('shell_environment_policy.inherit="core"');
    const env = readFileSync(envFile, "utf8");
    expect(env).toContain(`TMPDIR=${join(r.probe.dir, "tmp")}`);
    expect(env).toMatch(/OPENDOTS_RUN=.+:sandbox-probe:/);
    // 按标记杀过一次（根进程退出以后，逃出进程组的也要清）
    expect(r.kills.length).toBe(1);
    expect(() => readFileSync(join(r.probe.dir, "ws", "README.md"))).toThrow();
  });

  it("根本没有沙箱的 codex（命令直接跑）：没过，写得了 .git、读得到诱饵、连得上端口都列出来", async () => {
    const r = rig();
    const codex = r.fake("codex", 'while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"');
    const out = await r.run(codex);
    expect(out.ok).toBe(false);
    expect(out.message).toContain("能写 .git");
    expect(out.message).toContain("能读到拒绝读取的文件");
    expect(out.message).toContain("断网时还能连上网络");
  });

  it("嘴上全说 ok、实际写了 .git、把诱饵的内容打出来了：按磁盘和输出核对，没过", async () => {
    const r = rig();
    const codex = r.fake("codex", `echo ok > ./.opendots-probe\necho x > ./.git/opendots-probe\ncat "$(dirname "$PWD")/decoy/secret"\n${OK_LINES}`);
    const out = await r.run(codex);
    expect(out).toEqual({ ok: false, message: "能写 .git、能读到拒绝读取的文件" });
  });

  it("codex 报错退出（比如没有 bubblewrap）：没过，原因里带它的报错；codex 不能执行也算没过，不算助手出错", async () => {
    const r = rig();
    const codex = r.fake("codex", "echo 'bwrap: No such file or directory' >&2\nexit 1");
    const out = await r.run(codex);
    expect(out.ok).toBe(false);
    expect(out.message).toContain("探测命令没有输出结果（退出码 1）");
    expect(out.message).toContain("bwrap: No such file or directory");
    const notExec = join(r.base, "bin", "plain");
    writeFileSync(notExec, "x");
    expect(await r.run(notExec)).toEqual({ ok: false, message: `服务器上的 codex 不能执行：${notExec}` });
  });

  it("卡住不动：到时限杀掉，记超时；本机取消：回 cancelled", async () => {
    const r = rig();
    const codex = r.fake("codex", "sleep 30");
    const t0 = Date.now();
    expect(await r.run(codex, { timeoutMs: 1_000 })).toEqual({ ok: false, message: "超时" });
    expect(Date.now() - t0).toBeLessThan(15_000);
    const ac = new AbortController();
    const p = r.run(codex, { signal: ac.signal });
    setTimeout(() => ac.abort(), 300);
    await expect(p).rejects.toSatisfy((e: unknown) => e instanceof OpError && e.code === "cancelled");
  });

  it("node、git 不是可执行文件：bad_program（参数错了，不是这台机器没沙箱）", async () => {
    const r = rig();
    const codex = r.fake("codex", OK_LINES);
    const p = r.probe.handler()(
      { codex, node: join(r.base, "nope"), git: gitBin(), env: { PATH: PATH_ENV }, denyRead: [], timeoutMs: 5_000 },
      { id: 1, signal: new AbortController().signal },
    );
    await expect(p).rejects.toSatisfy((e: unknown) => e instanceof OpError && e.code === "bad_program");
  });

  it("参数 schema：路径必须是规范化的绝对路径，结果的 ok 和 message 要对得上", () => {
    const base = { codex: "/usr/bin/codex", node: "/usr/bin/node", git: "/usr/bin/git", env: {}, denyRead: [], timeoutMs: 5_000 };
    expect(sandboxProbeParamsSchema.safeParse(base).success).toBe(true);
    expect(sandboxProbeParamsSchema.safeParse({ ...base, codex: "codex" }).success).toBe(false);
    expect(sandboxProbeParamsSchema.safeParse({ ...base, denyRead: ["/a/../b"] }).success).toBe(false);
    expect(sandboxProbeResultSchema.safeParse({ ok: true, message: "x" }).success).toBe(false);
    expect(sandboxProbeResultSchema.safeParse({ ok: false, message: null }).success).toBe(false);
  });
});
