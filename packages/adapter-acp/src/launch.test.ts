// SPDX-License-Identifier: GPL-3.0-or-later
// 启动命令用哪个 node 跑（m4-spec 4.7：装到数据目录的 npm 包用附带的 node，不靠 PATH 里的）。
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveCommand } from "./launch.ts";
import { tempDir } from "./testing/harness.ts";

let dir: string;
let cleanup: () => Promise<void>;
beforeEach(async () => {
  ({ dir, cleanup } = await tempDir("acp-launch-test-"));
});
afterEach(async () => {
  await cleanup();
});

describe("resolveCommand", () => {
  it("JS 入口、node_modules 里开头是 node 的脚本：用附带的 node 跑；别的原样", async () => {
    const pkg = join(dir, "node_modules", "cline", "bin");
    await mkdir(pkg, { recursive: true });
    await writeFile(join(pkg, "cline"), "#!/usr/bin/env node\nrequire('../dist')\n");
    await writeFile(join(pkg, "native"), "\x7fELF....");
    await writeFile(join(dir, "outside"), "#!/usr/bin/env node\n");
    expect(resolveCommand("/data/x/lib/bin.js", ["acp"], "/opt/node")).toEqual({ command: "/opt/node", args: ["/data/x/lib/bin.js", "acp"] });
    expect(resolveCommand(join(pkg, "cline"), ["--acp"], "/opt/node")).toEqual({ command: "/opt/node", args: [join(pkg, "cline"), "--acp"] });
    expect(resolveCommand(join(pkg, "native"), [], "/opt/node")).toEqual({ command: join(pkg, "native"), args: [] });
    // 不在 node_modules 里的（你自己装的程序）不去读它。
    expect(resolveCommand(join(dir, "outside"), [], "/opt/node")).toEqual({ command: join(dir, "outside"), args: [] });
    expect(resolveCommand("dsh", ["--profile", "acp"], "/opt/node")).toEqual({ command: "dsh", args: ["--profile", "acp"] });
    expect(resolveCommand(join(pkg, "missing"), [], "/opt/node")).toEqual({ command: join(pkg, "missing"), args: [] });
  });
});
