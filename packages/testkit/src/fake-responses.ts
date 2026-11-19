// SPDX-License-Identifier: GPL-3.0-or-later
// 假 Responses 服务（m5-spec 12.1）：本机 127.0.0.1 上的 OpenAI Responses 接口的替身，记下请求、回固定文字，
// 供 dotToolCheck 的单测和第 12.3 节的离线核对用。不调模型，不连外网。
// A 块的文件；骨架只有外壳（类型和入口），start() 调到就抛错。

/** 收到的一个请求。 */
export interface FakeResponsesRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  /** 解析后的 JSON 请求体；不是 JSON 时为原文。 */
  body: unknown;
}

export interface FakeResponsesOptions {
  /** 每次回的固定文字，默认 "ok"。 */
  text?: string;
}

export class FakeResponses {
  /** 收到的请求，按先后。 */
  readonly requests: FakeResponsesRequest[] = [];
  readonly options: FakeResponsesOptions;

  constructor(options: FakeResponsesOptions = {}) {
    this.options = options;
  }

  /** 服务的地址（http://127.0.0.1:端口/v1），start() 之后才有。 */
  get url(): string {
    throw new Error("not implemented in skeleton: FakeResponses.url（A 块，testkit/src/fake-responses.ts）");
  }

  async start(): Promise<void> {
    throw new Error("not implemented in skeleton: FakeResponses.start（A 块，testkit/src/fake-responses.ts）");
  }

  async stop(): Promise<void> {
    // 没起来时什么也不做。
  }
}
