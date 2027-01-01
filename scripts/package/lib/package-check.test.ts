// SPDX-License-Identifier: GPL-3.0-or-later
// Windows 包静态检查的纯函数（m6-spec 11.2 最后一段，lib/package-check.ts）：合格的过，每种不合格都报得出来。
import { describe, expect, it } from "vitest";
import type { BundleManifest } from "./manifest.ts";
import {
  checkBuildJson,
  checkNotices,
  checkSourceArchiveList,
  checkSourceInfo,
  checkTrayVersion,
  checkWinLayout,
  checkZipEntries,
  childrenOf,
  diffHashes,
  runnerForeignSources,
  sumFor,
  transientEntries,
  type NoticesExpect,
} from "./package-check.ts";
import { renderNotices, renderSourceInfo } from "./licenses.ts";

const MIGS = ["0001_init.sql", "0002_more.sql"];
const SKILL_FILES = ["SKILL.md", "references/README.md", "references/runtime.md", "references/settings.md", "references/objects.md"];

/** 一份合格的压缩包版目录（listTree 的样子）。 */
function goodLayout(): string[] {
  return [
    "OpenDots.exe",
    "app/",
    ...["server", "info-worker", "claude-runner", "opendots-mcp", "remote-helper", "builtin-toolhost", "windows-mxc-broker"].flatMap((e) => [`app/${e}.mjs`, `app/${e}.mjs.map`]),
    "app/windows-mxc-sdk/",
    "app/windows-mxc-sdk/manifest.json",
    "app/windows-mxc-sdk/node_modules/@microsoft/mxc-sdk/dist/v1/index.js",
    "app/windows-mxc-sdk/node_modules/@microsoft/mxc-sdk/bin/x64/mxc_ffi.dll",
    "app/windows-mxc-sdk/node_modules/@microsoft/mxc-sdk/bin/x64/wxc-exec.exe",
    "app/windows-mxc-sdk/node_modules/@koromix/koffi-win32-x64/win32_x64/koffi.node",
    "app/windows-mxc-sdk/node_modules/node-pty/prebuilds/win32-x64/conpty.node",
    "app/build.json",
    "app/claude-runner.LICENSE",
    "app/skills/",
    "app/skills/opendots-config/",
    "app/skills/opendots-config/references/",
    ...SKILL_FILES.map(file => `app/skills/opendots-config/${file}`),
    "app/migrations/",
    ...MIGS.map((m) => `app/migrations/${m}`),
    "app/web/",
    "app/web/assets/",
    "app/web/assets/index-abc.js",
    "app/web/index.html",
    "licenses/",
    "licenses/COPYING",
    "licenses/SOURCE.txt",
    "licenses/THIRD_PARTY_NOTICES.txt",
    "licenses/claude-runner.LICENSE",
    "node/",
    "node/LICENSE",
    "node/node.exe",
    "node/node_modules/",
    "node/node_modules/npm/",
    "node/node_modules/npm/bin/",
    "node/node_modules/npm/bin/npm-cli.js",
    "odjob.exe",
    "od-sandbox.exe",
    "source/",
    "source/opendots-0.1.0-source.tar.gz",
  ];
}
const layout = (entries: string[], channel: "zip" | "installer" = "zip") => checkWinLayout(entries, { version: "0.1.0", channel, migrations: MIGS, configSkillFiles: SKILL_FILES });

