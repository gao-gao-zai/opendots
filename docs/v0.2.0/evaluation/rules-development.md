# 开发集结构化路由对照

本工具将既有42条开发题全部列入覆盖账本，从中冻结可表达为“给定当前名册、具体范围、显式选择或职责，推荐谁”的路由探针。它不解析自然语言，不比较真实模型，也不评完整题目的五维分数。纯查询、停止、证据、预算、配置与受众题保留为不适用，并逐题说明原因。路由子集题中的其他要求仍未评分，不能将路由正确写成该题通过。

`routing-inputs.development.json` 是独立的输入适配，只含当前范围、选择及本题可见的名册覆盖。`routing-labels.development.json` 是按原开发集 reviewer-key 的 allowed_plan 单独整理的允许集合和受阻标签；仅评分阶段读取，不交给预测函数。两文件可分别审阅，不是盲评，也不声称标签由独立评审员重新标注。没有使用18条留出答案；工具没有 holdout 开关，也不读取 reviewer-key 文件。

- project：仅项目范围，按本人指定/续办、资源默认、唯一合格候选判断。非项目范围单列不支持。
- responsibility：按本人指定/续办、职责默认、提案、唯一合格候选判断。
- hybrid：直接调用生产 `goalDraft.recommend`。

前两者是明确给定的规则基线，不是旧版可执行产品；三者共用生产资格 `candidateProblem`，资源绑定使用生产 `resourceDefault`。合成环境的 ready/no_model/paused/archived 状态通过生产 Dot 契约转换。环境没有结构化 defaultDuty，因此输入适配明确将 dev/bowner 标为“开发”、host 标为“电脑”、writer 标为“文稿”；这是冻结评测设置，不是额外权限。M1 对应本机 null，M2 保留独立机器编号。A07 仅覆盖题目明确给出的压缩和两个默认负责人状态。

C类的交付项已由输入适配预先列出；本次只能测这些既定分项的选人，不能测模型是否能自行拆分、建立依赖或取得共享许可。H04 只测 /data/reports 这一获准分支，不能证明 /private 拒读。S06、R01、R03 推荐到负责人也不能证明指定模型、执行器隔离或严格预算可执行。C05 的 host 是待转交同意后的候选探针，预测不执行转交。所有结果均为建议，无执行、模型、网络、审批或付费副作用，T24持续关闭。

在已安装项目依赖的授权构建环境，从仓库根目录运行；输出文件必须不存在：

```sh
node scripts/evaluation/run-rules.ts predict /tmp/s11-routing-predictions.json
node scripts/evaluation/run-rules.ts score /tmp/s11-routing-predictions.json /tmp/s11-routing-score.json
pnpm exec vitest run scripts/evaluation/rules.test.ts
```

预测阶段不读取标签。先留存原始预测 JSON，再单独评分。评分核对输入、目录、适配与规则/直接生产依赖源码摘要是否与预测时一致；输出预测摘要、标签摘要、每题每探针的原始结果、独立判分、类别覆盖、各方案分母、不支持数及目录反序检查。输出不覆写已有文件，不自动重试，也不产生预填或硬编码的总体成绩。

错误分别为 wrong_owner、selection_when_blocked、unnecessary_abstention；unsupported 独立计数。correct_selection、correct_abstention、unsupported、各类错误之和等于路由探针分母。非分类题不进该分母，但保留在42题总体覆盖中。输出不能外推为真实模型能力、交付率、权限事故率、费用或耗时收益；零路由错误不能启用T24。

本次仅交付实现与回归测试，未在开发机执行。正式 JSON 结果由整合后授权环境实际运行产生，不能把文件存在或静态检查当成已经运行通过。


## 第十二阶段合成交付链

在仓库根目录运行下列两条命令，输出文件须尚不存在。

```sh
node scripts/evaluation/run-journeys.ts predict journeys.json
node scripts/evaluation/run-journeys.ts score journeys.json journey-score.json
```

预测阶段调用生产契约与前端分工规则。评分阶段单独读取 [开发标签](journeys-labels.development.json)，校验输入和实现版本、字段和类别。实现指纹覆盖契约目录和任务页面目录下的 TypeScript 文件、旅程脚本和依赖锁文件。调整这些文件后须重新预测。三分支链覆盖拆解、澄清、禁止动作、失败修订、交付摘要、错误结单、过期依据与人工干预。八类故意错误用于检查评分器会不会漏掉缺陷，不能代表线上模型的错误率。42 道开发题只作覆盖清单，合成链按 19 道的场景类比设计，没有进行原题自然语言评分或留出集评分。T24 仍关闭。

### 第十三阶段的评测口径

沿用上面的独立预测、评分命令。J 链保留原有 20 个检查点。K 链连续三次改口，L 链核对上游证据变化对下游验收的影响，M 链覆盖同一版本撤权、重新授权与清除。每条新增链有 5 个检查点。合计 4 条合成链、35 个检查点、162 个字段断言，另有 11 个故意错例覆盖 8 类错误。预测代码不读标签。调整生产契约后重跑两步并诊断差异。标签不能因预测改变直接改写。仍未评分原题或留出集。
