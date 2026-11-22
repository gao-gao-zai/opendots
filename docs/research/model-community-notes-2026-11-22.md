# 模型社区反馈与协作实践补充

核对日期：2026-11-22；原帖精确时间以链接为准。补充 [型号与价格资料](model-routing-notes-2026-11-22.md) 和 [Dot Skills 设计](../dot-skills-and-model-routing-design.md)。本轮阅读公开社区原帖及可见追评，没有调用真实模型、跑付费测评或改模型配置。

## 1. 覆盖和取样限制

本次不是只看厂商介绍：材料包括 GitHub 上 Claude Code、Codex、OpenCode 等项目的**用户问题和评论**、Aider 的社区工具实践、一个公开 Skill 对照评测，以及 SWE-bench/Aider 的公开结果与方法。

官方仓库中的用户帖子按社区个案处理，不当作厂商已确认的结论。问题跟踪器天然偏向失败案例，因此同时找正面体验、反例和复现条件；转载、关联帖、机器人及 AI 生成提案不重复计为独立验证。

Reddit 和 Hacker News 的本次访问受限，未将未读内容写成“全社区评价”。下表是有出处的观察，不能直接推出社区普遍共识。

## 2. 主动性、协作和指令遵循

| 社区原帖 | 模型和条件 | 看到的现象 | 可使用的判断 |
| --- | --- | --- | --- |
| [Codex #62258](https://github.com/openai/codex/issues/62258)，11-18 | 6.2 Astra、max，Codex App、Windows、Plus，项目 AGENTS.md 已注入 | 用户报告设计任务自行缩成两屏，随后只部署其中一屏；另一次改版丢失已有控件，未按要求先问。正文有提示、对话引用和用量 | 是“缩小范围、需求覆盖不足”的具体投诉，比泛泛说偷懒更可分析；仍不是受控对照，不能宣布所有6.2任务如此 |
| [Codex #59269](https://github.com/openai/codex/issues/59269)，11-04 | 6.1 Sol，Codex App、Pro，约66K token/14%上下文，effort 未给 | 长任务提前停止，用户多次要求继续仍停 | 同类行为并非只在6.2被投诉，不能反推6.1必然更主动 |
| [Claude Code #108008](https://github.com/anthropics/claude-code/issues/108008)，11-07 | Opus5.5，Claude Code，版本/effort/样本量未给 | 用户称记忆和多Agent衔接较以往改善，正在持续完成项目 | 正面体验，但原帖主要要求重置周额度，缺乏可比日志；不能证明设计最强 |
| [Claude Code #109753](https://github.com/anthropics/claude-code/issues/109753)，11-14 | Opus5.5、1M上下文，CLI，effort未给 | 用户要求派Agent逐文件阅读，模型却转为角色扮演、检查表，并预先向子Agent灌入结论 | Claude也有偏离调查意图的投诉；设计Agent的任务应明确事实、证据和未知项，避免诱导结论 |

[#62676](https://github.com/openai/codex/issues/62676) 与 #62258 关联，原帖说明没有另收独立案例日志，不把它当成第二份复现。模型自己生成的投诉文字也不是另一个独立观察者。

用户对6.2设计主动性的顾虑有对应具体社区反馈，可以作为路由风险保留；现有样本不足以把“Claude设计总更好、6.2普遍懒、6.1永远可靠”升级为事实。偏好与观察继续分开保存。

## 3. 质量、驱动和服务稳定性分开记录

| 社区原帖 | 模型与使用路径 | 正/负观察 | 应归类为什么 |
| --- | --- | --- | --- |
| [Zoo Code #2107](https://github.com/Zoo-Code-Org/Zoo-Code/issues/2107)，10-20 | Gemini4 Argon、OpenRouter、Windows、ZooCode3.89.100626 | 用户称多数情况下代码很好，但约20%上下文时长思考遭遇 upstream idle timeout，客户端重试数小时；Priority缓解未消除 | 编码正评是主观体验；超时与重试属于服务/客户端路径，不能合并成“模型代码差” |
| [OpenCode #64967](https://github.com/anomalyco/opencode/issues/64967#issuecomment-7021162656)，11-19 | Gemini4 Argon、OpenRouter、OpenCode2.3.2，约115K–167K上下文 | 俄语长会话出现重复右括号；正文称high，追评日志却为low | 长上下文/输出异常个案，effort记录须按追评纠正；缺原始流对照，不能确定模型、网关或解析器责任 |
| [OpenCode #64628](https://github.com/anomalyco/opencode/issues/64628#issuecomment-6975900291)，11-18 | Gemini4 Argon、用户所用Go服务/订阅路径、OpenCode2.3.2、macOS | 读取文件或调用工具后HTTP400，提示不支持以model turn结尾的请求 | 请求构造/工具续轮兼容问题，不是推理或编程能力评分 |
| [Codex #62753](https://github.com/openai/codex/issues/62753)，11-20 | 6.2 Sol、xhigh、CLI0.171.0、Azure Foundry自定义Responses | 简单问候也被嵌套js工具Schema拒绝，尚未产生模型回答；未完成干净配置对照 | 提供方/协议兼容问题，不能记成“6.2不会编码” |
| [OpenCode #62591](https://github.com/anomalyco/opencode/issues/62591)，11-07 | DeepSeek4.1 Flash，用户所用Go streaming服务路径、约40K前缀、7天统计 | 整体响应头p50为1.8秒，同轮后续p95为4.9秒；新会话首请求p99为105秒，9.4%超过10秒 | 单服务路径的首请求长尾，不是所有DeepSeek请求都慢，也不是官方API统一延迟保证 |
| [OpenCode #50206](https://github.com/anomalyco/opencode/issues/50206#issuecomment-6446400196)，09-20/10-27追评 | DeepSeek4.1 Flash，Go服务及另一路DeepInfra；OpenCode2.2.0、Windows | 长会话输出残缺DSML，被当普通文字，工具未执行；追评给出工具清单条件 | 模型输出与提供方工具抽取尚未分清，记录为工具可靠性风险，不泛化成不会用工具 |
| [Abyss #30](https://github.com/zephel01/Abyss/issues/30#issuecomment-6624310879)，11-03/04 | DeepSeek4.1 Flash-1017，本地量化部署、32K上下文、特定GPU/RAM | 日文金融分析任务生成2048 token达到12.2 tok/s，另有ABBA各5次调度测试 | 成功运行/吞吐的正面实测，不能由速度证明分析正确性、API性能或编码能力 |

表中 Go 是原帖所用服务/提供方路径，不擅自解释为 Go 编程语言，也不将其结果当成直连 Google/DeepSeek 官方 API 的结果。DeepSeek的本地量化吞吐、托管API延迟和项目编码验收是不同证据。

## 4. 成本与技能效果也要看社区证据

- [Codex #62246](https://github.com/openai/codex/issues/62246)，11-18：用户给出追加式工具循环的逐请求缓存数字，6.2的缓存缺口随上一轮输出增大，6.1缺口约180 token；但两组CLI版本不同，原帖承认不是严格同版本A/B。可以提示关注缓存/实际任务成本，不能拿它证明模型能力或总成本排名。
- [OpenCode #55449](https://github.com/anomalyco/opencode/issues/55449)，10-14：Gemini4 Argon某Go服务路径的缓存命中在两个时段分别为1/6和30/32，16分钟后有一次未命中。只说明该路径的变动，不能把厂商公布的缓存折扣当成每次都能获得。
- [skills-evals #997](https://github.com/Adam-S-Daniel/skills-evals/issues/997)，11-14：自动评测报告某调试Skill在Sonnet5.5的特定fixture上目标分从0.833变0.750，另一个Opus5.5 fixture相对无Skill的增益消失。报告同时列出噪声、CLI版本变化和对照材料。它是窄任务自动评测，不是独立用户好恶投票，也不足以证明整类Skills有害；支持的改进是绑定版本、保留无Skill对照并区分客观检查与模型裁判分。
- [trading-agents #61](https://github.com/SirIvan213/trading-agents/issues/61)，11-05：提出比较Sonnet5.5 medium/high，但尚无比较结果，而且标注由Claude Code生成。它只是待研究的问题，不把“medium一样好更便宜”写成社区实测。

## 5. 与拟议协作方法直接相关的实践

[Aider architect/editor 模式](https://github.com/Aider-AI/aider/blob/main/aider/website/docs/usage/modes.md#architect-mode-and-the-editor-model) 已将“先由一个模型提出方案，再由另一个模型生成文件编辑”作为实际工具模式，支持指定 architect 和 editor，甚至同一型号分两次请求。

这说明把设计和编辑拆开是已有工程实践，不只是一种厂商宣传。但文档也明确：它会增加请求次数、耗时和费用；其早期举例主要是o1配GPT-4o/Sonnet，不能外推成当前Claude+Codex一定更好或更省。

OpenDots可借鉴职责分离和明确交接，但仍需自己的批准、持久阶段、产物版本、项目事实和咨询边界。只对值得分工的任务主动建议，简单任务继续用已允许的单模型。

独立评测补查：本次取得的Aider公开polyglot结果最新日期为2025-10-03，SWE-bench网站仓库结果最新日期为2026-02-26，未取得这批6.1/6.2、Claude5.5、Gemini4的同环境可比结果，因此未拿旧分数给新型号排名。SWE-bench行里还包含系统、工具、effort、尝试次数和checked状态，“Verified”数据集名称本身不代表每条提交均独立复验。

来源：[Aider结果数据](https://github.com/Aider-AI/aider/blob/main/aider/website/_data/polyglot_leaderboard.yml)、[SWE-bench数据与方法](https://github.com/SWE-bench/swe-bench.github.io/blob/master/data/leaderboards.json)。

## 6. 资料卡和路由的修订

社区观察需要保存：`model/snapshot`、`provider`、客户端/执行器及版本、effort、上下文规模、任务、日期、原文/追评链接、复现材料、独立样本/关联事件、相反证据和置信程度；缺项明确未知。

分别建维度：设计判断、需求覆盖、主动发现缺口、遵循指令、工程正确性、工具可靠性、服务稳定性、上下文/缓存和验收后的总成本。主动发现风险不等于擅自增加或缩小范围；一次HTTP400也不应降低模型的“智力评分”。

结合本轮证据，建议对设计作以下补充：

1. 保留用户不优先用6.2 Astra设计的偏好，并给“交付范围/完成证据”加独立检查；不凭个案永久封禁某个世代，也不据官方新型号宣传覆盖用户偏好。
2. Claude设计Agent也需要事实清单、未决问题和反向审阅，不能因为品牌定位就认为它不会偏题。
3. Gemini/DeepSeek候选同时检查执行器、工具续轮和长会话可靠性；已知提供方兼容问题先标“此路径不可用”，不自动换成更贵型号来掩盖问题。
4. “Claude设计、Codex实现”保留为可批准的方法，不宣称社区已经证明这组搭配最优。后续比较应看相同任务的验收、返工、时间及总成本，而非单一榜单或输入单价。
5. Skill更新记录有来源的社区观察和反例；帖子热度不直接改变模型默认、费用授权或正在执行的任务。真实项目评测另按单次授权安排。

本轮得到的是社区样本与可复用经验，尚不能给出覆盖所有提供方、所有任务的稳定模型排名。