describe("目录结构（2.1、2.2）", () => {
  it("childrenOf 只取正下方一层", () => {
    expect(childrenOf(goodLayout(), "")).toEqual(["OpenDots.exe", "app/", "licenses/", "node/", "odjob.exe", "od-sandbox.exe", "source/"]);
    expect(childrenOf(goodLayout(), "app/web/")).toEqual(["app/web/assets/", "app/web/index.html"]);
  });

  it("合格的压缩包版：过", () => {
    expect(layout(goodLayout())).toEqual([]);
  });

  it.each([
    ["压缩包版有 unins000.exe", (e: string[]) => [...e, "unins000.exe"], /多了 unins000\.exe/],
    ["顶层多了托盘图标", (e: string[]) => [...e, "OpenDots.ico"], /顶层多了 OpenDots\.ico/],
    ["没有 odjob.exe", (e: string[]) => e.filter((x) => x !== "odjob.exe"), /顶层缺 odjob\.exe/],
    ["没有内置沙箱启动器", (e: string[]) => e.filter((x) => x !== "od-sandbox.exe"), /顶层缺 od-sandbox\.exe/],
    ["少了一个 .map", (e: string[]) => e.filter((x) => x !== "app/info-worker.mjs.map"), /app\/ 缺 app\/info-worker\.mjs\.map/],
    ["没带服务器上的助手（m7-spec 21 B1）", (e: string[]) => e.filter((x) => x !== "app/remote-helper.mjs"), /app\/ 缺 app\/remote-helper\.mjs$/m],
    ["没带轻量助手宿主", (e: string[]) => e.filter((x) => x !== "app/builtin-toolhost.mjs"), /app\/ 缺 app\/builtin-toolhost\.mjs$/m],
    ["没带 MXC broker", (e: string[]) => e.filter(x => x !== "app/windows-mxc-broker.mjs"), /app\/ 缺 app\/windows-mxc-broker\.mjs$/m],
    ["没带 MXC 原生 DLL", (e: string[]) => e.filter(x => !x.endsWith("/mxc_ffi.dll")), /缺.*mxc_ffi\.dll/],
    ["app/ 里多了 node_modules", (e: string[]) => [...e, "app/node_modules/"], /app\/ 多了 app\/node_modules\//],
    ["缺整棵配置技能", (e: string[]) => e.filter(x => !x.startsWith("app/skills/")), /缺 app\/skills\//],
    ["缺 SKILL.md", (e: string[]) => e.filter(x => x !== "app/skills/opendots-config/SKILL.md"), /缺 app\/skills\/opendots-config\/SKILL\.md/],
    ["缺引用手册", (e: string[]) => e.filter(x => x !== "app/skills/opendots-config/references/settings.md"), /缺 app\/skills\/opendots-config\/references\/settings\.md/],
    ["引用目录被当成文件", (e: string[]) => [...e.filter(x => x !== "app/skills/opendots-config/references/"), "app/skills/opendots-config/references"], /多了 app\/skills\/opendots-config\/references（/],
    ["skills 下多一个技能", (e: string[]) => [...e, "app/skills/other/", "app/skills/other/SKILL.md"], /多了 app\/skills\/other\//],
    ["技能内多一个深层文件", (e: string[]) => [...e, "app/skills/opendots-config/references/extra/deep.md"], /多了 app\/skills\/opendots-config\/references\/extra\/deep\.md/],
    ["技能内多一个空目录", (e: string[]) => [...e, "app/skills/opendots-config/empty/"], /多了 app\/skills\/opendots-config\/empty\//],
    ["少一个迁移", (e: string[]) => e.filter((x) => x !== "app/migrations/0002_more.sql"), /缺 app\/migrations\/0002_more\.sql/],
    ["多一个迁移", (e: string[]) => [...e, "app/migrations/0003_extra.sql"], /多了 app\/migrations\/0003_extra\.sql/],
    ["web 里有 .vite", (e: string[]) => [...e, "app/web/.vite/", "app/web/.vite/license.json"], /\.vite/],
    ["没有 npm（服务找不到 npm-cli.js）", (e: string[]) => e.filter((x) => !x.startsWith("node/node_modules")), /缺 node\/node_modules\/npm\/bin\/npm-cli\.js/],
    ["没有网页首页", (e: string[]) => e.filter((x) => x !== "app/web/index.html"), /缺 app\/web\/index\.html/],
    ["licenses 缺 SOURCE.txt", (e: string[]) => e.filter((x) => x !== "licenses/SOURCE.txt"), /licenses\/ 缺 licenses\/SOURCE\.txt/],
    ["源码包版本不对", (e: string[]) => [...e.filter((x) => !x.startsWith("source/opendots")), "source/opendots-0.0.9-source.tar.gz"], /source\/ 缺 source\/opendots-0\.1\.0-source\.tar\.gz/],
  ])("%s：报出来", (_name, edit, re) => {
    const p = layout(edit(goodLayout()));
    expect(p.join("\n")).toMatch(re);
  });

  it("安装版要有 unins000.exe、unins000.dat", () => {
    expect(layout(goodLayout(), "installer").join("\n")).toMatch(/顶层缺 unins000\.exe[\s\S]*顶层缺 unins000\.dat/);
    expect(layout([...goodLayout(), "unins000.exe", "unins000.dat"], "installer")).toEqual([]);
  });

  it("装好的目录里的过渡文件（first-run.json、node.exe.old-*）认得出来，别的不算", () => {
    const installed = [...goodLayout(), "unins000.exe", "unins000.dat", "first-run.json", "node/node.exe.old-1a2b3c", "unins000.msg", "node/first-run.json", "app/first-run.json", "node/node.exe.old-x/", "node/node.exe.old-x/y"];
    const t = transientEntries(installed);
    expect(t).toEqual(["first-run.json", "node/node.exe.old-1a2b3c"]);
    // 去掉过渡文件以后剩下的照常查：多出来的 unins000.msg、放错地方的 first-run.json 都报出来
    const p = layout(installed.filter((e) => !t.includes(e)), "installer").join("\n");
    expect(p).toMatch(/顶层多了 unins000\.msg/);
    expect(p).toMatch(/app\/ 多了 app\/first-run\.json/);
    expect(layout([...goodLayout(), "unins000.exe", "unins000.dat", "first-run.json"], "installer").join("\n")).toMatch(/顶层多了 first-run\.json/);
  });
});

describe("压缩包的条目名", () => {
  const top = "OpenDots-0.1.0-win-x64";
  it("都在顶层目录下：过", () => {
    expect(checkZipEntries([`${top}/`, `${top}/OpenDots.exe`, `${top}/node/node.exe`], top)).toEqual([]);
  });
  it.each([
    [`${top}/../evil.exe`, /\.\./],
    ["/etc/passwd", /绝对路径/],
    ["C:/Windows/x.dll", /绝对路径/],
    [`${top}\\node\\node.exe`, /反斜杠/],
    ["OpenDots-0.2.0-win-x64/OpenDots.exe", /不在顶层目录/],
  ])("%s：报出来", (name, re) => {
    expect(checkZipEntries([`${top}/`, name], top).join("\n")).toMatch(re);
  });
  it("空的压缩包：报出来", () => {
    expect(checkZipEntries([], top)).toEqual(["压缩包是空的"]);
  });
});

describe("build.json", () => {
  const good = { version: "0.1.0", commit: "d1700a280df0".padEnd(40, "0"), builtAt: "2026-11-21T09:11:00.000Z", node: "26.13.1", platform: "win32", arch: "x64", channel: "zip" };
  const want = { version: "0.1.0", node: "26.13.1", platform: "win32", channel: "zip" } as const;
  it("合格：过", () => {
    expect(checkBuildJson(good, want)).toEqual([]);
  });
  it.each([
    ["channel 是 installer", { channel: "installer" }, /channel 是 "installer"，应该是 "zip"/],
    ["platform 是 linux", { platform: "linux" }, /platform/],
    ["node 带 v", { node: "v26.13.1" }, /node 是 "v26\.13\.1"/],
    ["commit 是短的", { commit: "d1700a2" }, /40 位/],
    ["builtAt 不是 ISO", { builtAt: "昨天" }, /builtAt/],
    ["多一个字段", { dirty: true }, /多了 dirty/],
  ])("%s：报出来", (_n, patch, re) => {
    expect(checkBuildJson({ ...good, ...patch }, want).join("\n")).toMatch(re);
  });
  it("少字段、不是对象：报出来", () => {
    const { commit: _c, ...noCommit } = good;
    expect(checkBuildJson(noCommit, want).join("\n")).toMatch(/缺 commit/);
    expect(checkBuildJson([], want)).toEqual(["build.json 不是对象"]);
  });
});

describe("THIRD_PARTY_NOTICES.txt（9.1）", () => {
  const commit = "c".repeat(40);
  const pkg = (name: string, version: string) => ({ name, version, dir: `/r/node_modules/${name}`, artifacts: ["server.mjs"], license: "MIT" });
  const NODE_LICENSE = "Node.js is licensed for use as follows:\n\nCopyright Node.js contributors.\n";
  const render = (o: { inno?: string | null; missing?: boolean; webMissing?: boolean; packages?: ReturnType<typeof pkg>[] } = {}) =>
    renderNotices({
      version: "0.1.0",
      commit,
      nodeVersion: "26.13.1",
      packages: (o.packages ?? [pkg("hono", "4.9.0"), pkg("@scope/x", "1.0.0")]).map((p, i) => ({ pkg: p, from: o.missing && i === 1 ? "missing" : "package", files: [{ name: "LICENSE", text: "MIT License" }] })),
      web: [
        { name: "react", version: "19.0.0", identifier: "MIT", from: "vite", file: null, text: "MIT" },
        ...(o.webMissing ? [{ name: "tiny", version: "1.0.0", from: "missing" as const, file: null, text: null }] : []),
      ],
      adaptedNotices: "# 改编的代码\n",
      nodeLicense: NODE_LICENSE,
      innoLicense: o.inno ?? null,
      nodeLicensePath: "node\\LICENSE",
    });
  const want = (patch: Partial<NoticesExpect> = {}): NoticesExpect => ({
    version: "0.1.0",
    commit,
    nodeVersion: "26.13.1",
    packages: [
      { name: "hono", version: "4.9.0" },
      { name: "@scope/x", version: "1.0.0" },
    ],
    nodeLicense: NODE_LICENSE,
    nodeLicensePath: "node\\LICENSE",
    channel: "zip",
    ...patch,
  });

  it("build.ts 生成的（renderNotices）：压缩包版过，安装版带 Inno 也过", () => {
    expect(checkNotices(render(), want())).toEqual([]);
    expect(checkNotices(render({ inno: "Inno Setup License\n" }), want({ channel: "installer" }))).toEqual([]);
  });
  it("压缩包版有 Inno、安装版没有 Inno：报出来", () => {
    expect(checkNotices(render({ inno: "Inno Setup License\n" }), want()).join("\n")).toMatch(/压缩包版的声明里有 Inno/);
    expect(checkNotices(render(), want({ channel: "installer" })).join("\n")).toMatch(/安装版的声明里没有 Inno/);
  });
  it("给了 Inno 的 license.txt：附的是它的原文才过", () => {
    const INNO = "Inno Setup License\n==================\n\nCopyright (C) 1997-2026 Jordan Russell\n";
    expect(checkNotices(render({ inno: INNO }), want({ channel: "installer", innoLicense: INNO }))).toEqual([]);
    expect(checkNotices(render({ inno: INNO }), want({ channel: "installer", innoLicense: `${INNO}\n\n` }))).toEqual([]);
    expect(checkNotices(render({ inno: "Inno Setup License\n" }), want({ channel: "installer", innoLicense: INNO })).join("\n")).toMatch(/不是这份 Inno 的 license\.txt 原文/);
    expect(checkNotices(render({ inno: INNO }), want({ channel: "installer", innoLicense: "  \n" })).join("\n")).toMatch(/不是这份 Inno/);
  });
  it("模块清单里有、声明里没有的包：报出来（包数也对不上）", () => {
    const p = checkNotices(render(), want({ packages: [...want().packages, { name: "zod", version: "4.1.0" }] })).join("\n");
    expect(p).toMatch(/没有 zod@4\.1\.0 那一节/);
    expect(p).toMatch(/包数不是模块清单里的 3 个/);
  });
  it("同名不同版本不算有", () => {
    expect(checkNotices(render(), want({ packages: [{ name: "hono", version: "4.9.1" }, { name: "@scope/x", version: "1.0.0" }] })).join("\n")).toMatch(/没有 hono@4\.9\.1/);
  });
  it("缺原文、Node 的 LICENSE 和包里的不一样、commit 不对：报出来", () => {
    expect(checkNotices(render({ missing: true }), want()).join("\n")).toMatch(/缺许可证原文/);
    // 网页依赖缺原文（vite 没给、scripts/package/licenses/ 里也没有）用同一个标记，一样查得出来
    expect(checkNotices(render({ webMissing: true }), want()).join("\n")).toMatch(/缺许可证原文/);
    expect(checkNotices(render(), want({ nodeLicense: "别的 LICENSE\n" })).join("\n")).toMatch(/没有附 node\\LICENSE 的全文/);
    expect(checkNotices(render(), want({ commit: "d".repeat(40) })).join("\n")).toMatch(/第一行不是/);
    expect(checkNotices(render(), want({ nodeLicense: "" })).join("\n")).toMatch(/没有附/);
  });
});

describe("SOURCE.txt（9.3）", () => {
  const base = { version: "0.1.0", commit: "e".repeat(40), sourceArchive: "opendots-0.1.0-source.tar.gz", nodeFile: "node-v26.13.1-win-x64.zip", nodeSha256: "f".repeat(64) };
  const text = renderSourceInfo({ ...base, dirty: false, nodeVersion: "26.13.1", target: "win-x64" });
  it("build.ts 生成的：过", () => {
    expect(checkSourceInfo(text, base)).toEqual([]);
  });
  it("哈希、commit、Node 文件名不对：报出来", () => {
    expect(checkSourceInfo(text, { ...base, nodeSha256: "0".repeat(64) }).join("\n")).toMatch(/Node 的哈希/);
    expect(checkSourceInfo(text, { ...base, commit: "1".repeat(40) }).join("\n")).toMatch(/commit/);
    expect(checkSourceInfo(text, { ...base, nodeFile: "node-v26.13.1-linux-x64.tar.xz" }).join("\n")).toMatch(/官方文件名/);
  });
});

describe("产物和源码包", () => {
  it("runner 的来源只许 packages/claude-runner/src/", () => {
    const m: BundleManifest = { artifact: "claude-runner.mjs", sources: ["/r/packages/claude-runner/src/main.ts", null, "/r/packages/contracts/src/x.ts", "/r/node_modules/zod/index.js"], lineSources: [] };
    expect(runnerForeignSources(m, "/r")).toEqual(["/r/packages/contracts/src/x.ts", "/r/node_modules/zod/index.js"]);
  });
  it("源码包的条目", () => {
    const t = "opendots-0.1.0-source/";
    const good = ["", "LICENSE", "package.json", "pnpm-lock.yaml", "scripts/package/build.ts", "scripts/package/node.json", "native/windows/tray/build.sh", "packages/server/src/version.ts", "packages/server/src/builtin/windows-native-source.ts"].map((f) => `${t}${f}`);
    expect(checkSourceArchiveList(good, "0.1.0")).toEqual([]);
    expect(checkSourceArchiveList(good.filter((f) => !f.endsWith("pnpm-lock.yaml")), "0.1.0").join("\n")).toMatch(/没有 pnpm-lock\.yaml/);
    expect(checkSourceArchiveList(good.filter((f) => !f.endsWith("windows-native-source.ts")), "0.1.0").join("\n")).toMatch(/没有 packages\/server\/src\/builtin\/windows-native-source\.ts/);
    expect(checkSourceArchiveList([...good, "other/x"], "0.1.0").join("\n")).toMatch(/不在 opendots-0\.1\.0-source\/ 下/);
  });
  it("托盘的版本：UTF-8 的 InformationalVersion 和 UTF-16LE 的 ProductVersion 都要有", () => {
    const commit = "d1700a280df0aaaa";
    const v = "0.1.0+d1700a280df0";
    const both = Buffer.concat([Buffer.from("MZ...", "latin1"), Buffer.from(v, "utf8"), Buffer.from([0, 0]), Buffer.from(v, "utf16le")]);
    expect(checkTrayVersion(both, "0.1.0", commit)).toEqual([]);
    expect(checkTrayVersion(Buffer.from(v, "utf8"), "0.1.0", commit).join("\n")).toMatch(/ProductVersion/);
    expect(checkTrayVersion(Buffer.from(v, "utf16le"), "0.1.0", commit).join("\n")).toMatch(/InformationalVersion/);
    expect(checkTrayVersion(both, "0.1.0", "0123456789abcdef")).toHaveLength(2);
  });
  it("哈希对照、SHA256SUMS.txt", () => {
    const a = new Map([["x", "1"], ["y", "2"]]);
    expect(diffHashes(a, new Map(a), ["甲", "乙"])).toEqual([]);
    expect(diffHashes(a, new Map([["x", "1"], ["y", "3"], ["z", "4"]]), ["甲", "乙"])).toEqual(["内容不同：y", "乙有、甲没有：z"]);
    expect(diffHashes(new Map([["x", "1"]]), new Map(), ["甲", "乙"])).toEqual(["甲有、乙没有：x"]);
    const many = new Map([...Array(30).keys()].map((i) => [`f${i}`, "h"]));
    expect(diffHashes(many, new Map(), ["甲", "乙"], 5)).toHaveLength(6);
    const sums = `${"a".repeat(64)}  OpenDots-0.1.0-win-x64.zip\n${"b".repeat(64)}  opendots-0.1.0-linux-x64.tar.gz\n`;
    expect(sumFor(sums, "opendots-0.1.0-linux-x64.tar.gz")).toBe("b".repeat(64));
    expect(sumFor(sums, "nope.zip")).toBeNull();
  });
});
