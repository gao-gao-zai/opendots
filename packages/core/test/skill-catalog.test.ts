// SPDX-License-Identifier: GPL-3.0-or-later
import { SkillPackage } from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import { builtinSkillPackages, normalizeSkillPackage, skillPackageContentHash } from "../src/skill-catalog.ts";

const NOW = "2026-11-22T12:00:00.000Z";
const input = () => ({ skillId: "example", version: "1.0.0", title: "示例", description: "只读方法", body: "# 示例\n只供读取，不执行。", resources: { "references/guide.md": "资料" } });

describe("内置平台 Skill 包", () => {
  it("提供两个独立完整包，依赖不授予权限，协作仅限项目", () => {
    const packages = builtinSkillPackages(NOW);
    expect(packages.map((pkg) => pkg.skillId)).toEqual(["model-routing", "claude-design-codex-build"]);
    for (const pkg of packages) {
      expect(SkillPackage.parse(pkg)).toEqual(pkg);
      expect(pkg.contentHash).toBe(skillPackageContentHash(pkg));
      expect(pkg.id).toBe(`skill:${pkg.skillId}@${pkg.version}`);
      expect(pkg.source).toBe("builtin");
      expect(Object.keys(pkg.resources).length).toBeGreaterThan(0);
    }
    expect(packages[0]!.targetKinds).toEqual(["host", "workspace"]);
    expect(packages[1]!).toMatchObject({ roles: ["specialist"], targetKinds: ["workspace"], requiredAgentKinds: ["claude", "codex"] });
    expect(packages[1]!.requiredTools).toContain("workflow_propose");
    expect(packages[1]!.body).toContain("普通 ask_user");
    expect(packages[1]!.body).toContain("最多两轮");
  });

  it("同版本跨初始化时间 hash 稳定，返回内容不会污染下一次或历史快照", () => {
    const first = builtinSkillPackages(NOW);
    const later = builtinSkillPackages("2027-01-01T00:00:00.000Z");
    expect(first.map((pkg) => pkg.contentHash)).toEqual(later.map((pkg) => pkg.contentHash));
    first[0]!.body = "被调用方改动";
    first[0]!.resources["references/evidence.md"] = "被改动";
    expect(builtinSkillPackages(NOW)).toEqual(later.map((pkg) => ({ ...pkg, createdAt: NOW, updatedAt: NOW })));
  });

  it("明确未知价与社区 OpenCode Go 路径的边界", () => {
    const pkg = builtinSkillPackages(NOW)[0]!;
    expect(pkg.body).toContain("未知或过期资料");
    expect(pkg.body).toContain("不能填零");
    expect(pkg.body).toContain("OpenCode Go 是服务/订阅路径");
    expect(pkg.body).toContain("不是 Go 编程语言");
    expect(pkg.body).toContain("Dot 自己的大脑");
  });

  it("协作提案先具备 ready Git worktree，单轮操作中断不自动增加付费轮次", () => {
    const pkg = builtinSkillPackages(NOW)[1]!;
    expect(pkg.version).toBe("1.0.0");
    expect(pkg.requiredTools).toContain("workspace_request");
    expect(pkg.body).toContain("提案前先用 workspace_request 创建或选用 ready Git worktree");
    expect(pkg.body).toContain("目录探查不等于已取得设计证据");
    expect(pkg.body).toContain("每个 operation 只发出一个平台模型轮次");
    expect(pkg.body).toContain("不自动付费追问或续跑");
    expect(pkg.body).toContain("重试必须新预留 operation");
    for (const text of Object.values(pkg.resources)) expect(text).toContain("结果未知的原操作不可重放");
    expect(pkg.contentHash).toBe(skillPackageContentHash(pkg));
  });
});

