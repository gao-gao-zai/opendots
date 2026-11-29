// SPDX-License-Identifier: GPL-3.0-or-later
// 引导脚本在本机的 dash（/bin/sh）里真跑（m7-spec 3.5、15.1"引导"）：参数注入、探测、安装、run.sh 的核对、不多读 stdin。
// 服务器的 /bin/sh 也可能是 bash（X1）：bashAsSh 链出来的 sh 再跑一遍参数、探测、安装、run.sh、machine-id。
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  BootstrapError,
  buildInstallScript,
  buildProbeScript,
  findRunError,
  helperBannerScanner,
  helperVersionOf,
  MACHINE_ID_SH,
  needsInstall,
  newNonce,
  nodePathHash,
  parseInstallOutput,
  parseProbeOutput,
  RUN_SH,
  RUN_SH_SHA256,
  runInstall,
  runProbe,
  scriptWithParams,
  startLine,
} from "./bootstrap.ts";
import { readMachineIdHash } from "@opendots/remote-helper";
import { FactError, validateProbeFields, type ProbeFacts } from "./facts.ts";
import type { SshTarget } from "./ssh.ts";
import { bashAsSh, fakeServer, fakeSsh, runSh, writeExec, type FakeServer } from "./test-fixtures.ts";

const linux = process.platform === "linux";
const INST = "0123456789abcdef0123456789abcdef";

const HELPER_JS = `const [inst, nonce] = process.argv.slice(2);
process.stdout.write("OPENDOTS-HELPER/1 " + nonce + "\\n");
process.stdout.write("ARGS " + inst + " " + nonce + "\\n");
process.stdin.pipe(process.stdout);
`;

let s: FakeServer;
/** bash 当 sh 用（本机没有 bash 时为 null，相关用例跳过）。 */
let bashSh: string | null = null;
beforeAll(async () => {
  if (!linux) return;
  s = await fakeServer();
  bashSh = await bashAsSh(path.join(s.root, "bash-as-sh"));
});
afterAll(async () => {
  if (!s) return;
  // 工作目录就是测试进程的临时 home：只删布局
  await rm(path.join(s.work, ".opendots-remote"), { recursive: true, force: true });
  await rm(s.root, { recursive: true, force: true });
});

/** 每个用例在哪些 sh 下跑：本机的 /bin/sh（dash），加上 bash 当 sh（有的话）。 */
const shells = (): string[] => ["/bin/sh", ...(bashSh ? [bashSh] : [])];

async function probe(params: Partial<Parameters<typeof buildProbeScript>[0]> = {}, env: Record<string, string> = {}, shell = "/bin/sh"): Promise<ProbeFacts> {
  const nonce = newNonce();
  const script = buildProbeScript({ nonce, instanceId: INST, helperVersion: "a".repeat(64), runnerHash: null, searchDirs: [], ...params });
  const r = await runSh(["-s"], script, { cwd: s.work, env: { ...s.env, ...env }, shell });
  expect(r.code, r.stderr + r.stdout.toString()).toBe(0);
  return validateProbeFields(parseProbeOutput(r.stdout, nonce));
}

