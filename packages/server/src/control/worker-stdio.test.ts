// SPDX-License-Identifier: GPL-3.0-or-later
// 控制模式下 worker 的 stdout（control/worker-stdio.ts）：worker 里的 console.log 不混进协议那一路的 stdout，改走 stderr。
// 对照：直接 new Worker 的话，同样的 console.log 就出现在 stdout 上（这就是要防的）。另查服务里起 worker 都经 createWorker。
import { spawn } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { decodeServiceLine } from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import { createWorker } from "./worker-stdio.ts";

const here = fileURLToPath(new URL(".", import.meta.url));
const EARLY_URL = pathToFileURL(join(here, "early.ts")).href;
const WRAP_URL = pathToFileURL(join(here, "worker-stdio.ts")).href;

const WORKER_CODE = `console.log("worker-says-hi"); console.info("worker-info")`;

/** 带 --control-stdio 起一个 node，跑 code（ESM），等它退出（child 的 exit 事件），返回 stdout、stderr。 */
function runControlNode(code: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", code, "--", "--control-stdio"], { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
    child.on("error", reject);
    child.on("close", (c) => resolve({ code: c, stdout, stderr }));
    child.stdin.end();
  });
}

const workerThenExit = (make: string) => `
const { earlyControl } = await import(${JSON.stringify(EARLY_URL)});
${make}
await new Promise((r) => w.once("exit", r));
await earlyControl.flush();
`;

describe("createWorker：控制模式下 worker 的 stdout 改走 stderr", () => {
  it("控制模式下（真的 --control-stdio 进程）：worker 里 console.log，stdout 上只有协议行，那几行在 stderr", async () => {
    const r = await runControlNode(
      workerThenExit(`const { createWorker } = await import(${JSON.stringify(WRAP_URL)});
const w = createWorker(${JSON.stringify(WORKER_CODE)}, { eval: true });`),
    );
    expect(r.code, r.stderr).toBe(0);
    const lines = r.stdout.split("\n").filter((l) => l !== "");
    expect(lines.map((l) => decodeServiceLine(l).kind)).toEqual(["message"]);
    expect(JSON.parse(lines[0]!)).toMatchObject({ t: "hello" });
    expect(r.stdout).not.toContain("worker-says-hi");
    expect(r.stderr).toContain("worker-says-hi");
    expect(r.stderr).toContain("worker-info");
  }, 30_000);

  it("对照：直接 new Worker 的话，worker 的 console.log 混进了 stdout（协议那一路）", async () => {
    const r = await runControlNode(
      workerThenExit(`const { Worker } = await import("node:worker_threads");
const w = new Worker(${JSON.stringify(WORKER_CODE)}, { eval: true });`),
    );
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain("worker-says-hi");
  }, 30_000);

  it("注入：control: true 时接到给的 sink（end: false，worker 结束后 sink 还开着）；control: false 时不接", async () => {
    const sink = new PassThrough();
    let got = "";
    sink.setEncoding("utf8").on("data", (d: string) => (got += d));
    const w = createWorker(WORKER_CODE, { eval: true }, { control: true, sink });
    await new Promise((r) => w.once("exit", r));
    await new Promise((r) => setImmediate(r));
    expect(got).toContain("worker-says-hi");
    expect(sink.writableEnded).toBe(false);

    const other = new PassThrough();
    let none = "";
    other.setEncoding("utf8").on("data", (d: string) => (none += d));
    const w2 = createWorker(`void 0`, { eval: true }, { control: false, sink: other });
    await new Promise((r) => w2.once("exit", r));
    expect(none).toBe("");
  }, 30_000);

  it("服务里起 worker 都经 createWorker（除了 worker-stdio.ts 自己，没有别处直接 new Worker）", () => {
    const src = join(here, "..");
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (p.endsWith(".ts") && !p.endsWith(".test.ts") && !p.endsWith("worker-stdio.ts")) {
          // 去掉注释再找，免得说明文字里提到的算进去
          const code = readFileSync(p, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
          if (/\bnew Worker\s*\(/.test(code)) offenders.push(p);
        }
      }
    };
    walk(src);
    expect(offenders).toEqual([]);
  });
});
