# Codex App Server 0.169.0 的协议类型（生成的代码）

这个目录下的 `.ts` 文件不是 OpenDots 写的：是用 OpenAI Codex 0.169.0 的 `codex app-server generate-ts`
生成的（stable，不带 `--experimental`），原样提交，文件里上游的文档注释也是原样的。

- 出处：<https://github.com/openai/codex>，标签 `rust-v0.169.0`（npm 包 `@openai/codex@0.169.0`）。
  生成器在 `codex-rs/app-server-protocol`（`src/export.rs`，用 ts-rs 从 Rust 类型导出），类型和注释来自那里的
  `src/protocol/` 和它引用的同一仓库里的其他 crate。
- 生成命令：`codex app-server generate-ts --out <目录>`。
- 许可证：Apache-2.0，全文见同目录的 [LICENSE](./LICENSE)（标签 `rust-v0.169.0` 里上游 `LICENSE` 的原样复制）。上游仓库根目录的
  `NOTICE` 见仓库根目录 `THIRD_PARTY_NOTICES.md` 里 OpenAI Codex 那一节。
- 不是生成的文件：`LICENSE`、本说明，以及 `package.json`（`"type": "commonjs"` 的原因见
  `../../src/protocol.ts` 开头；`"license": "Apache-2.0"`）。
- 这些都是类型，OpenDots 只用 `import type` 引用，打包时被擦掉，不进安装包的 `app/*.mjs`；
  它们只随源码包（`git archive`）分发。
- OpenDots 自己的代码的版权和许可证，以及第三方代码的清单，见仓库根目录的 `THIRD_PARTY_NOTICES.md`。
