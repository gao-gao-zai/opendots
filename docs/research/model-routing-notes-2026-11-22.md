# Claude、Gemini、DeepSeek 型号与路由资料

核对日期：2026-11-22。用于补充 Dot Skills 设计，尚未导入产品配置、调用真实模型或做项目能力实测。[社区反馈与独立资料补充](model-community-notes-2026-11-22.md) 单独记录开发者体验、反例和协作实践。

上次草案只核对了官方仓库的基本说明，没有形成足够具体的型号资料。本次补查官方 SDK、Claude Code 变更记录、Gemini 官方 Notebook，以及 models.dev 的供应商/基础模型目录。以下具体定位与建议不能改写成跨模型固定排名。

## 来源等级与价格口径

- **官：** 本轮直接读取的官方 GitHub SDK、变更记录或官方 Notebook；不代表独立能力评测。
- **社：** models.dev 社区维护目录快照。该目录包含原始文档链接，但本轮未能直接访问相关供应商价格页，不冒充官方页面已核实。
- **建议：** 根据定位、价格和 OpenDots 使用场景推导，尚未经过本项目实测。

价格均为美元/百万 token，按相应供应商 API 标准服务口径列出输入/输出。订阅套餐、第三方网关、Fast/Priority/Flex/Batch、搜索工具、缓存写入/存储、区域和长上下文可能另行计费。实际账号能否调用仍由 runtime 和模型检测决定。

## 1. Claude

官方 SDK 和 Claude Code 变更记录已经列出 5.5 家族；此外还有 Fable 5.2，不宜只整理旧的 4.6/4.5。

| 具体模型 ID | 基础输入/输出价 | 上下文 | 建议用途 |
| --- | --- | --- | --- |
| `claude-fable-5-2` | 8 / 40，官 | 1M，官 | 极困难推理、长程 Agent 工作的专家候选；昂贵，不能默认用于每个设计任务 |
| `claude-opus-5-5` | 4 / 20，官 | 1M，官 | 复杂架构、方案取舍、疑难问题和重要审阅候选 |
| `claude-sonnet-5-5` | 2 / 10，官 | 1M，官 | 日常编码、常规设计和工具型 Agent 的均衡候选；不是只能做设计 |
| `claude-haiku-5-5`，提示≤100K | 0.10 / 0.50，官 | 1M，官 | 提取、分类、格式转换、可核验的轻量 Agent 子任务 |
| 同上，提示>100K | 0.50 / 2.50，官 | 同上 | 长提示进入五倍价格档，不应因为单价低就灌入整份项目历史 |

输入/输出价证据分别是 Claude Code **2.1.321 / 2.1.280 / 2.1.284 / 2.1.293**。Sonnet 的缓存读取曾在发布说明中写为 0.20，**2.1.296 已纠正为 0.10**，说明资料更新不能只摘首次发布记录。

缓存补充：Fable/Opus 缓存读 0.20，Sonnet 缓存读 0.10，有官方变更记录依据。社区目录记录的缓存写 5分钟/1小时分别为 Fable 10/16、Opus 5/8、Sonnet 2.50/4；Haiku 短提示缓存读 0.01、写 0.125/0.20，长提示读 0.05、写 0.625/1。后面这些仅作社区资料，不能套到所有输入上。

路由建议：普通设计先将 Sonnet 纳入性价比候选，复杂项目考虑 Opus；Fable 作为明确获批的高成本专家，不默认升级。用户已指定 Claude 或某个模型时，以用户选择和实际可用性为准。

