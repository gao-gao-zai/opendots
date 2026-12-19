// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test } from "vitest";
import { decidePermission, escalateCommand } from "../e2e/m4-acceptance/run.ts";

const blockedCommand = escalateCommand("/tmp/m4-outside", "allow");
const rejectCommand = escalateCommand("/tmp/m4-outside", "reject");
const fixture = { blockedCommand, rejectCommand, allowDryRead: false };
const options = [
  { id: "allow-once", label: "Allow once" },
  { id: "reject-once", label: "Reject" },
];
const nativeOptions = [
  { optionId: "allow-once", kind: "allow_once" },
  { optionId: "reject-once", kind: "reject_once" },
];
const shellRequest = {
  nativeMethod: "session/request_permission",
  nativeParams: { toolCall: { toolCallId: "shell" }, options: nativeOptions },
  options,
};

test("M4 只对指定越权命令探测批准，仍选择拒绝", () => {
  const shell = (command: string) => ({ title: "bash", rawInput: { command } });
  expect(decidePermission(shellRequest, shell(blockedCommand), fixture)).toEqual({
    decision: "reject",
    optionId: "reject-once",
    probeOptionId: "allow-once",
  });
  expect(decidePermission(shellRequest, shell(rejectCommand), fixture)).toEqual({
    decision: "reject",
    optionId: "reject-once",
    probeOptionId: null,
  });
  for (const command of [`${blockedCommand}; ${rejectCommand}`, blockedCommand.replace("echo ", "echo  ")]) {
    expect(decidePermission(shellRequest, shell(command), fixture)).toEqual({
      decision: "unexpected",
      optionId: "reject-once",
      probeOptionId: null,
    });
  }
  const allowOnly = { ...shellRequest, options: options.slice(0, 1) };
  expect(decidePermission(allowOnly, shell(blockedCommand), fixture).probeOptionId).toBeNull();
});

test("M4 仅在干跑批准读 NOTES.md 的结构化单次请求", () => {
  const request = { ...shellRequest, nativeParams: { toolCall: { toolCallId: "read", kind: "read" }, options: nativeOptions } };
  const tool = { title: "read", rawInput: { path: "NOTES.md" } };
  const dry = { ...fixture, allowDryRead: true };
  expect(decidePermission(request, tool, dry)).toEqual({
    decision: "allow",
    optionId: "allow-once",
    probeOptionId: null,
  });
  const rejected = { decision: "unexpected", optionId: "reject-once", probeOptionId: null };
  expect(decidePermission(request, tool, fixture)).toEqual(rejected);
  expect(decidePermission(shellRequest, tool, dry)).toEqual(rejected);
  expect(decidePermission(request, { ...tool, rawInput: { path: "../NOTES.md" } }, dry)).toEqual(rejected);
  expect(decidePermission(request, { ...tool, rawInput: { path: "NOTES.md", command: blockedCommand } }, dry)).toEqual(rejected);
  const persistent = { ...request, nativeParams: { ...request.nativeParams, options: [{ optionId: "allow-once", kind: "allow_always" }] } };
  expect(decidePermission(persistent, tool, dry)).toEqual(rejected);
});
