// SPDX-License-Identifier: GPL-3.0-or-later
// A2（m7-spec 8.2）：助手的 claude.installSdk（服务器自己用 npm 装 SDK）和 proc.spawn 起 claude-runner 前的哈希核对。
// npm 换成一个假 npm 脚本（照参数写出 node_modules，按环境变量 FAKE_NPM 决定成功、失败、版本不对、卡住），起真进程。只在 Linux 上跑。
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { npmOutputRedactor, sdkInstallArgs } from "../src/claude-sdk.ts";
import { helperHelloSchema, type LocalHello, RpcClient } from "../src/protocol/index.ts";
import { createHelperRuntime } from "../src/runtime.ts";
import { localHello, NONCE } from "./fixtures.ts";
import { connectLocal } from "./local-end.ts";
import { collectEvents, isLinux, PATH_ENV, randHex, Reaper, spawnRemote, testFacts, waitFor } from "./proc-fixtures.ts";

vi.setConfig({ testTimeout: 90_000 });
const reaper = new Reaper();
const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const s of stops.splice(0)) await s().catch(() => {});
  reaper.cleanup();
});

const VERSION = "0.3.326";
const PACKAGES = [`@anthropic-ai/claude-agent-sdk@${VERSION}`, "@anthropic-ai/sdk@1.9.0", "@modelcontextprotocol/sdk@1.32.2", "zod@4.6.7"];

/** 假 npm：参数记进旁边的 args.log；按 FAKE_NPM：ok（写出 SDK 和自带的 claude）、fail、leak（把源、代理、令牌打出来）、badver、noentry、hang。 */
const FAKE_NPM = `#!/bin/sh
here=$(dirname "$0")
: > "$here/args.log"
for a; do printf '%s\\n' "$a" >> "$here/args.log"; done
printf 'HTTPS_PROXY=%s\\n' "$HTTPS_PROXY" > "$here/env.log"
prefix=""; prev=""; omit=no
for a; do
  [ "$prev" = "--prefix" ] && prefix=$a
  [ "$a" = "--omit=optional" ] && omit=yes
  prev=$a
done
echo "npm http fetch GET 200 https://registry.npmjs.org/@anthropic-ai%2fclaude-agent-sdk"
echo "npm warn deprecated something" >&2
pkg="$prefix/node_modules/@anthropic-ai/claude-agent-sdk"
case "$FAKE_NPM" in
  fail) echo "npm error code E404" >&2; echo "npm error 404 Not Found" >&2; exit 1 ;;
  leak) echo "npm http fetch GET 401 $npm_config_registry/x" >&2; echo "npm error proxy $HTTPS_PROXY refused, token=$npm_config__authToken" >&2; exit 1 ;;
  hang) echo $$ > "$here/pid"; exec sleep 300 ;;
esac
mkdir -p "$pkg"
v=${VERSION}
[ "$FAKE_NPM" = badver ] && v=9.9.9
printf '{"name":"@anthropic-ai/claude-agent-sdk","version":"%s"}\\n' "$v" > "$pkg/package.json"
[ "$FAKE_NPM" = noentry ] || echo "export {};" > "$pkg/sdk.mjs"
if [ "$omit" = no ]; then
  mkdir -p "$prefix/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64"
  echo "#!/bin/sh" > "$prefix/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude"
fi
echo "added 4 packages in 1s"
exit 0
`;

interface StartOpts {
  mode?: string;
  hello?: Partial<LocalHello>;
  timeoutMs?: number;
  /** 登录环境（默认只有一个代理）。 */
  loginEnv?: [string, string][];
}

