// SPDX-License-Identifier: GPL-3.0-or-later
// 附带 Node 的下载和校验（供应链）：哈希不对、文件缺失、大小为 0、下载中断都要停，缓存里不留没校验过的文件。
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  checkDigest,
  ensureNodeArchive,
  nodeArchiveName,
  nodeCachePath,
  nodeDistUrl,
  parseGpgvStatus,
  parseNodePin,
  parseShasums,
  pinFromShasums,
  type FetchLike,
  type NodePin,
} from "./node-dist.ts";

const BODY = Buffer.from("这是一个假的 Node 压缩包，内容随便。".repeat(1000));
const sha = (b: Buffer): string => createHash("sha256").update(b).digest("hex");
const VERSION = "26.13.1";
const FILE = nodeArchiveName(VERSION, "linux-x64");
const pinFor = (hash: string): NodePin => ({ version: VERSION, files: { "linux-x64.tar.xz": hash, "win-x64.zip": "0".repeat(64) } });

let cache: string;
beforeEach(() => {
  cache = mkdtempSync(join(tmpdir(), "od-node-dist-"));
});
afterEach(() => {
  rmSync(cache, { recursive: true, force: true });
});

/** 假 fetch：记下请求的地址，按给的块依次吐出；errorAfter 给了就在吐完那么多块以后让流出错（模拟连接被重置）。 */
function fakeFetch(opts: { chunks?: Buffer[]; status?: number; contentLength?: number | null; errorAfter?: number; noBody?: boolean } = {}): FetchLike & { urls: string[] } {
  const urls: string[] = [];
  const f = (async (url: string) => {
    urls.push(url);
    const chunks = opts.chunks ?? [BODY.subarray(0, 5000), BODY.subarray(5000)];
    let i = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(ctrl) {
        if (opts.errorAfter !== undefined && i >= opts.errorAfter) {
          ctrl.error(new Error("ECONNRESET"));
          return;
        }
        const c = chunks[i++];
        if (c === undefined) ctrl.close();
        else ctrl.enqueue(new Uint8Array(c));
      },
    });
    const total = chunks.reduce((n, c) => n + c.length, 0);
    const cl = opts.contentLength === undefined ? String(total) : opts.contentLength === null ? null : String(opts.contentLength);
    const status = opts.status ?? 200;
    return { ok: status >= 200 && status < 300, status, headers: { get: (n: string) => (n.toLowerCase() === "content-length" ? cl : null) }, body: opts.noBody ? null : body };
  }) as FetchLike & { urls: string[] };
  f.urls = urls;
  return f;
}

const dest = (): string => nodeCachePath(cache, VERSION, FILE);
const leftovers = (): string[] => (existsSync(join(cache, `node-v${VERSION}`)) ? readdirSync(join(cache, `node-v${VERSION}`)) : []);

