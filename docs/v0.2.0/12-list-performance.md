# 任务单列表读取与测量

承接[上一阶段的查询索引和限制](11-performance.md)。[第六阶段结果](14-stage6-results.md)记录了初次筛选的测量数据。[第七阶段结果](15-stage7-results.md)给出同一脚本在两版代码上的对照。各入口的读取方式如下。

- `GET /work-orders` 默认仍返回全部完整任务单，默认按编号排序，筛选、受管可见性和详情接口不变。
- 显式加 `view=index` 时，返回完整的 `id/title/createdAt` 索引。主控 SQLite 实现只把这三字段送到 JavaScript，不反序列化描述、验收正文、结果和计划。SQL 的 `json_extract` 仍需读取并检查 payload；这条主控查询没有新增物化列，不能认为查询成本与正文大小无关。
- 网页编号、Dot 对话里的任务引用和工作区名称共用这一轻量缓存。完整列表缓存尚未失效时可从中提取初始数据。这些功能不会为了编号另外订阅完整列表。`work_order.updated` 向索引缓存只写入三个字段，维持原有的创建时间排序、同名标题取最新和编号规则。完整列表与索引共用失效前缀。断线后单条增量事件不会清除失效标记。清除泄露或重启对账仍会让全部查询失效。
- 旧工具或外部令牌继续使用 `legacyView`。新索引方法必须在这个视图上显式覆盖，不能通过原型继承调用主控投影。当前这个分支复用原有完整实体过滤，因此它保留旧可见性，但仍会反序列化全文；包括原单关联受管记录时的隐藏规则。
- 私网浏览器先按设备当前有效目标的 Dot 和受管修订筛选候选，再经本次请求的目标索引和逐单 `managedBinding` 检查。通过检查后读取来源、预算与执行状态。机器人菜单和任务选择也先按允许的 Dot 和受管修订筛选。多 Dot 仍由一次 SQL 查询统一按 `updatedAt DESC, id DESC` 排序；1 至 16 项权限列表可用现有索引归并，再应用全局条数限制。大集合保留通用查询。
- 私网按最多 256 个可见编号分块查询最近一次成功创建的来源和各类历史是否存在。有记录时沿用原费用及执行状态计算。审计表的部分索引按目标和序号定位，忽略失败及其他操作。对每次同步列表读取，复用刚从库中读到的根单和该轮的共享资源。同一轮中共享的上游任务和凭据只需读取一次。重复出现的直接输入可复用本轮已验证的结果，仍逐个根任务检查可达节点数。视图不跨请求或异步等待使用。
- 机器人为所有可见候选保留编号、按钮标题、会话标识和整单摘要。首屏直接使用本次同步遍历的结果。每次复核检查当前会话与授权。仅当 SQLite 连接、授权、表结构及数据变更计数均能证明输入未变时跳过反序列化，否则按最多 128 条一组重读原有候选、检查来源、核对会话和摘要。页外正文变更、来源或资源撤权仍会使旧卡片失效。点击时再读一次所选任务，按钮不持有整单正文。

主控复杂看板、工作流操作、完整任务列表和私网全部获授权任务仍可能很大。私网和机器人仍需为全部获准候选检查可见性。首屏速度受正文大小和有执行历史的任务比例影响。消息发送前后及网络重试均会复核可见性。相关表写入频繁时仍可能多次完整读取列表。

## 离线复测

在隔离的 Linux 构建副本中，从仓库根目录运行以下命令。

```sh
pnpm --filter @opendots/server exec vitest run src/store/list-reads.test.ts src/console/list-summary.test.ts
pnpm --filter @opendots/web exec vitest run src/api/work-order-index.test.ts
node --expose-gc packages/server/scripts/work-order-list-bench.mjs --orders 10000 --rounds 7 --body-bytes 4096 --authorized-dots 2
node --expose-gc packages/server/scripts/work-order-list-bench.mjs --orders 10000 --rounds 7 --body-bytes 4096 --authorized-dots 8
```

同时核对 `console/gateway.test.ts`、`messaging/service.test.ts`、HTTP 读接口、Web 缓存与渲染回归及类型检查。

