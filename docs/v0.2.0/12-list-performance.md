# 任务单列表读取：第六阶段

承接[上一阶段的查询索引和限制](11-performance.md)。[第六阶段结果](14-stage6-results.md)记录了两种授权范围的测量数据。各入口的读取方式如下。

- `GET /work-orders` 默认仍返回全部完整任务单，默认按编号排序，筛选、受管可见性和详情接口不变。
- 显式加 `view=index` 时，返回完整的 `id/title/createdAt` 索引。主控 SQLite 实现只把这三字段送到 JavaScript，不反序列化描述、验收正文、结果和计划。SQL 的 `json_extract` 仍需读取并检查 payload；没有新增物化列或迁移，不能认为查询成本与正文大小无关。
- 网页编号、Dot 对话里的任务引用和工作区名称共用这一轻量缓存。完整列表缓存尚未失效时可从中提取初始数据。这些功能不会为了编号另外订阅完整列表。`work_order.updated` 向索引缓存只写入三个字段，维持原有的创建时间排序、同名标题取最新和编号规则。完整列表与索引共用失效前缀。断线后单条增量事件不会清除失效标记。清除泄露或重启对账仍会让全部查询失效。
- 旧工具或外部令牌继续使用 `legacyView`。新索引方法必须在这个视图上显式覆盖，不能通过原型继承调用主控投影。当前这个分支复用原有完整实体过滤，因此它保留旧可见性，但仍会反序列化全文；包括原单关联受管记录时的隐藏规则。
- 私网浏览器先按设备当前有效目标的 Dot 和受管修订筛选候选，再运行原有逐单 `inScope/managedBinding`、来源、预算和执行状态检查。机器人菜单和任务选择也先按允许的 Dot 和受管修订筛选。多 Dot 仍由一次 SQL 查询统一按 `updatedAt DESC, id DESC` 排序；没有按 Dot 分别截断或合并分页。
- 私网按任务单查询最近一次成功创建的来源。审计表的部分索引按目标和序号定位，忽略失败及其他操作。对每次同步列表读取，只复用刚从库中读到的根单。涉及的上游单、机器、项目和授权仍按原规则读取。
- 机器人为所有可见候选保留编号、按钮标题、会话标识和整单摘要。每次复核都重新读单、检查授权与来源、核对会话和摘要。页外正文变更、来源或资源撤权仍会使旧卡片失效。点击时再读一次所选任务，按钮不持有整单正文。

主控复杂看板、工作流操作、完整任务列表和私网全部获授权任务仍可能很大。私网与机器人本次减少的是不符合初步授权范围及非受管记录的全文反序列化；设备可见全部八个 Dot 且大部分任务都是受管任务时收益有限。浏览器实际 DOM 渲染、运行中任务的历史查询、卡片全部候选 guard 均不在本次消除范围内。

## 离线复测

在隔离的 Linux 构建副本中，从仓库根目录运行以下命令。

```sh
pnpm --filter @opendots/server exec vitest run src/store/list-reads.test.ts
pnpm --filter @opendots/web exec vitest run src/api/work-order-index.test.ts
node --expose-gc packages/server/scripts/work-order-list-bench.mjs --orders 10000 --rounds 7 --body-bytes 4096 --authorized-dots 2
node --expose-gc packages/server/scripts/work-order-list-bench.mjs --orders 10000 --rounds 7 --body-bytes 4096 --authorized-dots 8
```

同时核对 `console/gateway.test.ts`、`messaging/service.test.ts`、HTTP 读接口、Web 缓存与渲染回归及类型检查。

基准创建独立临时 SQLite 文件，八个 Dot 均分万单，其中三分之二为受管单，每单描述及验收正文各为指定字节数的 ASCII。每单一条创建审计，全部为已完成任务，没有执行器历史。包含时间戳并列和跨 Dot 顺序核对。预热后交替运行原始全量查询和加 SQL 条件的查询。索引基线用完整任务投影，优化用 SQL 字段投影。两种读取复用相同处理器、验权、JSON 编解码和审计索引，均模拟机器人发送前后两次可见性复核。输出每轮耗时、P90、完整实体反序列化次数、响应大小和堆差值，同时提供主控完整接口的单次参考值。

这是源码内的等价查询对照，不是两个 Git 提交或整个旧客户端的比较。主控使用生产 Hono 读处理器的进程内请求；私网经过真实受限路由、配对及 Cookie 设备认证；机器人直接注入已认证事件到生产 `Conversation`，没有启动 Telegram/QQ 传输。没有 TCP、TLS、主控配对中间件、浏览器绘制、真实模型或平台请求。堆差值不是峰值 RSS；同时落盘和生产负载会影响结果，不设机器无关的耗时通过线。脚本在结束后删除自身的临时目录。