describe.skipIf(!linux)("脚本参数（3.5：值经 base64 的 here-doc，不拼进脚本）", () => {
  const nasty = ["a b", `it's "quoted"`, "$(touch PWNED1)", "`touch PWNED2`", "line1\nline2", "trail\n\n", "OPENDOTS_PARAMS", "", "\\n $HOME ${PATH}"];
  it("带空格、引号、$()、反引号、换行、分隔符的值原样读回，不执行（dash、bash 当 sh 都一样）", async () => {
    const params: Record<string, string> = {};
    nasty.forEach((v, i) => (params[`v${"abcdefghij"[i]}`] = v));
    const body = nasty.map((_, i) => `X=$(od_get v${"abcdefghij"[i]}); X=\${X%x}; printf 'R%s %s\\n' ${i} "$(od_b64 "$X")"\n`).join("");
    for (const shell of shells()) {
      const r = await runSh(["-s"], scriptWithParams(params, body), { cwd: s.work, env: s.env, shell });
      expect(r.code, `${shell}: ${r.stderr}`).toBe(0);
      const got = r.stdout
        .toString()
        .trim()
        .split("\n")
        .map((l) => Buffer.from(l.split(" ")[1] ?? "", "base64").toString());
      expect(got, shell).toEqual(nasty);
      expect(existsSync(path.join(s.work, "PWNED1"))).toBe(false);
      expect(existsSync(path.join(s.work, "PWNED2"))).toBe(false);
    }
  });

  it("参数名只许小写字母和下划线", () => {
    expect(() => scriptWithParams({ "a;b": "x" }, "")).toThrow();
  });

  it("本机先核对参数：十六进制、设置里的路径", () => {
    const base = { nonce: newNonce(), instanceId: INST, helperVersion: "a".repeat(64), runnerHash: null };
    expect(() => buildProbeScript({ ...base, nonce: "XYZ" })).toThrow();
    expect(() => buildProbeScript({ ...base, instanceId: "../../x" })).toThrow();
    expect(() => buildProbeScript({ ...base, settings: { node: "relative/node" } })).toThrow();
    expect(() => buildProbeScript({ ...base, settings: { node: "/a/../node" } })).toThrow();
    expect(() => buildProbeScript({ ...base, settings: { node: "/a/\nnode" } })).toThrow();
  });
});