async function start(o: StartOpts = {}) {
  const root = join(reaper.tmp("odr-sdk-root-"), ".opendots-remote");
  mkdirSync(root);
  const binDir = reaper.tmp("odr-sdk-bin-");
  const npm = join(binDir, "npm");
  writeFileSync(npm, FAKE_NPM);
  chmodSync(npm, 0o755);
  const instanceId = randHex();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const logs: string[] = [];
  const facts = testFacts();
  const { helper } = createHelperRuntime({
    root,
    instanceId,
    nonce: NONCE,
    input: stdin,
    output: stdout,
    log: (l) => logs.push(l),
    facts: async () => facts,
    heartbeat: null,
    process: {
      force: "pgroup",
      killWaitMs: 8000,
      descendantIntervalMs: 50,
      lockTermWaitMs: 500,
      // 登录环境换成假的（不跑真的登录 shell）
      loginEnv: async () => ({ env: new Map(o.loginEnv ?? [["HTTPS_PROXY", "http://login-proxy:3128"]]), problem: null }),
    },
    ...(o.timeoutMs ? { claudeSdk: { timeoutMs: o.timeoutMs } } : {}),
  });
  const local = connectLocal(stdout, stdin);
  const ev = collectEvents(local.mux);
  const got = once(local.mux, "hello");
  local.mux.sendHello(localHello({ instanceId, ...o.hello }));
  helperHelloSchema.parse((await got)[0]);
  const rpc = new RpcClient(local.mux);
  const stop = async (): Promise<void> => {
    stdin.end();
    await helper.done;
  };
  stops.push(stop);
  const sdkRoot = join(root, "claude-sdk");
  const params = (over: Record<string, unknown> = {}) => ({
    installId: `sdk_${randHex(8)}`,
    version: VERSION,
    packages: PACKAGES,
    omitOptional: false,
    npm,
    env: { PATH: PATH_ENV, FAKE_NPM: o.mode ?? "ok" },
    inherit: { names: ["HTTPS_PROXY"], prefixes: [] },
    ...over,
  });
  return { root, sdkRoot, binDir, npm, rpc, local, ev, logs, stop, params, facts, instanceId };
}

describe("装 SDK 的参数（m4-spec 5.2、m7-spec 8.2）", () => {
  it("照本机：--prefix、--ignore-scripts 等，四个包在最后；--omit=optional 可选", () => {
    expect(sdkInstallArgs("/r/claude-sdk/.staging-x", PACKAGES, false)).toEqual([
      "install",
      "--prefix",
      "/r/claude-sdk/.staging-x",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--fetch-retries",
      "5",
      "--fetch-timeout",
      "600000",
      ...PACKAGES,
    ]);
    expect(sdkInstallArgs("/p", PACKAGES, true)).toContain("--omit=optional");
  });
});

