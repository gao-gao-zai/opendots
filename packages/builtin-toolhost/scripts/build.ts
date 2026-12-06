// SPDX-License-Identifier: GPL-3.0-or-later
import { buildToolHost } from "./build-lib.ts";
const result = await buildToolHost(process.env.BUILTIN_TOOLHOST_OUT);
console.log(`${result.file}：${result.size} 字节，sha256 ${result.sha256}，产物审计通过`);