基准创建独立临时 SQLite 文件，八个 Dot 均分万单，其中三分之二为受管单，每单描述及验收正文各为指定字节数的 ASCII。每单一条创建审计，全部为已完成任务，没有执行器历史。包含时间戳并列和跨 Dot 顺序核对。预热后交替运行原始全量查询和加 SQL 条件的查询。索引基线用完整任务投影，优化用 SQL 字段投影。两种读取复用相同处理器、验权、JSON 编解码和审计索引，均模拟机器人发送前后两次可见性复核。输出每轮耗时、P90、完整实体反序列化次数、响应大小和堆差值，同时提供主控完整接口的单次参考值。

这是源码内的等价查询对照，不是两个 Git 提交或整个旧客户端的比较。主控使用生产 Hono 读处理器的进程内请求；私网经过真实受限路由、配对及 Cookie 设备认证；机器人直接注入已认证事件到生产 `Conversation`，没有启动 Telegram/QQ 传输。没有 TCP、TLS、主控配对中间件、浏览器绘制、真实模型或平台请求。堆差值不是峰值 RSS；同时落盘和生产负载会影响结果，不设机器无关的耗时通过线。脚本在结束后删除自身的临时目录。

## 第七阶段新增参数

- `--production-only` 仅运行选定版本的生产查询，适合在两个版本上使用同一份脚本比较。默认模式的 `unbounded-baseline` 仍只代表同一版本关闭 SQL 候选筛选。
- `--profile` 在正常计时完成后另跑一遍，记录候选读取、来源与历史查询、快照、响应编解码及机器人各次复核。SQL 时间已包含在上层函数中。范围与会话单独在已解析数据上重放。
- `--with-history` 给编号除以 7 余 1 的受管单加入已结束轮次及资料费用记录。逐单断言有历史时为 0.75 美元，其他为零。没有模拟大量活跃 Agent。

```sh
node --expose-gc packages/server/scripts/work-order-list-bench.mjs --production-only --profile --orders 10000 --rounds 5 --body-bytes 4096 --authorized-dots 8
node --expose-gc packages/server/scripts/work-order-list-bench.mjs --production-only --profile --with-history --orders 10000 --rounds 3 --body-bytes 4096 --authorized-dots 8
```

## 第八阶段新增场景

[第八阶段结果](16-stage8-results.md)给出菜单、文本指令、活跃状态和依赖链的测量数据。比较不同版本时，在两个隔离源码目录的 `packages/server/scripts` 中使用同一份脚本和相同参数，每个进程都新建合成库。只在离线测试环境运行。

```sh
node --expose-gc packages/server/scripts/work-order-list-bench.mjs --delivery --orders 10000 --rounds 3 --body-bytes 4096 --authorized-dots 8
for mode in queue active budget; do
  node --expose-gc packages/server/scripts/active-order-bench.mjs --scenario "$mode" --orders 10000 --rounds 3 --body-bytes 1024
done
for mode in dependencies inputs dense; do
  node --expose-gc packages/server/scripts/chain-order-bench.mjs --scenario "$mode" --orders 10000 --rounds 3 --body-bytes 1024
done
```

- `--delivery` 独立运行菜单和按钮流程，测量三次可见性复核、回执写入、翻页和选中任务。最后对页外工单做一次等值写入，分别测量触发完整复核及其后数据未变时的耗时。没有连接 QQ 或 Telegram。
- `queue` 在默认六个并发名额下构造排队状态。`active` 提高测试库的并发配置，为每张单生成正在运行的 Agent、轮次、进程及费用投影。`budget` 开启派发请求权限，按已花金额、预留余额、目标及本单上限验证资格。
- `dependencies` 只传递依赖关系。`inputs` 逐项共享上游输入及执行凭据。`dense` 让每项依赖并引用所有前序项。万单场景使用 625 个独立目标，每个目标 16 张任务单。用更小样本对照旧版时可指定 `--orders 1024` 或 `--orders 256`。
- 活跃和依赖脚本要求单量为 16 的倍数。分别校验顺序、状态、费用或输入证据，再在独立小库校验依赖边界。原始 JSON 写入标准输出，进度写入标准错误。私聊的计时从已认证事件开始，私网包含进程内请求及响应解码。