describe.runIf(isLinux)("claude.installSdk", () => {
  it("装到暂存目录、核对后换到正式位置；进度经事件回来；npm 的代理从登录环境填；运行记录删掉", async () => {
    const t = await start();
    const p = t.params();
    const r = await t.rpc.request("claude.installSdk", p);
    const dir = join(t.sdkRoot, VERSION);
    expect(r).toEqual({ dir, version: VERSION, entry: join(dir, "node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs"), bundledClaude: true });
    expect(existsSync(join(dir, "node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs"))).toBe(true);
    // 没有留下暂存目录、锁
    expect(readdirSync(t.sdkRoot)).toEqual([VERSION]);
    const args = readFileSync(join(t.binDir, "args.log"), "utf8").trim().split("\n");
    expect(args.slice(0, 2)).toEqual(["install", "--prefix"]);
    expect(args[2]).toMatch(new RegExp(`/claude-sdk/\\.staging-${VERSION.replaceAll(".", "\\.")}-[0-9a-f]+$`));
    expect(args.slice(-4)).toEqual(PACKAGES);
    expect(readFileSync(join(t.binDir, "env.log"), "utf8")).toBe("HTTPS_PROXY=http://login-proxy:3128\n");
    const lines = t.ev.events.filter((e) => e.event === "claude.installSdk.progress").map((e) => (e as unknown as { line: string }).line);
    expect(lines).toEqual(expect.arrayContaining(["added 4 packages in 1s", "npm warn deprecated something"]));
    await waitFor(() => readdirSync(join(t.root, "clients", t.instanceId, "runs")).filter((n) => n.endsWith(".json")).length === 0);
    // 代理的值不进日志
    expect(t.logs.join("\n")).not.toContain("login-proxy");
    // 再装一次：换掉原来的
    const again = await t.rpc.request("claude.installSdk", t.params({ omitOptional: true }));
    expect(again).toMatchObject({ dir, bundledClaude: false });
    expect(readdirSync(t.sdkRoot)).toEqual([VERSION]);
  });

  it.each([
    ["fail", "npm_failed", "npm error 404 Not Found"],
    ["badver", "sdk_verify_failed", "9.9.9"],
    ["noentry", "sdk_verify_failed", "入口文件"],
  ])("npm %s：报 %s，暂存目录删掉，正式目录不动", async (mode, code, text) => {
    const t = await start({ mode });
    const err = (await t.rpc.request("claude.installSdk", t.params()).catch((e: unknown) => e)) as { code: string; message: string };
    expect(err.code).toBe(code);
    expect(err.message).toContain(text);
    expect(readdirSync(t.sdkRoot)).toEqual([]);
  });

  it("npm 把源地址、代理口令、令牌打出来：事件和错误信息回本机之前打码（8.2，A2 复核第 1 条）", async () => {
    const t = await start({
      mode: "leak",
      loginEnv: [
        ["HTTPS_PROXY", "http://pu:proxypass99@login-proxy:3128"],
        ["npm_config_registry", "https://u:regtoken42@registry.corp/npm"],
        ["npm_config__authToken", "npmtok_abcdef0123456789"],
      ],
    });
    const err = (await t.rpc.request("claude.installSdk", t.params({ inherit: { names: ["HTTPS_PROXY"], prefixes: ["npm_config_"] } })).catch((e: unknown) => e)) as { code: string; message: string };
    expect(err.code).toBe("npm_failed");
    const lines = t.ev.events.filter((e) => e.event === "claude.installSdk.progress").map((e) => (e as unknown as { line: string }).line);
    const all = [err.message, ...lines].join("\n");
    // 从登录环境填的值整个打掉（打过用户信息的那份也算）
    expect(all).toContain("GET 401 ***/x");
    expect(all).toContain("token=***");
    for (const secret of ["proxypass99", "regtoken42", "npmtok_abcdef0123456789", "pu:", "u:regtoken"]) expect(all).not.toContain(secret);
    expect(t.logs.join("\n")).not.toContain("regtoken42");
  });

  it("npmOutputRedactor：先打地址里的用户信息，再打从登录环境填进来的值；本机给的值、NO_PROXY、短值不打", () => {
    const r = npmOutputRedactor(
      { PATH: "/usr/bin:/bin", NO_PROXY: "127.0.0.1" },
      { PATH: "/usr/bin:/bin", NO_PROXY: "127.0.0.1,corp.lan", npm_config_x: "abcdefghij", npm_config_y: "1", HTTPS_PROXY: "http://a:b@p:1" },
    );
    expect(r("PATH /usr/bin:/bin, x=abcdefghij y=1 no=127.0.0.1,corp.lan https://user:pw@h/x http://a:b@p:1")).toBe(
      "PATH /usr/bin:/bin, x=*** y=1 no=127.0.0.1,corp.lan https://***@h/x ***",
    );
  });

  it("找不到 npm：npm_not_found", async () => {
    const t = await start();
    await expect(t.rpc.request("claude.installSdk", t.params({ npm: join(t.binDir, "nope") }))).rejects.toMatchObject({ code: "npm_not_found" });
    expect(readdirSync(t.sdkRoot)).toEqual([]);
  });

  it("锁：别的活着的进程拿着就回 busy；锁里的进程没了是上一次留下的，删掉照装", async () => {
    const t = await start();
    mkdirSync(t.sdkRoot, { recursive: true });
    const lock = join(t.sdkRoot, `.install-${VERSION}.lock`);
    // 测试进程自己活着（启动滴答不写，按活着算）
    writeFileSync(lock, JSON.stringify({ pid: process.pid, startTicks: null }));
    await expect(t.rpc.request("claude.installSdk", t.params())).rejects.toMatchObject({ code: "sdk_install_busy" });
    expect(existsSync(lock)).toBe(true);
    writeFileSync(lock, JSON.stringify({ pid: 2 ** 22 + 12345, startTicks: 1 }));
    await expect(t.rpc.request("claude.installSdk", t.params())).resolves.toMatchObject({ version: VERSION });
    expect(existsSync(lock)).toBe(false);
  });

  it("上次换到一半：正式目录没了、旧目录里有完整的一份就挪回来；暂存目录删掉", async () => {
    const t = await start({ mode: "fail" });
    const old = join(t.sdkRoot, `.old-${VERSION}-deadbeef`);
    mkdirSync(join(old, "node_modules/@anthropic-ai/claude-agent-sdk"), { recursive: true });
    writeFileSync(join(old, "node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs"), "");
    mkdirSync(join(t.sdkRoot, `.staging-${VERSION}-cafebabe`));
    await expect(t.rpc.request("claude.installSdk", t.params())).rejects.toMatchObject({ code: "npm_failed" });
    expect(readdirSync(t.sdkRoot).sort()).toEqual([VERSION]);
  });

  it("超时：停下 npm，报 npm_failed", async () => {
    const t = await start({ mode: "hang", timeoutMs: 1500 });
    await expect(t.rpc.request("claude.installSdk", t.params())).rejects.toMatchObject({ code: "npm_failed" });
    const pid = Number(readFileSync(join(t.binDir, "pid"), "utf8").trim());
    await waitFor(() => !existsSync(`/proc/${pid}`) || readFileSync(`/proc/${pid}/stat`, "utf8").includes(") Z"));
    expect(readdirSync(t.sdkRoot)).toEqual([]);
  });

  it("参数不合格（版本、包名）：按协议错误断开，不起 npm", () => {
    // schema 层的核对（不合格的 REQ 断开连接，见 mux.test）；这里只核对 schema 本身
    return import("../src/protocol/schema.ts").then(({ claudeInstallSdkParamsSchema }) => {
      const ok = { installId: "sdk_1", version: VERSION, packages: PACKAGES, omitOptional: false, npm: "/usr/bin/npm", env: {}, inherit: null };
      expect(claudeInstallSdkParamsSchema.safeParse(ok).success).toBe(true);
      expect(claudeInstallSdkParamsSchema.safeParse({ ...ok, version: "../x" }).success).toBe(false);
      expect(claudeInstallSdkParamsSchema.safeParse({ ...ok, packages: ["--registry=http://evil"] }).success).toBe(false);
      expect(claudeInstallSdkParamsSchema.safeParse({ ...ok, npm: "npm" }).success).toBe(false);
    });
  });
});

