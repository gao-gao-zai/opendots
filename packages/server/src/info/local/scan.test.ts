// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { cleanText, PemTracker, privateKeyLines, scanSecrets, SECRET_PLACEHOLDER } from "./scan.ts";

const KEY = ["-----BEGIN OPENSSH PRIVATE KEY-----", "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW", "QyNTUxOQAAACDx", "-----END OPENSSH PRIVATE KEY-----"];

describe("按内容扫描（4.3 第 3 条）", () => {
  it("私钥块整段换成占位符，前后的内容留着", () => {
    const text = ["前面", ...KEY, "后面"].join("\n");
    const out = scanSecrets(text);
    expect(out).toBe(`前面\n${SECRET_PLACEHOLDER}\n后面`);
    expect(out).not.toContain("b3BlbnNz");
  });

  it("各种私钥：RSA、EC、ENCRYPTED、PGP；一行里带 \\n 转义的也认", () => {
    for (const kind of ["RSA PRIVATE KEY", "EC PRIVATE KEY", "ENCRYPTED PRIVATE KEY", "PRIVATE KEY", "PGP PRIVATE KEY BLOCK"]) {
      const t = `x -----BEGIN ${kind}-----\nAAAA\n-----END ${kind}----- y`;
      expect(scanSecrets(t), kind).toBe(`x ${SECRET_PLACEHOLDER} y`);
    }
    const json = '{"key":"-----BEGIN PRIVATE KEY-----\\nMIIEvQ\\n-----END PRIVATE KEY-----\\n"}';
    expect(scanSecrets(json)).toBe(`{"key":"${SECRET_PLACEHOLDER}\\n"}`);
  });

  it("没有结尾的隐到末尾；只有结尾的从开头隐到结尾那一行（分页截在中间）", () => {
    expect(scanSecrets(`a\n${KEY[0]}\n${KEY[1]}`)).toBe(`a\n${SECRET_PLACEHOLDER}`);
    expect(scanSecrets(`${KEY[1]}\n${KEY[3]}\nb`)).toBe(`${SECRET_PLACEHOLDER}\nb`);
  });

  it("中间夹着别的 END（证书）也不放过私钥", () => {
    const t = "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END CERTIFICATE-----\nBBBB\n-----END PRIVATE KEY-----\nok";
    expect(scanSecrets(t)).toBe(`${SECRET_PLACEHOLDER}\nok`);
  });

  it("公钥、证书不动", () => {
    const t = "-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----";
    expect(scanSecrets(t)).toBe(t);
  });

  it("常见令牌：AKIA、ghp_、github_pat_、glpat-、sk-、xox[bpa]-", () => {
    const tokens = [
      "AKIAIOSFODNN7EXAMPLE",
      "ASIAIOSFODNN7EXAMPLE",
      `ghp_${"a1".repeat(18)}`,
      `gho_${"B2".repeat(18)}`,
      `github_pat_11ABCDEFG0123456789_${"x".repeat(30)}`,
      "glpat-abcdefghij0123456789",
      `sk-${"a".repeat(48)}`,
      `sk-ant-api03-${"Z9".repeat(20)}`,
      `sk-proj-${"q".repeat(30)}`,
      "xoxb-test-placeholder",
      "xoxp-1234567890-abcdef",
      "xoxa-2-1234567890-abc",
    ];
    for (const tok of tokens) expect(scanSecrets(`key = "${tok}";`), tok).toBe(`key = "${SECRET_PLACEHOLDER}";`);
  });

  it("不误伤普通单词", () => {
    for (const t of ["task-runner-config-is-long-enough", "desk-1234567890abcdefghijk", "sk-learn", "AKIA", "ghp_short", "use scikit-learn", "xoxb-"]) {
      expect(scanSecrets(t), t).toBe(t);
    }
  });

  it("cleanText 先过已知密钥值，再扫格式", () => {
    const redact = (s: string) => s.replaceAll("hunter2-secret", "‹secret:pw›");
    expect(cleanText(redact, "pw=hunter2-secret key=AKIAIOSFODNN7EXAMPLE")).toBe(`pw=‹secret:pw› key=${SECRET_PLACEHOLDER}`);
  });

  it("病态输入在线性时间内扫完", () => {
    const t0 = performance.now();
    scanSecrets(`${"-----BEGIN PRIVATE KEY-----".repeat(5000)}${"sk-".repeat(20000)}`);
    scanSecrets("-----END ".repeat(20000));
    expect(performance.now() - t0).toBeLessThan(2000);
  });
});

describe("逐行跟踪私钥块", () => {
  it("开头一行是 begin，中间和结尾是 inside，之后恢复", () => {
    const t = new PemTracker();
    expect(["x", ...KEY, "y"].map((l) => t.feed(l))).toEqual(["normal", "begin", "inside", "inside", "inside", "normal"]);
  });

  it("YAML 里带缩进的也认；同一行结束的交给 scanSecrets", () => {
    const t = new PemTracker();
    expect(t.feed("  key: |")).toBe("normal");
    expect(t.feed("    -----BEGIN RSA PRIVATE KEY-----")).toBe("begin");
    expect(t.feed("    MIIE")).toBe("inside");
    expect(t.feed("    -----END RSA PRIVATE KEY-----")).toBe("inside");
    expect(t.feed('"k": "-----BEGIN PRIVATE KEY-----\\nAA\\n-----END PRIVATE KEY-----"')).toBe("normal");
  });

  it("privateKeyLines 给出要藏的行号", () => {
    expect([...privateKeyLines(["a", ...KEY, "b"])]).toEqual([1, 2, 3, 4]);
  });
});
