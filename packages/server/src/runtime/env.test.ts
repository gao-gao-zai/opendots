// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { agentEnvFrom } from "./env.ts";

const HOST = {
  OS: "Windows_NT",
  NUMBER_OF_PROCESSORS: "8",
  PROCESSOR_ARCHITECTURE: "AMD64",
  PSModulePath: "C:\\Windows\\system32\\WindowsPowerShell\\v1.0\\Modules",
  ALLUSERSPROFILE: "C:\\ProgramData",
  PUBLIC: "C:\\Users\\Public",
  HTTPS_PROXY: "http://127.0.0.1:1080",
  OPENAI_API_KEY: "sk-should-not-pass",
};

it("Windows 上不联网的 Agent 也补上 D-167 那六个系统变量，但没有代理变量", () => {
  const env = agentEnvFrom(HOST, false, "win32");
  expect(Object.keys(env).sort()).toEqual(["ALLUSERSPROFILE", "NUMBER_OF_PROCESSORS", "OS", "PROCESSOR_ARCHITECTURE", "PSModulePath", "PUBLIC"]);
});

it("联网的 Agent 再加上代理变量；密钥一律不带", () => {
  const env = agentEnvFrom(HOST, true, "win32");
  expect(env.OS).toBe("Windows_NT");
  expect(env.HTTPS_PROXY).toBe("http://127.0.0.1:1080");
  expect(env.OPENAI_API_KEY).toBeUndefined();
});

it("别的系统上只有联网时的代理变量", () => {
  expect(agentEnvFrom(HOST, false, "linux")).toEqual({});
  expect(agentEnvFrom(HOST, true, "linux")).toEqual({ HTTPS_PROXY: "http://127.0.0.1:1080" });
});
