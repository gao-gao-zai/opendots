// SPDX-License-Identifier: GPL-3.0-or-later
// hostEnv.*（m7-spec 3.6、11.2）：服务器上的电脑任务环境，照本机的 lstat 逐层核对；路径只在本实例的 clients/<实例编号>/ 下面。
import { mkdirSync, mkdtempSync, realpathSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as nativeJoin, posix } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hostEnvHandlers } from "../src/hostenv.ts";
import { OpError } from "../src/protocol/rpc.ts";
import { HOSTENV_ERROR, hostEnvPathsSchema, hostEnvViewResultSchema, OP_SCHEMAS, RPC_ERROR } from "../src/protocol/schema.ts";

const { join } = posix;
let base: string;
let instanceDir: string;
const AGENT = "ag_0000000000000000000000000001";

beforeEach(() => {
  // Keep POSIX protocol paths while using a real directory on the current drive.
  const physical = realpathSync(mkdtempSync(nativeJoin(process.platform === "win32" ? process.cwd() : tmpdir(), "odr-hostenv-")));
  base = physical.replaceAll("\\", "/").replace(/^[A-Za-z]:/, "");
  instanceDir = join(base, ".opendots-remote", "clients", "0123456789abcdef0123456789abcdef");
  mkdirSync(instanceDir, { recursive: true, mode: 0o700 });
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof OpError) return e.code;
    throw e;
  }
  throw new Error("没有报错");
}

describe("hostEnv.*", () => {
  it("prepare 建出 host-work/<短哈希>/env-N/{work,output,tmp}；validate、view 认它；clean 删掉后 view 报 missing", async () => {
    const h = hostEnvHandlers(instanceDir);
    const paths = hostEnvPathsSchema.parse(await h["hostEnv.prepare"]({ agentId: AGENT, environmentGeneration: 1 }));
    expect(paths.root.startsWith(`${instanceDir}/host-work/`)).toBe(true);
    expect(paths.root.endsWith("/env-1")).toBe(true);
    expect(paths).toEqual({ root: paths.root, cwd: `${paths.root}/work`, outputDir: `${paths.root}/output`, tmpDir: `${paths.root}/tmp` });
    // 同代再准备幂等
    expect(await h["hostEnv.prepare"]({ agentId: AGENT, environmentGeneration: 1 })).toEqual(paths);
    expect(await h["hostEnv.validate"]({ agentId: AGENT, environmentGeneration: 1 })).toEqual(paths);
    writeFileSync(join(paths.outputDir, "r.txt"), "12345");
    const view = hostEnvViewResultSchema.parse(await h["hostEnv.view"]({ agentId: AGENT, environmentGeneration: 1 }));
    expect(view).toMatchObject({ ...paths, state: "ready", error: null });
    expect(view.bytes).toBeGreaterThanOrEqual(5);
    expect(await h["hostEnv.clean"]({ agentId: AGENT, environmentGeneration: 1 })).toEqual({});
    expect(await h["hostEnv.clean"]({ agentId: AGENT, environmentGeneration: 1 })).toEqual({});
    expect(await h["hostEnv.view"]({ agentId: AGENT, environmentGeneration: 1 })).toMatchObject({ state: "missing", bytes: null });
    expect(await code(h["hostEnv.validate"]({ agentId: AGENT, environmentGeneration: 1 }))).toBe(HOSTENV_ERROR.missing);
  });

  it("工作目录换成符号链接：validate 报 env_invalid，view 报 invalid，clean 不跟随", async () => {
    const h = hostEnvHandlers(instanceDir);
    const paths = hostEnvPathsSchema.parse(await h["hostEnv.prepare"]({ agentId: AGENT, environmentGeneration: 1 }));
    rmSync(paths.cwd, { recursive: true });
    const outside = join(base, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "keep.txt"), "x");
    symlinkSync(outside, paths.cwd);
    expect(await code(h["hostEnv.validate"]({ agentId: AGENT, environmentGeneration: 1 }))).toBe(HOSTENV_ERROR.invalid);
    expect(await h["hostEnv.view"]({ agentId: AGENT, environmentGeneration: 1 })).toMatchObject({ state: "invalid", error: expect.stringContaining("符号链接") });
    expect(await code(h["hostEnv.clean"]({ agentId: AGENT, environmentGeneration: 1 }))).toBe(HOSTENV_ERROR.invalid);
    expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("x");
  });

  it("归属标记对不上（别的 Agent 的）：env_invalid", async () => {
    const h = hostEnvHandlers(instanceDir);
    const paths = hostEnvPathsSchema.parse(await h["hostEnv.prepare"]({ agentId: AGENT, environmentGeneration: 1 }));
    writeFileSync(join(paths.root, "owner.json"), JSON.stringify({ version: 1, agentId: "ag_other", environmentGeneration: 1 }));
    expect(await code(h["hostEnv.validate"]({ agentId: AGENT, environmentGeneration: 1 }))).toBe(HOSTENV_ERROR.invalid);
  });

  it("参数不合格：bad_params（Agent 编号带斜杠、代数不是正整数、多余字段）", async () => {
    const h = hostEnvHandlers(instanceDir);
    expect(await code(h["hostEnv.prepare"]({ agentId: "../x", environmentGeneration: 1 }))).toBe(RPC_ERROR.badParams);
    expect(await code(h["hostEnv.prepare"]({ agentId: AGENT, environmentGeneration: 0 }))).toBe(RPC_ERROR.badParams);
    expect(await code(h["hostEnv.view"]({ agentId: AGENT, environmentGeneration: 1, root: "/" }))).toBe(RPC_ERROR.badParams);
  });

  it("四个 op 都有 schema（本机校验结果）", () => {
    for (const op of ["hostEnv.prepare", "hostEnv.validate", "hostEnv.clean", "hostEnv.view"] as const) expect(OP_SCHEMAS[op]).toBeDefined();
  });
});
