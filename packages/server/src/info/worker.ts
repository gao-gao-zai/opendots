// SPDX-License-Identifier: GPL-3.0-or-later
// 信息搜集的 worker 线程入口（m2-spec 4.3 第 2 条）：HTML 抽正文、转 Markdown。由 worker-run.ts 起，每次一个任务。
import { parentPort, workerData } from "node:worker_threads";
import { htmlToMarkdown } from "./html.ts";

export interface HtmlJob {
  kind: "html";
  html: string;
  baseUrl: string;
  /** 转出来的 Markdown 最多这么多字，超过的在 worker 里就截掉。不给就不截。 */
  maxChars?: number;
}
export type WorkerJob = HtmlJob;

function run(job: WorkerJob): unknown {
  if (job.kind === "html") return htmlToMarkdown(job.html, job.baseUrl, job.maxChars);
  throw new Error(`不认识的任务：${String((job as { kind?: unknown }).kind)}`);
}

if (parentPort) {
  try {
    parentPort.postMessage({ ok: true, value: run(workerData as WorkerJob) });
  } catch (e) {
    parentPort.postMessage({ ok: false, message: e instanceof Error ? e.message : String(e) });
  }
}