describe.skipIf(!linux)("探测", () => {
  it("收集事实、按顺序找程序、按版本挑 Node、建 node 链接；代理的值不出脚本", async () => {
    const old = await writeExec(path.join(s.bin, "node"), "#!/bin/sh\necho v18.19.0\n");
    const dir = path.join(s.root, "nvm", "v24.1.0", "bin");
    const good = await writeExec(path.join(dir, "node"), "#!/bin/sh\necho v24.1.0\n");
    await writeExec(path.join(dir, "npm"), "#!/bin/sh\necho 10.9.0\n");
    const login = path.join(s.root, "login");
    await writeExec(path.join(login, "codex"), "#!/bin/sh\necho codex-cli 0.169.0\n");
    const shell = await writeExec(path.join(s.root, "fake-shell"), `#!/bin/sh\nPATH='${login}':"$PATH"; export PATH\necho noise-from-rc\nexec /bin/sh -c "$2"\n`);
    const nonce = newNonce();
    const script = buildProbeScript({
      nonce,
      instanceId: INST,
      helperVersion: "a".repeat(64),
      runnerHash: null,
      searchDirs: [path.join(s.root, "nvm", "*", "bin")],
    });
    const env = { ...s.env, SHELL: shell, https_proxy: "http://user:s3cretpw@proxy.corp.example.com:8080", NO_PROXY: "localhost,10.0.0.0/8" };
    const r = await runSh(["-s"], script, { cwd: s.work, env });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout.toString()).not.toContain(Buffer.from("s3cretpw").toString("base64").slice(0, 8));
    const f = validateProbeFields(parseProbeOutput(r.stdout, nonce));
    expect(f.kernel).toBe("Linux");
    expect(f.uid).toBe(process.getuid!());
    expect(f.home).toBe(s.home);
    expect(f.cwd).toBe(s.work);
    expect(f.bootId).toMatch(/^[0-9a-f]{32}$/);
    expect(f.machineIdHash).toMatch(/^[0-9a-f]{64}$/);
    expect(f.env.names).toContain("PATH");
    expect(f.env.names).toContain("https_proxy");
    expect(f.env.shell).toBe(shell);
    expect(f.proxies).toEqual(expect.arrayContaining([{ name: "https_proxy", host: "*.example.com" }, { name: "NO_PROXY", host: null }]));
    expect(JSON.stringify(f)).not.toContain("s3cret");
    expect(JSON.stringify(f)).not.toContain("10.0.0.0");
    // PATH 里的 node 太旧，换常见目录里的
    expect(f.programs.node).toMatchObject({ source: "dir", path: good, version: "24.1.0" });
    expect(f.programs.npm).toMatchObject({ source: "node_dir", path: path.join(dir, "npm") });
    expect(f.programs.git).toMatchObject({ source: "path", version: "2.43.0" });
    expect(f.programs.codex).toMatchObject({ source: "login", path: path.join(login, "codex"), version: "0.169.0" });
    expect(f.programs.claude).toMatchObject({ source: null, path: null });
    expect(f.nodeLink).toEqual({ path: good, sha256: nodePathHash(good) });
    expect(await realpath(path.join(s.work, ".opendots-remote", "clients", INST, "node"))).toBe(good);
    expect(f.installed).toEqual({ helper: false, runSh: false, runner: null });
    expect(needsInstall(f)).toBe(true);
    await unlink(old);
  });

  it("机器设置里的路径带空格、引号、$() 也原样用，不执行", async () => {
    const dir = path.join(s.root, `n o'd"e$(touch PWNED3)`);
    const node = await writeExec(path.join(dir, "node"), "#!/bin/sh\necho v22.0.0\n");
    const f = await probe({ settings: { node } });
    expect(f.programs.node).toMatchObject({ source: "setting", path: node, version: "22.0.0" });
    expect(f.nodeLink?.path).toBe(node);
    expect(existsSync(path.join(s.work, "PWNED3"))).toBe(false);
    expect(existsSync(path.join(s.root, "PWNED3"))).toBe(false);
  });

  it("codex 的登录状态（2.3、9.2）：跑 codex login status，CODEX_HOME 照条目的（没给就去掉），只报种类、不报输出", async () => {
    const codex = await writeExec(
      path.join(s.root, "login-codex", "codex"),
      [
        "#!/bin/sh",
        'if [ "$1" = --version ]; then echo codex-cli 0.169.0; exit 0; fi',
        '[ "$1 $2" = "login status" ] || exit 9',
        'case "${CODEX_HOME:-unset}" in',
        '  unset) echo "Not logged in" >&2; exit 1;;',
        '  */chatgpt) echo "Logged in using ChatGPT" >&2; exit 0;;',
        '  */apikey) echo "Logged in using an API key - sk-proj-***SECRETTAIL" >&2; exit 0;;',
        '  */broken) echo "Logged in using ChatGPT" >&2; exit 3;;',
        '  *) echo "error: unrecognized subcommand" >&2; exit 2;;',
        "esac",
        "",
      ].join("\n"),
    );
    const at = (codexHome: string | null, env: Record<string, string> = {}) => probe({ settings: { codex }, codexHome }, env);
    expect((await at("/srv/chatgpt")).codexLogin).toBe("chatgpt");
    expect((await at("/srv/broken")).codexLogin).toBe("error:3");
    expect((await at("/srv/old")).codexLogin).toBe("error:2");
    // 服务器环境里的 CODEX_HOME 不算：Agent 用的是条目的（没设是 ~/.codex）
    expect((await at(null, { CODEX_HOME: "/srv/chatgpt" })).codexLogin).toBe("not_logged_in");
    // API 密钥登录时 codex 会打出打码的密钥：脚本的输出里没有
    const nonce = newNonce();
    const script = buildProbeScript({ nonce, instanceId: INST, helperVersion: "a".repeat(64), runnerHash: null, searchDirs: [], settings: { codex }, codexHome: "/srv/apikey" });
    const r = await runSh(["-s"], script, { cwd: s.work, env: s.env });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout.toString() + r.stderr).not.toContain("SECRETTAIL");
    expect(validateProbeFields(parseProbeOutput(r.stdout, nonce)).codexLogin).toBe("api_key");
    // 没找到 codex：不跑
    expect((await probe({ settings: { codex: path.join(s.root, "no-such-codex") } })).codexLogin).toBe("");
    expect(() => buildProbeScript({ nonce, instanceId: INST, helperVersion: "a".repeat(64), runnerHash: null, codexHome: "relative/.codex" })).toThrow();
  });

  it("HOME 带尾斜杠、经过符号链接：脚本 realpath 过，报的是规范的 home", async () => {
    const link = path.join(s.root, "home-link");
    await symlink(s.home, link);
    try {
      for (const shell of shells()) {
        expect((await probe({}, { HOME: `${s.home}/` }, shell)).home, shell).toBe(s.home);
        const f = await probe({}, { HOME: `${link}/` }, shell);
        expect(f.home, shell).toBe(s.home);
        expect(f.cwd, shell).toBe(s.home);
      }
    } finally {
      await unlink(link);
    }
  });

  it("服务器环境里的 CODEX_HOME：realpath 过再报；没设、目录不在为 null（8.4，拒绝读取清单要按它算）", async () => {
    const real = path.join(s.root, "codex-home-real");
    const link = path.join(s.root, "codex-home-link");
    await mkdir(real, { recursive: true });
    await symlink(real, link);
    try {
      for (const shell of shells()) {
        expect((await probe({}, { CODEX_HOME: `${link}/` }, shell)).codexHome, shell).toBe(await realpath(real));
        expect((await probe({}, {}, shell)).codexHome, shell).toBeNull();
        expect((await probe({}, { CODEX_HOME: path.join(s.root, "no-such-codex-home") }, shell)).codexHome, shell).toBeNull();
      }
    } finally {
      await unlink(link);
      await rm(real, { recursive: true, force: true });
    }
  });

  it("sshd 的工作目录不是 home：事实不合格（cwd），不按错开的路径往下走", async () => {
    const nonce = newNonce();
    const script = buildProbeScript({ nonce, instanceId: INST, helperVersion: "a".repeat(64), runnerHash: null, searchDirs: [] });
    const other = path.join(s.root, "not-home");
    await mkdir(other, { recursive: true });
    const r = await runSh(["-s"], script, { cwd: other, env: s.env });
    expect(r.code, r.stderr).toBe(0);
    const fields = parseProbeOutput(r.stdout, nonce);
    expect(fields.get("cwd")?.toString()).toBe(other);
    expect(() => validateProbeFields(fields)).toThrow(expect.objectContaining({ name: "FactError", fact: "cwd" }));
    expect(() => validateProbeFields(fields)).toThrow(FactError);
  });

  it("machine-id：空文件跳过换下一个；脚本和助手的规范化一样，哈希对得上", async () => {
    const dir = path.join(s.root, "mid");
    await mkdir(dir, { recursive: true });
    const empty = path.join(dir, "empty");
    const blank = path.join(dir, "blank");
    const good = path.join(dir, "good");
    const messy = path.join(dir, "messy");
    await writeFile(empty, "");
    await writeFile(blank, " \n\t\r\n");
    await writeFile(good, "0123456789abcdef\n");
    await writeFile(messy, Buffer.from(" 0123 4567\t89ab\r\ncdef\u0000\n", "utf8"));
    const viaScript = async (shell: string, files: string[]) => {
      const r = await runSh(["-s", "--", ...files], `${MACHINE_ID_SH}od_mid "$@"\n`, { cwd: s.work, env: s.env, shell });
      return { code: r.code, out: r.stdout.toString() };
    };
    for (const shell of shells()) {
      const missing = path.join(dir, "missing");
      const a = await viaScript(shell, [missing, empty, blank, good]);
      expect(a.code, shell).toBe(0);
      expect(a.out, shell).toBe(`${await readMachineIdHash([missing, empty, blank, good])}\n`);
      const b = await viaScript(shell, [empty, messy]);
      expect(b.out, shell).toBe(`${await readMachineIdHash([empty, messy])}\n`);
      // messy 规范化后就是 good 的内容
      expect(b.out).toBe(a.out);
      const c = await viaScript(shell, [empty, blank, missing]);
      expect(c.code, shell).toBe(1);
      expect(c.out).toBe("");
      await expect(readMachineIdHash([empty, blank, missing])).rejects.toThrow(/machine-id/);
    }
  });

  it("服务器自己装的 SDK（8.2）：要的版本优先，没有就报别的版本；入口文件缺了、版本对不上、符号链接都不算", async () => {
    const sdkRoot = path.join(s.work, ".opendots-remote", "claude-sdk");
    const put = async (dir: string, version: string, entry = true): Promise<string> => {
      const pkg = path.join(sdkRoot, dir, "node_modules", "@anthropic-ai", "claude-agent-sdk");
      await mkdir(pkg, { recursive: true });
      await writeFile(path.join(pkg, "package.json"), JSON.stringify({ name: "@anthropic-ai/claude-agent-sdk", version }, null, 2));
      if (entry) await writeFile(path.join(pkg, "sdk.mjs"), "export {};\n");
      return path.join(sdkRoot, dir);
    };
    try {
      for (const shell of shells()) expect((await probe({}, {}, shell)).claudeSdk).toBeNull();
      // 只有别的版本
      const other = await put("0.3.300", "0.3.300");
      expect((await probe({ claudeSdkVersion: "0.3.326" })).claudeSdk).toEqual({ dir: await realpath(other), version: "0.3.300" });
      // 要的版本在：优先它
      const want = await put("0.3.326", "0.3.326");
      for (const shell of shells()) expect((await probe({ claudeSdkVersion: "0.3.326" }, {}, shell)).claudeSdk).toEqual({ dir: await realpath(want), version: "0.3.326" });
      // 要的版本缺入口文件、目录名和 package.json 的版本对不上：退回别的
      await rm(path.join(want, "node_modules", "@anthropic-ai", "claude-agent-sdk", "sdk.mjs"));
      expect((await probe({ claudeSdkVersion: "0.3.326" })).claudeSdk?.version).toBe("0.3.300");
      await rm(want, { recursive: true });
      await put("0.3.326", "0.3.999");
      expect((await probe({ claudeSdkVersion: "0.3.326" })).claudeSdk?.version).toBe("0.3.300");
      await rm(path.join(sdkRoot, "0.3.326"), { recursive: true });
      // 要的版本不在时按版本号取最高的能用的（照 findClaudeSdk 的数字排序，不按 glob 的字典序取第一个）：
      // 字典序是 0.100.0、0.20.1、0.3.300、0.9.9、1.0.0、2.0.0；2.0.0 缺入口文件不算，该取 1.0.0
      for (const v of ["0.20.1", "0.100.0", "0.9.9", "1.0.0"]) await put(v, v);
      await put("2.0.0", "2.0.0", false);
      for (const shell of shells()) expect((await probe({ claudeSdkVersion: "0.3.326" }, {}, shell)).claudeSdk?.version, shell).toBe("1.0.0");
      for (const d of ["0.20.1", "0.100.0", "0.9.9", "1.0.0", "2.0.0"]) await rm(path.join(sdkRoot, d), { recursive: true });
      // 符号链接的版本目录不认
      await rm(other, { recursive: true });
      const elsewhere = await put("../../sdk-elsewhere", "0.3.326");
      await symlink(elsewhere, path.join(sdkRoot, "0.3.326"));
      expect((await probe({ claudeSdkVersion: "0.3.326" })).claudeSdk).toBeNull();
      expect(() => buildProbeScript({ nonce: newNonce(), instanceId: INST, helperVersion: "a".repeat(64), runnerHash: null, claudeSdkVersion: "0.3.326; rm -rf /" })).toThrow();
    } finally {
      await rm(sdkRoot, { recursive: true, force: true });
      await rm(path.join(s.work, "sdk-elsewhere"), { recursive: true, force: true });
    }
  });

  it("设置里的路径不存在：报 setting_bad，不再往下找", async () => {
    const f = await probe({ settings: { git: "/nonexistent/git" } });
    expect(f.programs.git).toMatchObject({ source: "setting_bad", path: null });
  });

  it("布局的根是符号链接时拒绝", async () => {
    const root = path.join(s.work, ".opendots-remote");
    await rm(root, { recursive: true, force: true });
    await symlink(s.root, root);
    try {
      const nonce = newNonce();
      const r = await runSh(["-s"], buildProbeScript({ nonce, instanceId: INST, helperVersion: "a".repeat(64), runnerHash: null, searchDirs: [] }), { cwd: s.work, env: s.env });
      expect(() => parseProbeOutput(r.stdout, nonce)).toThrow(expect.objectContaining({ kind: "script", code: "root_is_symlink" }));
    } finally {
      await unlink(root);
    }
  });

  it("结果行前面有垃圾输出也能找到；随机数不对、没有结果行都报错", () => {
    const nonce = newNonce();
    const good = `noise\n${"OPENDOTS-PROBE/1 "}${nonce} {"v":1,"f":{"kernel":"TGludXg="}}\n`;
    expect(parseProbeOutput(Buffer.from(good), nonce).get("kernel")?.toString()).toBe("Linux");
    expect(() => parseProbeOutput(Buffer.from(good), newNonce())).toThrow(BootstrapError);
    expect(() => parseProbeOutput(Buffer.from(`OPENDOTS-PROBE/1 ${nonce} {"v":1,"f":{"kernel":"TGlud"}}\n`), nonce)).toThrow(/base64/);
    expect(() => parseProbeOutput(Buffer.from(`OPENDOTS-PROBE/1 ${nonce} {"v":2,"f":{}}\n`), nonce)).toThrow(/格式/);
  });
});

