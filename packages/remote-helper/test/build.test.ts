// SPDX-License-Identifier: GPL-3.0-or-later
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { helperHelloSchema } from "../src/protocol/index.ts";
import { ARTIFACT, type BuildResult, buildHelper, bundleHelper, externalImports, helperForeignFindings, REPO, scanHelperBundle } from "../scripts/build-lib.ts";
import { INSTANCE, localHello, NONCE } from "./fixtures.ts";
import { connectLocal } from "./local-end.ts";

const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "odr-helper-build-"));
  dirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe("打单文件", () => {
  let r: BuildResult;
  beforeAll(async () => {
    r = await buildHelper(tmp(), { quiet: true });
  }, 120_000);

  it("只出一个 .mjs 和它的 .map，扫描没有发现，只 import Node 内置模块", () => {
    expect(r.findings).toEqual([]);
    expect(r.sha256).toBe(createHash("sha256").update(readFileSync(r.file)).digest("hex"));
    const code = readFileSync(r.file, "utf8");
    expect(code.startsWith("/*! OpenDots remote-helper")).toBe(true);
    expect(externalImports(code).every((s) => s.startsWith("node:"))).toBe(true);
  });

  it("打出来的助手能跑：握手行、HELLO 里的助手版本就是文件的 sha256，stdin 关掉后退出码 0", async () => {
    // 放到 <根>/bin/<助手版本>/helper.mjs（3.4），根目录由助手自己倒推
    const root = tmp();
    const verDir = join(root, "bin", r.sha256);
    mkdirSync(verDir, { recursive: true });
    const helperFile = join(verDir, "helper.mjs");
    copyFileSync(r.file, helperFile);
    const child = spawn(process.execPath, [helperFile, INSTANCE, NONCE], { stdio: ["pipe", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    try {
      if (process.platform === "win32") {
        expect((await once(child, "close"))[0]).toBe(2);
        expect(stderr).toContain("助手不在 <根>/bin/<助手版本>/ 下面，也没给根目录");
        return;
      }
      const local = connectLocal(child.stdout, child.stdin);
      const got = once(local.mux, "hello");
      local.mux.sendHello(localHello());
      const hello = helperHelloSchema.parse((await got)[0]);
      expect(hello.helperVersion).toBe(r.sha256);
      const exited = once(child, "exit");
      child.stdin.end();
      expect((await exited)[0]).toBe(0);
      // 实例目录建在倒推出来的根目录下，退出时放了锁
      expect(existsSync(join(root, "clients", INSTANCE, "instance.json"))).toBe(true);
      expect(existsSync(join(root, "clients", INSTANCE, "helper.lock"))).toBe(false);
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
    }
  });
});

describe("扫描", () => {
  function fakeBundle(code: string, sources: string[]): string {
    const d = tmp();
    writeFileSync(join(d, ARTIFACT), code);
    writeFileSync(join(d, `${ARTIFACT}.map`), JSON.stringify({ version: 3, sources, mappings: "" }));
    return d;
  }
  const ours = join(REPO, "packages/remote-helper/src/main.ts");

  it("混进 Claude Agent SDK 的模块：报 sdk-module", () => {
    const d = fakeBundle("export {};\n", [ours, join(REPO, "node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs")]);
    expect(scanHelperBundle(d).map((f) => f.rule)).toContain("sdk-module");
  });

  it("SDK 的特征串：报 sdk-signature", () => {
    const d = fakeBundle('const x = "CLAUDE_AGENT_SDK_VERSION";\n', [ours]);
    expect(scanHelperBundle(d).map((f) => f.rule)).toContain("sdk-signature");
  });

  it("助手自己和 zod 以外的来源、外部 import：都报", () => {
    const d = fakeBundle('import x from "ws";\nimport("left-pad");\n', [ours, join(REPO, "node_modules/.pnpm/ws@8/node_modules/ws/index.js")]);
    const texts = scanHelperBundle(d).map((f) => f.text);
    expect(texts.some((t) => t.includes("不该打进来的模块") && t.includes("/ws/"))).toBe(true);
    expect(texts).toContain("助手 import 了外部模块：ws");
    expect(texts).toContain("助手 import 了外部模块：left-pad");
  });

  it("是不是主模块的判断：报 main-check", () => {
    const d = fakeBundle("if (import.meta.url === process.argv[1]) {}\n", [ours]);
    expect(scanHelperBundle(d).map((f) => f.rule)).toContain("main-check");
  });

  it("来源审计（打安装包时和另外四个入口分开补的那两条，B1）：只报来源和外部 import，不重复 scan.ts 的通用规则", () => {
    const runnerSrc = join(REPO, "packages/claude-runner/src/main.ts").replaceAll("\\", "/");
    const zod = join(REPO, "node_modules/.pnpm/zod@4.6.7/node_modules/zod/index.js").replaceAll("\\", "/");
    const manifest = { artifact: ARTIFACT, sources: [ours.replaceAll("\\", "/"), zod, runnerSrc, null], lineSources: [] };
    const f = helperForeignFindings(manifest, 'const x = "CLAUDE_AGENT_SDK_VERSION";\nimport y from "node:fs";\nimport("left-pad");\n');
    expect(f.map((x) => x.text)).toEqual([`助手里有不该打进来的模块：${runnerSrc}`, "助手 import 了外部模块：left-pad"]);
    expect(f.every((x) => x.rule === "sdk-module" && x.artifact === ARTIFACT)).toBe(true);
    expect(helperForeignFindings({ artifact: ARTIFACT, sources: [ours.replaceAll("\\", "/"), zod], lineSources: [] }, 'import y from "node:fs";\n')).toEqual([]);
  });
});

describe("打进共用的输出目录（打安装包，B1）", () => {
  it("bundleHelper 只换掉 remote-helper.mjs 和 .map，目录里另外四个入口的产物不动；不扫描", async () => {
    const d = tmp();
    writeFileSync(join(d, "server.mjs"), "// server\n");
    writeFileSync(join(d, "server.mjs.map"), "{}");
    writeFileSync(join(d, ARTIFACT), "// 上一次的\n");
    const file = await bundleHelper(d, { quiet: true });
    expect(file).toBe(join(d, ARTIFACT));
    expect(readdirSync(d).sort()).toEqual([ARTIFACT, `${ARTIFACT}.map`, "server.mjs", "server.mjs.map"]);
    expect(readFileSync(join(d, "server.mjs"), "utf8")).toBe("// server\n");
    expect(readFileSync(file, "utf8").startsWith("/*! OpenDots remote-helper")).toBe(true);
  }, 120_000);
});
