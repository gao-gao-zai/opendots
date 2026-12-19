// SPDX-License-Identifier: GPL-3.0-or-later
import { fileURLToPath } from "node:url";
import { VERSION } from "../../packages/server/src/version.ts";
import { run } from "./lib/exec.ts";
import { checkedSourceArchive } from "./lib/source-archive.ts";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const commit = (await run("git", ["-C", repo, "rev-parse", "HEAD"])).stdout.trim();
const count = await checkedSourceArchive(repo, commit, VERSION);
console.log(`源码包检查通过，提交 ${commit}，${count} 个条目`);
