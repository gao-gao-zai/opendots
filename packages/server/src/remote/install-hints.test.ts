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

  it("apt、dnf 各有写法；核对过的标出来", () => {
    expect(installHint("bwrap", { id: "ubuntu", idLike: [] })).toMatchObject({ command: "sudo apt-get install -y bubblewrap", verified: true });
    expect(installHint("bwrap", { id: "fedora", idLike: [] })).toMatchObject({ command: "sudo dnf install -y bubblewrap", verified: false });
    expect(installHint("node", { id: "ubuntu", idLike: [] }).command).toContain("deb.nodesource.com/setup_lts.x");
    expect(installHint("git", { id: "ubuntu", idLike: [] }, true).command).toContain("ppa:git-core");
    expect(installHint("codex", { id: "arch", idLike: [] }).command).toBe("npm install -g @openai/codex");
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
    expect(t.node!.hint?.command).toContain("nodesource");
    expect(t.git).toMatchObject({ status: "outdated" });
    expect(t.git!.hint?.command).toContain("ppa:git-core");
    expect(t.claude).toMatchObject({ status: "missing", blocking: false });
    expect(t.bwrap).toMatchObject({ status: "warn" });
    expect(t.codex).toMatchObject({ status: "warn" });
    expect(t.codex!.detail).toContain("低于测试过的");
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
