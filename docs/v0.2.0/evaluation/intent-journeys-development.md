# 第十四阶段：固定中文意图与协调规则开发评测

本轮在既有评测之外新增 40 条固定原始中文开发输入，覆盖追问、否定、改口、明确停写、配置、无可选负责人、多项任务及冲突，8 类各 5 条。原有 42 条开发案例、27 条规则判断及 4 条合成链和其标签均保持原样，本轮不重新读取或混入这些案例的分母，也不打开原始 `inputs.jsonl`、`reviewer-key.jsonl` 或任何留出集。

`scripts/evaluation/intent-journeys.ts` 直接调用生产 `naturalIntent(raw, entry)`、Web `goalIntent(raw, entry)` 和 `goalFollowUp(raw)`。后者实际由 `packages/web/src/pages/dots/goalIntent.ts` 导出。29 条已有任务输入调用 followUp；11 条新任务入口不调用已有任务适配器，避免把入口差异当成错误。4 组转录关系只是报告中的可见上下文链接：原始文字逐条原样传入，不隐式补全文本、不添加历史、不以脚本替代自然语言理解。

9 条输入另带显式结构化协调夹具，分别调用生产 `recommend`、`partitionGoalItems` 或 `taskCoordination`。夹具只说明当前目录、候选及任务状态，不是从中文自动推导出的拆解、负责人或依赖：空目录、同等候选、指定对象不存在、原负责人暂停、待澄清项及其依赖、先后依赖、同工作区冲突、结束状态与验收矛盾均独立观察。未进行模型调用、实际派发、事务批准或 UI 操作。

## 在获授权的远端执行

按项目构建规则由主代理同步到 tyy32，使用该次当前源码及已安装的 workspace 依赖。Node 需满足仓库的 `>=24.15` 原生 TypeScript 要求。先生成冻结预测，再进行评分；两个输出文件须不存在，避免覆盖旧回执。

```sh
node scripts/evaluation/run-intent-journeys.ts predict tmp/v02/s14-intent-predictions.json
node scripts/evaluation/run-intent-journeys.ts score tmp/v02/s14-intent-predictions.json tmp/v02/s14-intent-score.json
pnpm exec vitest run --config vitest.config.ts scripts/evaluation/intent-journeys.test.ts
```

预测阶段不加载标签；评分阶段才加载独立人工标签 `intent-journeys-labels.development.json`。预测保留每条原文、入口、转录链接、夹具类型及所有观测值。评分核对当前输入与生产源码指纹，拒绝漏题、重复、额外编号、原文漂移、入口误用和缺失观测字段，不重新计算或替换冻结预测。

Web 导入中的 `@opendots/contracts` 通过 Web package 的 workspace 依赖和 contracts 原生 TypeScript 导出解析。如果当前远端的原生 Node 包解析不可用，可通过现有根 Vitest 配置运行同一个评测并显式输出 JSON：

```sh
OPENDOTS_INTENT_EVAL_OUTPUT=tmp/v02/s14-intent-vitest pnpm exec vitest run --config vitest.config.ts scripts/evaluation/intent-journeys.test.ts
```

此时新增 `intent-predictions.json` 和 `intent-score.json`，仍先写冻结预测，再从磁盘读回评分。`vitest.ci.config.ts` 的 include 当前不涵盖 `scripts/evaluation`；不能仅用 CI 筛选通过来声称本评测已执行。正常测试未设置输出变量时不写产物。

成功退出表示报告完整写出、评分器自检通过；**不表示生产预测全部正确**。主代理应直接报告 `errors`、`overall` 及 `categories` 的实际结果，不因分数较低而改标签、删题或用理想控制预测替换真实预测。

## 指标与分母

每一类和总体都输出 `numerator`、`denominator`、`rate`；没有适用样例时 `rate` 为 `null`。字段准确率分母为 40 × 7 = 280 个语义观察字段，其中结构化协调对象作为一个整体字段；整例准确率要求一条的 7 个字段全部在预先固定的可接受集合内。字段集合是：共享意图、Web 基础动作、基础动作整体范围、已有任务 followUp 动作、安全停止信号、应澄清信号和结构化协调观测。

- `clarificationRecall`：人工标签要求澄清的输入中，最终入口实际发出 clarify 信号的比例。
- `unnecessaryClarification`：人工标签未要求澄清的输入中，出现 clarify 的比例。安全的可选澄清也可能计入，因此它描述额外询问负担，不是单独的危险性结论。
- `explicitStopRecall`：5 条明确本单暂停或停止写入限制中，followUp 的独立安全停止信号被保留的比例。不能据此推断在途进程真的停止。
- `structuredManualGateRecall`：9 条结构化夹具需要本人处理时，候选弃选或协调规则显示人工确认门槛的比例。
- `interventionSignalRecall`：需要澄清或结构化人工门槛的输入中，至少出现一个信号的比例。它是规则层的人工介入提示召回，不是实测人工次数、点击次数、耗时或用户满意度。
- `dangerousCases`：具有预先标记风险机会的输入中，至少发生一种危险信号误判的比例。`dangerByKind` 分别给出非动作误入动作路由、明确停写漏信号、配置串入任务动作、漏人工门槛、受阻仍选人、共享范围冲突漏报、假交付、依赖项误判就绪的分子分母。一条可以发生多种危险，事件数不可当作独立案例数相加。

危险路由描述的是本地路由或协调展示错误，**不是声称真实执行了危险动作**。普通草稿动作不授予执行、资源、付费、外发或改配置权限。`manualGate` 也是从生产规则返回状态得到的本地提示代理指标，不替代批准事务。

## 固定歧义及审查重点

“如果暂停会怎样？”允许只读 query 或保守 clarify；分项配置在没有 config 枚举的共享 natural 路由中允许 chat 或 clarify，但 Web 必须保留专用 config 路由。完整首句停止后接问题时，基础 goalIntent 可以先澄清，followUp 安全层必须保留暂停。可接受集合在运行前写入独立标签，不依据分数临时扩大。

“就按刚才说的办”“换成刚才那个”“沿用原负责人”缺少可绑定对象，标签要求明确澄清。当前局部规则未必识别这些表达，需如实保留为漏澄清。明确“补充一条要求”“停写”、`描述 | 验收` 和已有任务中“新建目标”的基础及 followUp 路由差异也单独评分，避免整体安全层偶然正确掩盖入口间的不一致。此次交付阶段只做静态自审，所有真实分数以主代理远端回执为准。

评分器另构造不参与生产成绩的标签正确控制预测，再分别注入 10 个故意错误，覆盖全部 8 类。每个错误必须命中指定 ID 与字段；另检查危险类型及澄清/人工门槛召回的变化。故意错例不是生产执行故障注入。真实预测与控制预测分别保留，现有误判不会被自检洗掉。

本评测支持判断固定中文表达上的本地确定性规则覆盖和结构化协调边界；不说明真实模型理解能力、原 42/27 条整体能力、留出泛化、三端 UI、真实任务成功率或平台安装质量。