describe("ensureNodeArchive", () => {
  it("下载、校验通过后放进缓存，只请求官方地址，不留 .part", async () => {
    const fetch = fakeFetch();
    const p = await ensureNodeArchive({ pin: pinFor(sha(BODY)), target: "linux-x64", cacheDir: cache, fetch });
    expect(p).toBe(dest());
    expect(readFileSync(p).equals(BODY)).toBe(true);
    expect(fetch.urls).toEqual([`https://nodejs.org/dist/v${VERSION}/${FILE}`]);
    expect(leftovers()).toEqual([FILE]);
  });

  it("缓存里有且哈希对：不联网，直接用", async () => {
    mkdirSync(join(cache, `node-v${VERSION}`), { recursive: true });
    writeFileSync(dest(), BODY);
    const fetch = fakeFetch();
    expect(await ensureNodeArchive({ pin: pinFor(sha(BODY)), target: "linux-x64", cacheDir: cache, fetch })).toBe(dest());
    expect(fetch.urls).toEqual([]);
  });

  it("下载的哈希不对：停，不放进缓存，不留 .part", async () => {
    const fetch = fakeFetch();
    await expect(ensureNodeArchive({ pin: pinFor("a".repeat(64)), target: "linux-x64", cacheDir: cache, fetch })).rejects.toThrow(/Node 校验失败：下载的 .* SHA-256 不对/);
    expect(leftovers()).toEqual([]);
  });

  it("缓存里的哈希不对：停，不删也不重新下（留给人看）", async () => {
    mkdirSync(join(cache, `node-v${VERSION}`), { recursive: true });
    writeFileSync(dest(), Buffer.from("被改过的"));
    const fetch = fakeFetch();
    await expect(ensureNodeArchive({ pin: pinFor(sha(BODY)), target: "linux-x64", cacheDir: cache, fetch })).rejects.toThrow(/缓存里的 .*SHA-256 不对.*手动删掉/);
    expect(fetch.urls).toEqual([]);
    expect(readFileSync(dest(), "utf8")).toBe("被改过的");
  });

  it("文件缺失：不许联网时停", async () => {
    await expect(ensureNodeArchive({ pin: pinFor(sha(BODY)), target: "linux-x64", cacheDir: cache, fetch: null })).rejects.toThrow(/缓存里没有 .*不许联网/);
  });

  it("文件缺失：服务器 404 时停", async () => {
    const fetch = fakeFetch({ status: 404 });
    await expect(ensureNodeArchive({ pin: pinFor(sha(BODY)), target: "linux-x64", cacheDir: cache, fetch })).rejects.toThrow(/Node 下载失败：.*HTTP 404/);
    expect(leftovers()).toEqual([]);
  });

  it("没有响应体：停", async () => {
    const fetch = fakeFetch({ noBody: true });
    await expect(ensureNodeArchive({ pin: pinFor(sha(BODY)), target: "linux-x64", cacheDir: cache, fetch })).rejects.toThrow(/响应没有内容/);
  });

  it("node.json 里没有这个目标的哈希：停，不下载", async () => {
    const fetch = fakeFetch();
    const pin: NodePin = { version: VERSION, files: { "win-x64.zip": sha(BODY) } };
    await expect(ensureNodeArchive({ pin, target: "linux-x64", cacheDir: cache, fetch })).rejects.toThrow(/没有 linux-x64.tar.xz 的哈希/);
    expect(fetch.urls).toEqual([]);
  });

  it("下载到的大小为 0：停（哪怕钉的就是空文件的哈希）", async () => {
    const empty = Buffer.alloc(0);
    const fetch = fakeFetch({ chunks: [] });
    await expect(ensureNodeArchive({ pin: pinFor(sha(empty)), target: "linux-x64", cacheDir: cache, fetch })).rejects.toThrow(/大小是 0/);
    expect(leftovers()).toEqual([]);
  });

  it("缓存里是空文件：停", async () => {
    mkdirSync(join(cache, `node-v${VERSION}`), { recursive: true });
    writeFileSync(dest(), "");
    await expect(ensureNodeArchive({ pin: pinFor(sha(BODY)), target: "linux-x64", cacheDir: cache, fetch: null })).rejects.toThrow(/缓存里的 .*大小是 0/);
  });

  it("下载中断（流出错）：停，不留 .part", async () => {
    const fetch = fakeFetch({ errorAfter: 1 });
    await expect(ensureNodeArchive({ pin: pinFor(sha(BODY)), target: "linux-x64", cacheDir: cache, fetch })).rejects.toThrow(/Node 下载失败：.*ECONNRESET/);
    expect(leftovers()).toEqual([]);
  });

  it("下载中断（服务器提前关连接，收到的比 Content-Length 少）：停", async () => {
    const fetch = fakeFetch({ chunks: [BODY.subarray(0, 100)], contentLength: BODY.length });
    await expect(ensureNodeArchive({ pin: pinFor(sha(BODY)), target: "linux-x64", cacheDir: cache, fetch })).rejects.toThrow(/下载中断：Content-Length/);
    expect(leftovers()).toEqual([]);
  });

  it("没有 Content-Length、内容截断：靠哈希挡住", async () => {
    const fetch = fakeFetch({ chunks: [BODY.subarray(0, 100)], contentLength: null });
    await expect(ensureNodeArchive({ pin: pinFor(sha(BODY)), target: "linux-x64", cacheDir: cache, fetch })).rejects.toThrow(/SHA-256 不对/);
    expect(leftovers()).toEqual([]);
  });

  it("上次留下的 .part 不算数：重新下载并覆盖", async () => {
    mkdirSync(join(cache, `node-v${VERSION}`), { recursive: true });
    writeFileSync(`${dest()}.part`, "半截");
    const fetch = fakeFetch();
    await ensureNodeArchive({ pin: pinFor(sha(BODY)), target: "linux-x64", cacheDir: cache, fetch });
    expect(leftovers()).toEqual([FILE]);
  });
});

