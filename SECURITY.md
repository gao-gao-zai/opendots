# Reporting a vulnerability

Use **Security → Advisories → Report a vulnerability** in this GitHub repository when private vulnerability reporting is available. If the option is unavailable, hold the details until a maintainer confirms a private reporting channel. Keep suspected vulnerabilities out of public issues and pull requests while they are being investigated.

Include the OpenDots version or commit, operating system, runtime and driver version, the affected permission settings, and the impact you observed. Include a minimal reproduction using synthetic data and only the relevant, redacted log lines. Leave out API keys, tokens, private keys, session data, and copies of your OpenDots data directory.

OpenDots is a local, single-user application. Isolation depends on the driver, operating system, and selected permission level. Reports about a mismatch between the permissions displayed and the permissions enforced are welcome. See [the threat model](docs/design.md#104-威胁模型) and [security notes](README.md#security-notes).

## 报告安全问题

如果本仓库已启用 GitHub 私密漏洞报告，请从 **Security → Advisories → Report a vulnerability** 提交。如果入口不可用，请先等维护者确认可用的私密渠道。问题调查期间请将漏洞细节留在私密报告里。

请提供 OpenDots 版本或提交号、操作系统、运行时和驱动版本、相关权限设置，以及实际影响。用合成数据给出最小复现，并只附相关的脱敏日志。请勿附上 API 密钥、令牌、私钥、会话数据或完整的 OpenDots 数据目录。权限界面与实际约束不一致也可以报告。参见[安全说明](README.zh-CN.md#安全说明)。