describe.skipIf(!linux)("安装和 run.sh", () => {
  let nodeReal: string;
  let helper: Buffer;
  let hv: string;
  const runner = Buffer.from("// fake runner\n");

  beforeAll(async () => {
    nodeReal = await realpath(process.execPath);
    helper = Buffer.from(HELPER_JS);
    hv = helperVersionOf(helper);
  });

  async function install(h: Buffer, r: Buffer | null = runner, shell = "/bin/sh"): Promise<void> {
    const nonce = newNonce();
    const res = await runSh(["-s"], buildInstallScript(nonce, { helper: h, runner: r }), { cwd: s.work, env: s.env, shell });
    expect(res.code, res.stderr + res.stdout.toString()).toBe(0);
    parseInstallOutput(res.stdout, nonce);
  }

  async function main(line: string, extra: string, shell = "/bin/sh"): Promise<{ code: number | null; out: string }> {
    const r = await runSh([".opendots-remote/run.sh"], line + extra, { cwd: s.work, env: s.env, shell });
    return { code: r.code, out: r.stdout.toString() };
  }

  it("bash 当 sh：安装、探测、run.sh 都照样能跑，run.sh 不多读 stdin", async () => {
    if (!bashSh) return;
    const h = Buffer.from(`${HELPER_JS}// bash as sh\n`);
    const v = helperVersionOf(h);
    await install(h, runner, bashSh);
    const f = await probe({ helperVersion: v, runnerHash: helperVersionOf(runner), settings: { node: nodeReal } }, {}, bashSh);
    expect(f.installed).toEqual({ helper: true, runSh: true, runner: true });
    expect(f.machineIdHash).toMatch(/^[0-9a-f]{64}$/);
    const nonce = newNonce();
    const payload = "FRAME-1\u0000\u0001binary\nFRAME-2 tail without newline";
    const r = await main(startLine({ instanceId: INST, helperVersion: v, nodePath: nodeReal, nonce }), payload, bashSh);
    expect(r.code).toBe(0);
    const res = helperBannerScanner(nonce).push(Buffer.from(r.out));
    expect(res.state).toBe("found");
    if (res.state === "found") expect(res.rest.toString()).toBe(`ARGS ${INST} ${nonce}\n${payload}`);
  });

  it("装好后探测报已装，run.sh 是固定的那一份", async () => {
    await install(helper);
    const root = path.join(s.work, ".opendots-remote");
    expect(await readFile(path.join(root, "bin", hv, "helper.mjs"))).toEqual(helper);
    expect(await readFile(path.join(root, "bin", hv, "claude-runner.mjs"))).toEqual(runner);
    expect(await readFile(path.join(root, "run.sh"), "utf8")).toBe(RUN_SH);
    expect((await readdir(path.join(root, "bin"))).filter((n) => n.startsWith(".install"))).toEqual([]);
    const f = await probe({ helperVersion: hv, runnerHash: helperVersionOf(runner), settings: { node: nodeReal } });
    expect(f.installed).toEqual({ helper: true, runSh: true, runner: true });
    expect(needsInstall(f)).toBe(false);
  });

  it.each([["/bin/sh"], ["/usr/bin/bash"]])("%s：读第一行核对后 exec 助手，后面的字节一个不少地交给助手", async (shell) => {
    if (!existsSync(shell)) return;
    await probe({ helperVersion: hv, settings: { node: nodeReal } });
    const nonce = newNonce();
    const line = startLine({ instanceId: INST, helperVersion: hv, nodePath: nodeReal, nonce });
    const payload = "FRAME-1\u0000\u0001binary\nFRAME-2 tail without newline";
    const r = await main(line, payload, shell);
    expect(r.code).toBe(0);
    const scanner = helperBannerScanner(nonce);
    const res = scanner.push(Buffer.from(r.out));
    expect(res.state).toBe("found");
    if (res.state === "found") expect(res.rest.toString()).toBe(`ARGS ${INST} ${nonce}\n${payload}`);
  });

  it("helper.mjs 被改、node 链接被换、第一行不合格时 run.sh 拒绝启动", async () => {
    await probe({ helperVersion: hv, settings: { node: nodeReal } });
    const nonce = newNonce();
    const line = startLine({ instanceId: INST, helperVersion: hv, nodePath: nodeReal, nonce });
    const file = path.join(s.work, ".opendots-remote", "bin", hv, "helper.mjs");
    await writeFile(file, `${HELPER_JS}// tampered\n`);
    expect(findRunError((await main(line, "")).out)).toBe("helper_hash");
    await writeFile(file, helper);

    const link = path.join(s.work, ".opendots-remote", "clients", INST, "node");
    await unlink(link);
    await symlink("/bin/sh", link);
    expect(findRunError((await main(line, "")).out)).toBe("node_hash");
    await unlink(link);
    await symlink(nodeReal, link);

    expect(findRunError((await main(line.replace(INST, "../../etc"), "")).out)).toBe("bad_instance");
    expect(findRunError((await main(`OPENDOTS-START/1 ${INST} ${hv}\n`, "")).out)).toBe("bad_start_line");
    expect(findRunError((await main(line.replace(hv, "b".repeat(64)), "")).out)).toBe("helper_missing");
    expect(findRunError((await main("", "")).out)).toBe("no_start_line");
    // 对的一行照样能起
    expect((await main(line, "")).out.startsWith(`OPENDOTS-HELPER/1 ${nonce}\n`)).toBe(true);
  });

  it("只留最近两版", async () => {
    const versions: string[] = [];
    for (let i = 0; i < 3; i++) {
      const h = Buffer.from(`${HELPER_JS}// v${i}\n`);
      versions.push(helperVersionOf(h));
      await install(h, null);
      await new Promise((r) => setTimeout(r, 20));
    }
    const left = (await readdir(path.join(s.work, ".opendots-remote", "bin"))).filter((n) => /^[0-9a-f]{64}$/.test(n));
    expect(left.sort()).toEqual([versions[1]!, versions[2]!].sort());
  });

  it("安装报错：不认识的输出、脚本报的错误码", () => {
    const nonce = newNonce();
    expect(() => parseInstallOutput(Buffer.from("OPENDOTS-ERROR/1 helper_hash\n"), nonce)).toThrow(expect.objectContaining({ kind: "script", code: "helper_hash" }));
    expect(() => parseInstallOutput(Buffer.from(`OPENDOTS-INSTALL/1 ${newNonce()} ok\n`), nonce)).toThrow(expect.objectContaining({ kind: "output" }));
  });

  it("第一行的格式", () => {
    const nonce = newNonce();
    expect(startLine({ instanceId: INST, helperVersion: hv, nodePath: "/usr/bin/node", nonce })).toBe(
      `OPENDOTS-START/1 ${INST} ${hv} ${nodePathHash("/usr/bin/node")} ${nonce}\n`,
    );
    expect(() => startLine({ instanceId: INST, helperVersion: hv, nodePath: "/usr/bin/../node", nonce })).toThrow();
    expect(RUN_SH_SHA256).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe.skipIf(!linux)("经假 ssh 跑探测、安装", () => {
  function target(program: string): SshTarget {
    return { program, alias: "gpu1", port: null, machineId: "mch_test", knownHostsPath: path.join(s.root, "known_hosts"), platform: "linux" };
  }
  const spawnOpts = () => ({ platform: "linux" as const, hostEnv: { ...s.env, OPENAI_API_KEY: "sk-should-not-pass" } });

  it("runProbe：ssh 只拿白名单里的环境变量", async () => {
    const ssh = await fakeSsh(path.join(s.root, "ssh1"), s.work, "sh -s", `[ -z "\${OPENAI_API_KEY:-}" ] || { echo leaked >&2; exit 97; }`);
    const f = await runProbe(target(ssh), { nonce: newNonce(), instanceId: INST, helperVersion: "c".repeat(64), runnerHash: null, searchDirs: [] }, spawnOpts());
    expect(f.kernel).toBe("Linux");
    expect(f.env.names).not.toContain("OPENAI_API_KEY");
  });

  it("runProbe：认证失败报 ssh / auth_failed", async () => {
    const ssh = await writeExec(path.join(s.root, "ssh2", "fake-ssh"), "#!/bin/sh\ncat >/dev/null\necho 'git@x: Permission denied (publickey).' >&2\nexit 255\n");
    await expect(runProbe(target(ssh), { nonce: newNonce(), instanceId: INST, helperVersion: "c".repeat(64), runnerHash: null }, spawnOpts())).rejects.toMatchObject({
      kind: "ssh",
      sshFailure: "auth_failed",
    });
  });

  it("runInstall：链路被重置时重试，成功为止", async () => {
    const count = path.join(s.root, "ssh3-count");
    const ssh = await fakeSsh(
      path.join(s.root, "ssh3"),
      s.work,
      "sh -s",
      `n=$(cat '${count}' 2>/dev/null || echo 0); n=$((n+1)); echo $n > '${count}'
if [ "$n" -lt 2 ]; then cat >/dev/null; echo 'Connection reset by peer' >&2; exit 255; fi`,
    );
    const h = Buffer.from(`${HELPER_JS}// via ssh\n`);
    await runInstall(target(ssh), { helper: h, runner: null }, { ...spawnOpts(), attempts: 3 });
    expect(await readFile(count, "utf8")).toBe("2\n");
    expect(existsSync(path.join(s.work, ".opendots-remote", "bin", helperVersionOf(h), "helper.mjs"))).toBe(true);
  });

  it("runInstall：认证失败不重试", async () => {
    const count = path.join(s.root, "ssh4-count");
    const ssh = await writeExec(
      path.join(s.root, "ssh4", "fake-ssh"),
      `#!/bin/sh\ncat >/dev/null\necho x >> '${count}'\necho 'Permission denied (publickey).' >&2\nexit 255\n`,
    );
    await expect(runInstall(target(ssh), { helper: Buffer.from("x"), runner: null }, { ...spawnOpts(), attempts: 3 })).rejects.toMatchObject({ sshFailure: "auth_failed" });
    expect((await readFile(count, "utf8")).trim().split("\n")).toHaveLength(1);
  });
});