describe("checkDigest", () => {
  it("对得上返回 null，不对说清期望和实际", () => {
    expect(checkDigest("f", { size: 3, sha256: "ab" }, "ab")).toBeNull();
    expect(checkDigest("f", { size: 3, sha256: "ab" }, "cd")).toMatch(/期望 cd，实际 ab/);
    expect(checkDigest("f", { size: 0, sha256: "ab" }, "ab")).toMatch(/大小是 0/);
  });
});

describe("node.json", () => {
  it("仓库里的 node.json 格式对，两个目标都钉了", () => {
    const pin = parseNodePin(JSON.parse(readFileSync(new URL("../node.json", import.meta.url), "utf8")));
    expect(Object.keys(pin.files).sort()).toEqual(["linux-x64.tar.xz", "win-x64.zip"]);
  });

  it("格式不对的拒绝", () => {
    expect(() => parseNodePin({ version: "26.13", files: {} })).toThrow(/version/);
    expect(() => parseNodePin({ version: "26.13.1", files: { "win-x64.zip": "E2EDDA" } })).toThrow(/64 位小写/);
    expect(() => parseNodePin({ version: "26.13.1" })).toThrow(/files/);
  });

  it("地址只用 nodejs.org/dist", () => {
    expect(nodeDistUrl("26.13.1", "SHASUMS256.txt")).toBe("https://nodejs.org/dist/v26.13.1/SHASUMS256.txt");
    expect(nodeArchiveName("26.13.1", "win-x64")).toBe("node-v26.13.1-win-x64.zip");
  });
});

describe("钉版本（pin-node.ts 用的纯函数）", () => {
  const h1 = "1".repeat(64);
  const h2 = "2".repeat(64);
  const sums = `${h1}  node-v26.13.1-win-x64.zip\n${h2}  node-v26.13.1-linux-x64.tar.xz\n${"3".repeat(64)}  node-v26.13.1.tar.gz\n`;

  it("从 SHASUMS256.txt 取两个目标的哈希", () => {
    expect(pinFromShasums("26.13.1", parseShasums(sums), "x <F>")).toEqual({ version: "26.13.1", signer: "x <F>", files: { "win-x64.zip": h1, "linux-x64.tar.xz": h2 } });
  });

  it("SHASUMS256.txt 有怪行、重复、缺目标都报错", () => {
    expect(() => parseShasums(`${h1} node-v26.13.1-win-x64.zip\n`)).toThrow(/格式不对/);
    expect(() => parseShasums(`${h1}  a\n${h2}  a\n`)).toThrow(/两次/);
    expect(() => pinFromShasums("26.13.1", parseShasums(`${h1}  node-v26.13.1-win-x64.zip\n`), "x")).toThrow(/没有 node-v26.13.1-linux-x64.tar.xz/);
  });

  it("gpgv 的状态：GOODSIG 加 VALIDSIG 才通过，取主钥指纹", () => {
    const fpr = "5BE8A3F6C8A5C01D106C0AD820B1A390B168D356";
    const ok = [
      "[GNUPG:] NEWSIG",
      `[GNUPG:] GOODSIG 20B1A390B168D356 Antoine du Hamel <antoine.duhamel@platformatic.dev>`,
      `[GNUPG:] VALIDSIG ${fpr} 2026-11-11 1762879348 0 4 0 22 10 00 ${fpr}`,
    ].join("\n");
    expect(parseGpgvStatus(ok)).toEqual({ ok: true, primaryFingerprint: fpr, uid: "Antoine du Hamel <antoine.duhamel@platformatic.dev>", reason: null });
    expect(parseGpgvStatus(`${ok}\n[GNUPG:] BADSIG 20B1A390B168D356 x`).ok).toBe(false);
    expect(parseGpgvStatus("[GNUPG:] NEWSIG\n[GNUPG:] ERRSIG 20B1A390B168D356 22 10 00 1762879348 9 -\n[GNUPG:] NO_PUBKEY 20B1A390B168D356").ok).toBe(false);
    expect(parseGpgvStatus("gpgv: Good signature from x").ok).toBe(false);
    expect(parseGpgvStatus(ok.replace(/\n.*VALIDSIG.*/, "")).reason).toMatch(/VALIDSIG/);
  });
});
