// SPDX-License-Identifier: GPL-3.0-or-later
// 本机这一端的测试用连接：从助手的 stdout 里先找握手行，之后的字节交给本机的 Mux（照 3.5 的做法，C2 的 connection.ts 会做同样的事）。
import { PassThrough, type Readable, type Writable } from "node:stream";
import { BannerScanner, type HeartbeatOptions, Mux } from "../src/protocol/index.ts";
import { NONCE } from "./fixtures.ts";

export interface LocalEnd {
  mux: Mux;
  /** 握手行前面被丢掉的输出。 */
  discarded: Promise<string>;
}

export function connectLocal(helperStdout: Readable, helperStdin: Writable, opts: { heartbeat?: HeartbeatOptions | null; nonce?: string } = {}): LocalEnd {
  const frames = new PassThrough();
  const scanner = new BannerScanner(opts.nonce ?? NONCE);
  let found = false;
  let resolveDiscarded!: (s: string) => void;
  const discarded = new Promise<string>((r) => (resolveDiscarded = r));
  helperStdout.on("data", (chunk: Buffer) => {
    if (found) {
      frames.write(chunk);
      return;
    }
    const r = scanner.push(chunk);
    if (r.state === "found") {
      found = true;
      resolveDiscarded(r.discarded.toString());
      frames.write(r.rest);
    } else if (r.state === "overflow") {
      resolveDiscarded(r.discarded.toString());
      frames.destroy(new Error("没找到握手行"));
    }
  });
  helperStdout.on("end", () => frames.end());
  const mux = new Mux({ role: "local", input: frames, output: helperStdin, heartbeat: opts.heartbeat ?? null });
  return { mux, discarded };
}
