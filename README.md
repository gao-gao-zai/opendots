# OpenDots

> 状态：里程碑 1 的第一版（Codex Agent + 直接调模型 API 的 Dot）。本 README 是草稿，项目公开前会改成英文，中文版另存。

OpenDots 是一个开源的、本地优先的多智能体编排平台。它借鉴 OpenAI dots 的思路：用长期存在、带记忆的 **Dot** 去管理真正干活的 **Agent**。和 dots 不同的是，它不绑定任何一家模型厂商，也没有云电脑。所有东西都跑在你自己的电脑上，Dot 的记忆是你能直接打开、修改的 Markdown 文件。

## 它是怎么工作的

```
你
├─ 总 Dot ──任务单──▶ 专业 Dot（负责某个仓库或模块）
│                      └─ Agent（跑在 Codex / Claude Code / DeepSeek Harness 等外部智能体上）
└─ 也可以直接和专业 Dot 对话，或者直接操作任何 Agent
```

Dot 只负责管理：拆任务、派 Agent、跟进、验收、记住该记住的事。它从不自己改代码或执行命令，这些都交给 Agent。每个 Dot 只有一个连续的对话，只看 Agent 交回的浓缩汇报，所以 token 消耗很少。你随时可以插话。

编排是这个项目的重中之重。派出去的每个 Agent，都记录在一个可以恢复、可以去重的任务系统里：服务重启后状态不丢，被中断的 Agent 会话可以恢复、由 Dot 决定是否续跑；同一件事不会被派两次；Agent 卡住或兜圈子会被看门狗和巡检发现。

## 计划中的第一版

- **大脑：** Dot 可以直接调模型 API（OpenAI 兼容接口、Anthropic、DeepSeek、Ollama 等），也可以跑在 Codex 或 Claude 上。
- **Agent：** 支持 Codex、Claude Code、DeepSeek Harness，以及任何 ACP 智能体，用你自己的 API 密钥或账号（Claude 以 API 密钥为主，订阅登录作为可选项）。
- **隔离与权限：** Git worktree 隔离，由平台代为提交，项目检查通过才合并；分级权限，审批只由你来批；Agent 默认在沙箱里干活，"完全访问"要你批准，平台替 Agent 跑的项目检查和初始化一律在沙箱里。
- **记忆：** 透明、分层，有版本历史。
- **界面和 API：** 网页界面，加一套对外开放的 REST + SSE API（有 OpenAPI 描述），另有 MCP 接口。

完整的设计和每一条决定的来由，见：

- [设计文档](docs/design.md)
- [决策记录](docs/decisions.md)

## 试用（里程碑 1）

需要 Node 24.15 以上（开发用的是 26）、pnpm、git 2.38 以上，以及登录过的 Codex CLI（0.169.0）。

```bash
pnpm install
pnpm build:web
pnpm dev
```

启动后终端里会打印一次性的配对链接（5 分钟有效），用浏览器打开即可。数据目录默认是 `~/.opendots`（`OPENDOTS_DATA_DIR`），端口默认 7787（`OPENDOTS_PORT`）。

## 许可证

OpenDots 以 [GNU General Public License v3](LICENSE) 或更高版本（GPL-3.0-or-later）发布。