describe("Skill JSON 导入与内容身份", () => {
  it("填入规范记录身份、时间、来源与可重算 hash，不信任 builtin 标记", () => {
    const pkg = normalizeSkillPackage({ ...input(), source: "builtin", createdAt: "伪造", updatedAt: "伪造" }, NOW);
    expect(pkg).toMatchObject({ id: "skill:example@1.0.0", source: "imported", createdAt: NOW, updatedAt: NOW });
    expect(pkg.contentHash).toMatch(/^[a-f0-9]{64}$/);
    expect(normalizeSkillPackage(pkg, NOW)).toEqual(pkg);
    expect(normalizeSkillPackage(builtinSkillPackages(NOW)[0], NOW).source).toBe("imported");
  });

  it("同语义的 map/集合顺序不影响 hash；正文、资源和依赖改动则影响 hash", () => {
    const a = normalizeSkillPackage({ ...input(), resources: { "b.md": "B", "a.md": "A" }, requiredTools: ["tool_b", "tool_a", "tool_a"], roles: ["specialist", "chief"] }, NOW);
    const b = normalizeSkillPackage({ ...input(), resources: { "a.md": "A", "b.md": "B" }, requiredTools: ["tool_a", "tool_b"], roles: ["chief", "specialist"] }, NOW);
    expect(a.contentHash).toBe(b.contentHash);
    expect(skillPackageContentHash({ ...a, body: "不同正文" })).not.toBe(a.contentHash);
    expect(skillPackageContentHash({ ...a, resources: { ...a.resources, "a.md": "不同资源" } })).not.toBe(a.contentHash);
    expect(skillPackageContentHash({ ...a, requiredTools: ["different_tool"] })).not.toBe(a.contentHash);
  });

  it("启用开关和导入时间不冒充新内容，但伪造 hash/id 或篡改完整包会失败", () => {
    const pkg = normalizeSkillPackage(input(), NOW);
    expect(normalizeSkillPackage({ ...pkg, enabled: false }, "2026-11-23T00:00:00.000Z").contentHash).toBe(pkg.contentHash);
    expect(() => normalizeSkillPackage({ ...input(), contentHash: "0".repeat(64) }, NOW)).toThrow("哈希");
    expect(() => normalizeSkillPackage({ ...pkg, body: "篡改" }, NOW)).toThrow("哈希");
    expect(() => normalizeSkillPackage({ ...input(), id: "skill:someone-else@1.0.0" }, NOW)).toThrow("记录 ID");
    expect(() => normalizeSkillPackage({ ...input(), skillId: "../bad" }, NOW)).toThrow();
    expect(() => normalizeSkillPackage({ ...input(), version: "../1" }, NOW)).toThrow("版本");
  });

  it.each(["../outside.md", "/absolute.md", "C:/secret.md", "references\\file.md", "https://example.com/file.md", "a//b.md", "a/./b.md", "a/%2e%2e/file.md", "__proto__", "constructor/file.md", "a/prototype.md/../x.md", "SKILL.md"])("拒绝包外或含歧义资源路径：%s", (resource) => {
    expect(() => normalizeSkillPackage({ ...input(), resources: Object.fromEntries([[resource, "text"]]) }, NOW)).toThrow();
  });

  it.each(["run.sh", "run.ps1", "run.js", "run.py", "native.exe", "library.wasm"])("不安装/执行脚本资源：%s", (resource) => {
    expect(() => normalizeSkillPackage({ ...input(), resources: { [resource]: "never execute" } }, NOW)).toThrow("可执行");
  });

  it("拒绝未知执行字段、NUL、无效来源链接、资源超量和超大 UTF-8 包", () => {
    expect(() => normalizeSkillPackage({ ...input(), install: "execute" }, NOW)).toThrow("不支持");
    expect(() => normalizeSkillPackage({ ...input(), body: "binary\0" }, NOW)).toThrow("NUL");
    expect(() => normalizeSkillPackage({ ...input(), resources: { "x.md": "\0" } }, NOW)).toThrow("NUL");
    for (const sourceUrl of ["javascript:alert(1)", "file:///secret", "https://user:secret@example.com/"]) expect(() => normalizeSkillPackage({ ...input(), sourceUrl }, NOW)).toThrow("来源");
    expect(() => normalizeSkillPackage({ ...input(), resources: Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`${i}.md`, "text"])) }, NOW)).toThrow("64");
    expect(() => normalizeSkillPackage({ ...input(), resources: Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`${i}.md`, "文".repeat(20_000)])) }, NOW)).toThrow("1 MiB");
  });

  it("不触发调用方对象 getter，也不接受数组或空适用范围", () => {
    let read = false;
    const pkg = Object.defineProperty({}, "body", { enumerable: true, get() { read = true; return "body"; } });
    expect(() => normalizeSkillPackage(pkg, NOW)).toThrow();
    expect(read).toBe(false);
    expect(() => normalizeSkillPackage([], NOW)).toThrow();
    expect(() => normalizeSkillPackage({ ...input(), roles: [] }, NOW)).toThrow("角色");
    expect(() => normalizeSkillPackage(input(), "not-a-time")).toThrow("时间");
  });
});