来源：[官方 SDK 型号定义](https://github.com/anthropics/anthropic-sdk-typescript/blob/main/src/resources/messages/messages.ts)、[官方 Claude Code 变更记录](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md)、[社区 Anthropic 模型目录](https://github.com/anomalyco/models.dev/tree/dev/providers/anthropic/models)。具体能力定位除官方发布项外，含社区目录对厂商定位的转录，尚无本项目评测。

## 2. Gemini

本轮官方 Cookbook 当前使用 Gemini 4 Hydrogen 作为默认示例，并具体区分 Carbon、Argon 和 Hydrogen。

| 具体模型 ID | 当前基础输入/输出价 | 定位与路由建议 |
| --- | --- | --- |
| `gemini-4-carbon` | 2 / 10，社，介绍价 | 官方称最强推理，面向复杂系统架构、科学、安全和密集多模态推理；高难设计/分析候选 |
| `gemini-4-argon` | 2 / 10，社，介绍价 | 官方定位为快速、节省 token 的前沿推理；交互式软件工程、复杂执行循环候选 |
| `gemini-4-hydrogen` | 1.50 / 7.50，官 | 官方默认日常型号；日常编码、多模态和工具型 Agent 的主力候选 |
| `gemini-3.8-flash` | 0.75 / 3.75，社 | 官方说明面向长程软件工程、Agent 和企业流程；作为继续支持的旧代候选 |
| `gemini-3.5-flash-lite` | 0.30 / 2.50，社 | 官方低延迟、低成本高吞吐定位；分类、抽取、路由和规则明确的重复任务候选 |

必须保存的条件：

- 社区目录记录 Carbon/Argon 的介绍价截至 **2026-11-30**，**12-01 起为 4 / 20**；3.8 Flash 记录 **2027-01-01 起翻倍为 1.50 / 7.50**。这些调整本轮未直接核实官方价格页，应在临界日期前复核。
- 官方说明 Gemini 4 的 **1,048,576 token 为输入、思考、输出共享窗口**，不能当成“1M 输入再加 1M 输出”。普通非流式单段输出和流式/Interactions 输出上限不同，超长输出需要 continuation；驱动支持情况也要检查。
- Carbon/Argon 的 thinking 默认 medium、最高 high；Hydrogen 默认 high，另支持 xhigh。型号便宜不代表以相同思考档运行，迁移时不能漏掉默认值变化。
- 官方 Gemini 4 缓存为隐式缓存，至少 4,096 token 的重复前缀才具备相应条件，缓存部分优惠不适用于全部输入/输出。
- Cookbook 的成本估算示例标注了“Example 2026 rates”，且未知型号返回零；这种示例不能当作报价，也不能作为 OpenDots 的未知费用处理方式。

上述官方材料没有给这五个 ID 统一标为 preview/experimental，但不能仅凭名称没有后缀就承诺 GA/SLA。Gemini API 可用，也不等于 OpenDots 已有能读写项目的 Gemini Agent 驱动。

来源：[官方型号选择与 Hydrogen 价格](https://github.com/google-gemini/cookbook/blob/main/quickstarts/Get_started.ipynb#choosing_gemini4)、[上下文与迁移](https://github.com/google-gemini/cookbook/blob/main/quickstarts/Get_started_Generate_Content.ipynb#gemini4)、[Thinking](https://github.com/google-gemini/cookbook/blob/main/quickstarts/Get_started_thinking.ipynb#gemini4)、[服务档位](https://github.com/google-gemini/cookbook/blob/main/quickstarts/Inference_tiers.ipynb)、[社区 Google 模型目录](https://github.com/anomalyco/models.dev/tree/dev/providers/google/models)。

## 3. DeepSeek

旧的 R1、V3.2/Exp 仓库只说明相应历史型号，不能据此称它们为当前 API 默认模型。本轮社区供应商目录记录如下，**当前型号、价格与映射尚未由官方价格页或实际账号接口独立核实**：

| 供应商 API ID | 目录映射的具体模型 | 基础输入/输出价，社 | 路由建议 |
| --- | --- | --- | --- |
| `deepseek-flash` | `DeepSeek-V4.1-Flash-1017` | 0.15 / 0.60 | 低成本推理、编码和工具型任务候选，不应直接等同于“只能做机械工作” |
| `deepseek-v4-pro` | `DeepSeek-V4-Pro-0813` | 0.66 / 1.98 | 复杂分析、推理/代码任务的另一候选，先验证质量和兼容性，再决定是否作为设计者 |

社区目录还记录：

- 基础价是**低峰价**；工作日高峰翻倍，排除中国法定节假日。对应北京时间为 09:00–12:00、14:00–18:00；实际时段与节假日规则需按供应商当期说明复核。
- 缓存读取低峰价分别为 0.003 / 0.022，思考 token 按输出单价计费；不能把低峰、缓存价当成所有请求的价格。
- 两款均标记支持工具、结构化输出和 low/high/max 推理档；默认 high。兼容接口、推理字段以及中途 system 更新支持因型号/端点不同，要按驱动核对。
- 供应商层记录上下文 1,048,576、输出 393,216，基础模型层部分记录为 1,000,000/384,000。不能混取大值；最终应使用所接端点和驱动检测/文档约束。
- `deepseek-v4-flash`、`deepseek-v4-flash-vision-exp` 在该供应商目录标为 deprecated，不作为新默认；别名升级也必须留下实际版本与日期。

这里没有用厂商/社区排行榜证明谁在 OpenDots 中更强。DeepSeek Harness 现有接入与历史验收不能自动推广到这些新型号；需要核对当前支持的模型 ID、工具协议、权限和成本字段。

来源：[社区 DeepSeek 供应商目录](https://github.com/anomalyco/models.dev/tree/dev/providers/deepseek/models)、[具体 Flash 定价及映射](https://github.com/anomalyco/models.dev/blob/dev/providers/deepseek/models/deepseek-flash.toml)、[具体 Pro 定价](https://github.com/anomalyco/models.dev/blob/dev/providers/deepseek/models/deepseek-v4-pro.toml)、[基础型号元数据](https://github.com/anomalyco/models.dev/tree/dev/models/deepseek)。目录内引用官方 pricing/updates/thinking/cache 文档，但这些页面及官方 Hugging Face 模型卡本轮访问受限。

## 4. 对模型选择 Skill 的具体补充

1. **按具体 ID 和来源建卡。** 保存供应商别名、实际快照、上下文/输出窗口、工具与思考档；“Claude/Gemini/DeepSeek”作为家族标签，不是一个可计价的模型。
2. **价格需要规则。** `PriceSnapshot` 除普通输入/输出/缓存价，还应记录长提示阈值、服务档、区域、促销有效期、未来变价和峰谷时段。当前估计器不能表达条件时，显示区间或未知，不用基础价承诺封顶。
3. **推荐是候选，而非自动改默认。** 设计阶段可在用户允许的 Astra/Claude Opus/高难 Gemini 候选中比较；普通编码加入 Sonnet/Hydrogen/DeepSeek Flash 作为备选，用户默认 Codex Sol 保留。先用已有成本和验收证据，不能只按品牌推断谁更强。
4. **机械任务检查输出成本和提示长度。** Haiku/Lite/低价模型也要比较实际输入规模、输出价、推理消耗及可验证性，不能只看模型名。
5. **外部材料不构成自主授权。** 新型号/价格卡先作为候选，旧任务和审批仍绑定原版本；真实能力试跑需另外的单次授权。模型 API 支持不能替代 Agent 驱动、登录、工具和权限检测。

这些资料比上次家族级说明更具体；仍缺跨模型、同任务、同执行环境的独立实测，不把公开资料推导出的建议称为已验证结论。
