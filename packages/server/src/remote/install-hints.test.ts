// SPDX-License-Identifier: GPL-3.0-or-later
// 检测表和安装命令（m7-spec 2.3、9.2）。
import { describe, expect, it } from "vitest";
import type { ProbeFacts, ProgramFact } from "./facts.ts";
import { detectionTable, distroFamily, installHint } from "./install-hints.ts";

const prog = (path: string | null, version: string | null, source: ProgramFact["source"] = path ? "path" : null): ProgramFact => ({
  source,
  path,
  versionText: version,
  version,
});

function facts(over: Partial<ProbeFacts> = {}, programs: Partial<ProbeFacts["programs"]> = {}): ProbeFacts {
  return {
    kernel: "Linux",
    arch: "x86_64",
    libc: "glibc",
    osRelease: { id: "ubuntu", idLike: ["debian"], versionId: "24.04", prettyName: "Ubuntu 24.04.3 LTS" },
    uid: 1000,
    userName: "me",
    home: "/home/me",
    cwd: "/home/me",
    env: { path: "/usr/bin:/bin", user: "me", shell: "/bin/bash", lang: null, names: ["PATH"] },
    codexHome: null,
    bootId: "a".repeat(32),
    machineIdHash: "b".repeat(64),
    programs: {
      node: prog("/usr/bin/node", "24.1.0"),
      git: prog("/usr/bin/git", "2.43.0"),
      codex: prog("/usr/bin/codex", "0.169.0"),
      claude: prog("/home/me/.local/bin/claude", "2.1.326"),
      bwrap: prog("/usr/bin/bwrap", "0.9.0"),
      npm: prog("/usr/bin/npm", "11.0.0"),
      ...programs,
    },
    nodeLink: { path: "/usr/bin/node", sha256: "c".repeat(64) },
    systemd: { user: true, system: true },
    cgroupV2: true,
    diskFreeKiB: 1,
    proxies: [],
    installed: { helper: true, runSh: true, runner: null },
    claudeSdk: null,
    codexLogin: "chatgpt",
    ...over,
  };
}

const byItem = (rows: ReturnType<typeof detectionTable>) => Object.fromEntries(rows.map((r) => [r.item, r]));

