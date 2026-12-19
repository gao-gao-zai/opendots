// SPDX-License-Identifier: GPL-3.0-or-later
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { waitForMarker } from "./helpers/command-marker.ts";

const bus = new EventEmitter();
const subscribe = (notify: () => void) => {
  bus.on("change", notify);
  return () => { bus.off("change", notify); };
};
const running = () => ({ status: "running" as const, results: [] });
const failed = () => ({ status: "failed" as const, results: [{ outputTail: "sandbox setup failed" }] });
let dir: string;
function marker() {
  dir = mkdtempSync(join(tmpdir(), "od-marker-"));
  return join(dir, "started.flag");
}

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  expect(bus.listenerCount("change")).toBe(0);
});

test("命令在监听开始前就已启动", async () => {
  const path = marker();
  writeFileSync(path, "");
  await waitForMarker(path, subscribe, running);
});

test("监听开始后收到文件事件，无需新的总线事件", async () => {
  const path = marker();
  const done = waitForMarker(path, subscribe, running);
  writeFileSync(path, "");
  await done;
});

test("命令未写标记就退出，立即报告失败输出", async () => {
  let stopped = false;
  const done = waitForMarker(marker(), subscribe, () => stopped ? failed() : undefined);
  stopped = true;
  bus.emit("change");
  await expect(done).rejects.toThrow("sandbox setup failed");
});

test("命令已经失败时，残留标记不能让等待成功", async () => {
  const path = marker();
  writeFileSync(path, "");
  await expect(waitForMarker(path, subscribe, failed)).rejects.toThrow("sandbox setup failed");
});

test("既无文件也无结束事件时有截止时间", async () => {
  await expect(waitForMarker(marker(), subscribe, running, 10)).rejects.toThrow("started.flag 超时");
});
