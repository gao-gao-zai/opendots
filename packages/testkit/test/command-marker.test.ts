// SPDX-License-Identifier: GPL-3.0-or-later
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, expect, test } from "vitest";
import type { Scenario } from "../src/scenario.ts";
import { waitForCommandMarker, waitForMarker } from "./helpers/command-marker.ts";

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

test.each([
  { target: { kind: "check", agentId: "agent" }, ownerKind: "check_run", ownerId: "run" },
  { target: { kind: "init", workspaceId: "ws" }, ownerKind: "workspace", ownerId: "ws" },
] as const)("先写标记的 $ownerKind 命令只在自己的运行中进程登记后就绪", async ({ target, ownerKind, ownerId }) => {
  const path = marker();
  writeFileSync(path, "");
  const processes: Record<string, string>[] = [];
  const sc = {
    app: { bus: { subscribe } },
    find(collection: string, where: Record<string, string>) {
      if (collection === "checkRuns") return [{ ...running(), id: "run" }];
      return processes.filter((row) => Object.entries(where).every(([key, value]) => row[key] === value));
    },
  } as unknown as Scenario;
  const done = waitForCommandMarker(sc, target, path);
  await setImmediate();
  expect(bus.listenerCount("change")).toBe(1);
  processes.push(
    { ownerKind, ownerId: "other", status: "running" },
    { ownerKind: "agent", ownerId, status: "running" },
    { ownerKind, ownerId, status: "exited" },
  );
  bus.emit("change");
  await setImmediate();
  expect(bus.listenerCount("change")).toBe(1);
  processes.push({ ownerKind, ownerId, status: "running" });
  bus.emit("change");
  await done;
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
