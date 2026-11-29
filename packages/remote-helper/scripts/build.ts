// SPDX-License-Identifier: GPL-3.0-or-later
// pnpm -F @opendots/remote-helper build：打出 dist/remote-helper.mjs 并扫描，有发现就失败（m7-spec 3.5）。
import { buildHelper, formatFindings } from "./build-lib.ts";

const r = await buildHelper();
if (r.findings.length > 0) {
  console.error(`产物扫描有 ${r.findings.length} 处发现：`);
  for (const l of formatFindings(r.findings)) console.error(l);
  process.exit(1);
}
console.log(`${r.file}：${r.size} 字节，sha256 ${r.sha256}，扫描没有发现`);