describe.runIf(isLinux)("proc.spawn 起 claude-runner：核对哈希（8.2）", () => {
  it("路径要是 <根>/bin/<助手版本>/claude-runner.mjs、内容的 sha256 等于 HELLO 里的；对不上 runner_mismatch，不起", async () => {
    const runner = Buffer.from("process.stdout.write('runner-ok\\n');\n");
    const hash = createHash("sha256").update(runner).digest("hex");
    const t = await start({ hello: { claudeRunnerHash: hash } });
    const dir = join(t.root, "bin", t.facts.helperVersion);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "claude-runner.mjs");
    writeFileSync(file, runner);
    const base = { kind: "agent" as const, command: process.execPath, env: { PATH: PATH_ENV }, cwd: "/", scratch: null, claudeRunner: true as const };
    const p = await spawnRemote(t.rpc, t.local.mux, { processId: `prc_${randHex(8)}`, ...base, args: [file] });
    await p.stdoutEnded;
    expect(p.stdout()).toBe("runner-ok\n");
    // 路径不对
    const other = join(t.binDir, "claude-runner.mjs");
    writeFileSync(other, runner);
    await expect(spawnRemote(t.rpc, t.local.mux, { processId: `prc_${randHex(8)}`, ...base, args: [other] })).rejects.toMatchObject({ code: "runner_mismatch" });
    // 内容被改
    writeFileSync(file, "process.exit(3)\n");
    await expect(spawnRemote(t.rpc, t.local.mux, { processId: `prc_${randHex(8)}`, ...base, args: [file] })).rejects.toMatchObject({ code: "runner_mismatch" });
  });

  it("本机没传 runner（HELLO 里哈希为 null）：一律不起", async () => {
    const t = await start();
    const file = join(t.root, "bin", t.facts.helperVersion, "claude-runner.mjs");
    mkdirSync(join(t.root, "bin", t.facts.helperVersion), { recursive: true });
    writeFileSync(file, "");
    await expect(
      spawnRemote(t.rpc, t.local.mux, { processId: `prc_${randHex(8)}`, kind: "agent", command: process.execPath, args: [file], env: { PATH: PATH_ENV }, cwd: "/", scratch: null, claudeRunner: true }),
    ).rejects.toMatchObject({ code: "runner_mismatch" });
  });
});