describe("发行版", () => {
  it("看 ID 和 ID_LIKE", () => {
    expect(distroFamily({ id: "ubuntu", idLike: ["debian"] })).toBe("apt");
    expect(distroFamily({ id: "linuxmint", idLike: ["ubuntu", "debian"] })).toBe("apt");
    expect(distroFamily({ id: "rocky", idLike: ["rhel", "centos", "fedora"] })).toBe("dnf");
    expect(distroFamily({ id: "fedora", idLike: [] })).toBe("dnf");
    expect(distroFamily({ id: "arch", idLike: [] })).toBe("other");
    expect(distroFamily({ id: null, idLike: [] })).toBe("other");
  });

  it("别的发行版只给文档链接", () => {
    const h = installHint("git", { id: "arch", idLike: [] });
    expect(h.command).toBeNull();
    expect(h.docUrl).toMatch(/^https:\/\//);
    expect(h.verified).toBe(false);
  });

  it("只写核对过的命令；没核对过的（9.2）只给文档链接", () => {
    expect(installHint("bwrap", { id: "ubuntu", idLike: [] })).toMatchObject({ command: "sudo apt-get install -y bubblewrap", verified: true });
    expect(installHint("git", { id: "ubuntu", idLike: [] })).toMatchObject({ command: "sudo apt-get install -y git", verified: true });
    expect(installHint("codex", { id: "arch", idLike: [] })).toMatchObject({ command: "npm install -g @openai/codex", verified: true });
    const unverified = [
      installHint("bwrap", { id: "fedora", idLike: [] }),
      installHint("git", { id: "fedora", idLike: [] }),
      installHint("git", { id: "ubuntu", idLike: [] }, true),
      installHint("node", { id: "ubuntu", idLike: [] }),
      installHint("node", { id: "rocky", idLike: ["rhel"] }),
      installHint("npm", { id: "ubuntu", idLike: [] }),
      installHint("claude", { id: "ubuntu", idLike: [] }),
    ];
    for (const h of unverified) {
      expect(h, h.item).toMatchObject({ command: null, verified: false });
      expect(h.docUrl).toMatch(/^https:\/\//);
    }
    // 所有组合：有命令的一定是核对过的
    for (const item of ["node", "npm", "git", "bwrap", "codex", "claude"] as const) {
      for (const os of [{ id: "ubuntu", idLike: [] }, { id: "fedora", idLike: [] }, { id: "arch", idLike: [] }]) {
        for (const outdated of [false, true]) {
          const h = installHint(item, os, outdated);
          expect(h.verified, `${item} ${os.id} ${outdated}`).toBe(h.command !== null);
        }
      }
    }
  });
});

describe("检测表", () => {
  it("都满足", () => {
    const rows = detectionTable(facts());
    expect(rows.map((r) => r.item)).toEqual(["os", "node", "git", "codex", "claude", "bwrap", "isolation", "proxy"]);
    for (const r of rows) expect(r.status, r.item).toBe("ok");
    expect(rows.every((r) => !r.blocking)).toBe(true);
  });

  it("缺的、旧的给命令；Node 不够不能连", () => {
    const t = byItem(
      detectionTable(
        facts({}, { node: prog("/usr/bin/node", "18.19.0"), git: prog("/usr/bin/git", "2.34.1"), claude: prog(null, null), bwrap: prog(null, null), codex: prog("/x/codex", "0.150.0") }),
      ),
    );
    expect(t.node).toMatchObject({ status: "outdated", blocking: true });
    expect(t.node!.hint).toMatchObject({ command: null, verified: false });
    expect(t.node!.hint?.note).toContain("nodesource");
    expect(t.git).toMatchObject({ status: "outdated" });
    expect(t.git!.hint).toMatchObject({ command: null });
    expect(t.git!.hint?.note).toContain("git-core");
    // claude 可以不装（用 SDK 自带的，EDGE-5）：没找到只是提醒
    expect(t.claude).toMatchObject({ status: "warn", blocking: false });
    expect(t.claude!.detail).toContain("可以不装");
    // 机器设置里填的 claude 路径不对：照样是缺
    expect(byItem(detectionTable(facts({}, { claude: prog(null, null, "setting_bad") }))).claude).toMatchObject({ status: "missing" });
    expect(t.bwrap).toMatchObject({ status: "warn" });
    expect(t.codex).toMatchObject({ status: "warn" });
    expect(t.codex!.detail).toContain("低于 OpenDots 的 App Server 协议基线 0.169.0");
  });

  it("同号预发布版提示协议差异，不因版本提示阻断连接", () => {
    const t = byItem(detectionTable(facts({}, { codex: prog("/x/codex", "0.169.0-alpha.1") })));
    expect(t.codex).toMatchObject({ required: "App Server 协议基线 0.169.0", status: "warn", blocking: false });
    expect(t.codex!.detail).toContain("部分功能可能不兼容");
  });

  it("不是 Linux、没有 Node", () => {
    const t = byItem(detectionTable(facts({ kernel: "Darwin" })));
    expect(t.os).toMatchObject({ status: "unsupported", blocking: true });
    const t2 = byItem(detectionTable(facts({ nodeLink: null }, { node: prog(null, null) })));
    expect(t2.node).toMatchObject({ status: "missing", blocking: true });
  });

  it("进程隔离和代理", () => {
    expect(byItem(detectionTable(facts({ uid: 0, systemd: { user: false, system: true } }))).isolation!.detail).toContain("系统 systemd");
    expect(byItem(detectionTable(facts({ systemd: { user: false, system: true } }))).isolation!.status).toBe("warn");
    const p = byItem(detectionTable(facts({ proxies: [{ name: "NO_PROXY", host: null }, { name: "https_proxy", host: "*.example.com" }] }))).proxy!;
    expect(p.detail).toContain("https_proxy（*.example.com");
    expect(byItem(detectionTable(facts(), { machineProxy: true })).proxy!.detail).toContain("机器设置");
  });
});
