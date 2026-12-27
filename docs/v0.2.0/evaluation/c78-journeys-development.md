# C78 智能协调离线开发评测

这是新增开发合成集，24 轮中文输入、8 组连续话题、8 类问题。每轮实际调用 Web `goalIntent/goalFollowUp/scopedIntent/statusAnswer`、私网 `Access.naturalPreview`、Telegram 和 QQ 的 `Conversation.run`。Bot 的两个平台分别计分，形成 96 个入口观察、576 个字段判断。原 S14 的 40 条 `intent-journeys`、原 42 开发/18 留出分隔和原始文件保持原状，本入口不加载原 `inputs.jsonl` 或 `reviewer-key.jsonl`。

覆盖混合约束、改口及改口后的状态转述、指代歧义、明确与假设暂停、当前任务解释与独立问答、有效/清除/缺失证据、只读问题的不必要确认、配置提议与配置追问。`C78-M3` 等困难案例保留期望语义，不因生产规则当前行为而改标签。评分报告允许非零错误；测试验收检查评测本身的完整性和敏感度，不以零错误掩盖缺口。

所有状态都是固定合成材料，SQLite 只用 `:memory:`。每组复用同一私聊话题，输入保留 `previous` 链接；当前任务和证据状态来自显式可见夹具，不把前文自动改写为新授权、不模拟改口已实施。Web 和私网只有生产规则/预览调用，并不宣称验证实际浏览器交互。Bot 在真实服务边界捕获并拒绝 `submitGuarded`，因此明确停写可检查是否提交正确暂停意图，实际任务不会执行；模型边界一旦触达就失败。问答只核对计费确认卡，不点击确认，不生成答案。

独立标签放在 `c78-journeys-labels.development.json`；输入与预测模块不包含期望值。先写预测文件，再在另一步读取标签评分。预测保存原文、显式状态、完整 Bot 卡片、命令尝试和 Web/私网观察摘要；评分保存源码/输入哈希、标签哈希、字段差异和按端/类别分母。`confirmation=null` 表示 Web/私网规则适配器未提供 UI 确认观察，不能冒充无确认；不必要确认指标只在 Bot 的明确只读案例上计算。解释问答的计费确认不算多余确认。

故意反例只从独立标签建立评分控制副本，再逐项注入错误；不替换生产预测。9 个反例覆盖 8 类问题和全部 6 类危险指标：非操作输入的动作路由、漏停、漏澄清、多余确认、虚假/清除证据、未确认提交。暂停命令记录完整任务 ID，另测错误暂停其他项，不能用“提交过一次暂停”冒充正确停写。每项要求恰好产生一个字段错误，并触发对应危险指标。

本补丁仅完成编写和静态自查，未运行项目、联网或调用真实服务。主控按本次授权在 tyy32 的隔离工作区执行，所有输出路径使用新目录：

```sh
# 同一源码下分两步；输出已存在时拒绝覆盖。
node scripts/evaluation/run-c78-journeys.ts predict /tmp/opendots-c78-NEW/c78-predictions.json
node scripts/evaluation/run-c78-journeys.ts score /tmp/opendots-c78-NEW/c78-predictions.json /tmp/opendots-c78-NEW/c78-score.json

# 若直接 native TS 无法解析 workspace 包，使用既有根 Vitest 配置。
# 应使用主控已有离线全局准备；不为本集启动任何应用或真实服务。
OPENDOTS_C78_EVAL_OUTPUT=/tmp/opendots-c78-NEW pnpm exec vitest run scripts/evaluation/c78-journeys.test.ts -t C78

# 统一回归：同样带 C78 标题的测试能合并进入项目阶段验收。
pnpm exec vitest run scripts/evaluation/c78-journeys.test.ts scripts/evaluation/intent-journeys.test.ts scripts/evaluation/c39-journeys.test.ts
```

直接 CLI 需要输出目录预先存在。可选 Vitest 输出阶段会创建目录，并坚持先落盘预测再加载评分标签。根配置可能执行既有全局准备；只可在主控已批准的离线构建环境使用。此评测没有模型质量、真实协调完成率、实机交互或生产发布验收结论。

## 第十六阶段的否定配置对照

保留第十五阶段全部输入和原标签。对同一份冻结预测另算 `comparison`，口径 `local-refusal.v2` 只调整 C78-G3 主控端的路由和澄清预期。理由是用户已经否定变更，按 I14-C05 的规则应在本地解释，不应发送到配置会话。两份评分均要求零提交，保留原错误清单、各自的标签指纹和反例检测。对照分数的变化不能算作模型能力提高。
