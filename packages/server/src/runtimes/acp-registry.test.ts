// SPDX-License-Identifier: GPL-3.0-or-later
// ACP 注册表（m4-spec 4.7）：解析、容错、平台名。fetch 是假的，不连外网。
import { describe, expect, it } from "vitest";
import { ACP_REGISTRY_URL, fetchAcpRegistry, parseAcpRegistry, registryPlatformKeys, type FetchLike } from "./acp-registry.ts";

const SHA = "a".repeat(64);

function sampleRegistry(): unknown {
  return {
    version: "1.0.0",
    agents: [
      {
        id: "gemini",
        name: "Gemini CLI",
        version: "0.68.0",
        description: "Google 的智能体",
        repository: "https://github.com/google-gemini/gemini-cli",
        authors: ["Google"],
        license: "Apache-2.0",
        distribution: { npx: { package: "@google/gemini-cli@0.68.0", args: ["--acp"] } },
      },
      {
        id: "goose",
        name: "goose",
        version: "1.59.2",
        distribution: {
          binary: {
            "linux-x86_64": { archive: "https://example.com/goose-x86_64-unknown-linux-gnu.tar.bz2", cmd: "./goose", args: ["acp"], sha256: SHA.toUpperCase() },
            "linux-x86_64-musl": { archive: "https://example.com/goose-musl.tar.bz2", cmd: "./goose", args: ["acp"] },
            // 校验和格式不对：这个平台整个丢掉，不能当成"没有校验和"。
            "darwin-aarch64": { archive: "https://example.com/goose-darwin.tar.bz2", cmd: "./goose", sha256: "abc" },
            // 不是 https：丢掉。
            "windows-x86_64": { archive: "http://example.com/goose.zip", cmd: "./goose.exe", sha256: SHA },
          },
        },
      },
      { id: "fast-agent", name: "fast-agent", version: "0.10.1", distribution: { uvx: { package: "fast-agent-acp==0.10.1", args: ["-x"], env: { FAST_AGENT_MODEL: "x" } } } },
      { id: "../evil", name: "坏编号", version: "1.0.0", distribution: { npx: { package: "x@1.0.0" } } },
      { id: "nodist", name: "没有发布方式", version: "1.0.0", distribution: {} },
      { name: "没有编号", version: "1.0.0", distribution: { npx: { package: "x@1.0.0" } } },
      "不是对象",
    ],
    extensions: [],
  };
}

describe("解析注册表", () => {
  it("好的条目留下，坏的跳过并说明；binary 按平台逐个检查", () => {
    const { entries, skipped } = parseAcpRegistry(sampleRegistry());
    expect(entries.map((e) => e.id)).toEqual(["gemini", "goose", "fast-agent"]);
    expect(skipped.map((s) => s.id)).toEqual(["../evil", "nodist", "?", "?"]);
    const gemini = entries[0]!;
    expect(gemini).toMatchObject({ name: "Gemini CLI", license: "Apache-2.0", licenseUrl: null, icon: null, website: null });
    expect(gemini.distribution.npx).toEqual({ package: "@google/gemini-cli@0.68.0", args: ["--acp"], env: {} });
    const goose = entries[1]!.distribution.binary!;
    expect(Object.keys(goose)).toEqual(["linux-x86_64", "linux-x86_64-musl"]);
    expect(goose["linux-x86_64"]!.sha256).toBe(SHA);
    expect(goose["linux-x86_64-musl"]!.sha256).toBeNull();
    expect(entries[2]!.distribution.uvx).toEqual({ package: "fast-agent-acp==0.10.1", args: ["-x"], env: { FAST_AGENT_MODEL: "x" } });
  });

  it("整体不对：报错", () => {
    expect(() => parseAcpRegistry({ version: "1" })).toThrow("agents");
  });
});

describe("拉注册表", () => {
  it("用注入的 fetch 拉官方地址", async () => {
    const urls: string[] = [];
    const fetch: FetchLike = async (url) => {
      urls.push(url);
      return { ok: true, status: 200, json: async () => sampleRegistry(), arrayBuffer: async () => new ArrayBuffer(0) };
    };
    const entries = await fetchAcpRegistry(fetch);
    expect(urls).toEqual([ACP_REGISTRY_URL]);
    expect(entries).toHaveLength(3);
  });

  it("HTTP 出错、连不上：报错并写明", async () => {
    const http: FetchLike = async () => ({ ok: false, status: 503, json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0) });
    await expect(fetchAcpRegistry(http)).rejects.toThrow("HTTP 503");
    const down: FetchLike = async () => {
      throw new Error("getaddrinfo ENOTFOUND cdn.agentclientprotocol.com");
    };
    await expect(fetchAcpRegistry(down)).rejects.toThrow("拉取 ACP 注册表失败：getaddrinfo ENOTFOUND");
  });

  it("接受标准的 fetch（类型上）", () => {
    const f: (fetch: typeof globalThis.fetch) => Promise<unknown[]> = fetchAcpRegistry;
    expect(typeof f).toBe("function");
  });
});

describe("平台名", () => {
  it.each([
    ["linux", "x64", "glibc", ["linux-x86_64", "linux-x86_64-musl"]],
    ["linux", "arm64", "musl", ["linux-aarch64-musl"]],
    ["darwin", "arm64", null, ["darwin-aarch64"]],
    ["win32", "x64", null, ["windows-x86_64"]],
    ["freebsd", "x64", null, []],
    ["linux", "ia32", "glibc", []],
  ] as const)("%s %s %s", (platform, arch, libc, keys) => {
    expect(registryPlatformKeys(platform, arch, libc)).toEqual(keys);
  });
});
