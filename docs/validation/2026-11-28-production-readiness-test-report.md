# 资源工单生产标准补齐验证报告（计划 003）

本报告按单元记录计划 `docs/plans/2026-11-28-001-feat-resource-ticket-production-readiness-plan.md` 的实际运行结果。所有命令都在隔离环境（colima profile `qiyegd`）中经 `scripts/devenv.sh` 执行。结论只来自实际观测，未运行或受限的项目单独写明。输出摘录在 `docs/validation/2026-11-28-production-readiness-logs/`。

## 1. 改动前基线与执行期核实（U1）

基线提交为 `d10204d`：分支 `feat/production-readiness` 从 `feat/resource-ticket-mvp` 的 `ab27242` 拉出，只多了计划文件。运行时间为 2026-11-28 02:29–02:33。各项开始时的 1 分钟负载在 3.1–4.7 之间，没有触发负载等待，也没有重跑。

### 1.1 回归基线

| 检查 | 结果 | 耗时 |
| --- | --- | --- |
| `scripts/devenv.sh test`（后端单测） | 13 个套件、156 个用例全部通过 | 8 秒 |
| `scripts/devenv.sh test:int`（后端集成） | 8 个套件、97 个用例全部通过 | 34 秒 |
| `scripts/devenv.sh acceptance`（API 验收） | 5 个套件、10 个用例全部通过 | 73 秒 |
| `scripts/devenv.sh fe:check` | 类型检查通过；限定范围 lint 0 错误、0 警告；vitest 6 个文件、37 个用例通过；生产构建成功 | 32 秒 |
| 全量 lint 基线比较（计划 002 的 `lint-baseline-check.sh`） | 后端问题文件 12 个（17 个错误），前端 37 个（62 个错误、26 个警告）；都是计划 002 基线的子集，资源工单范围内为 0 | 9 秒 |
| 后端项目自有目录的 lint | `src/modules/resource-ticket`、`src/modules/mock-cloud`、`src/worker*.ts`、`src/migrations/1795*.ts` 与 `test`，共 90 个文件，0 错误、0 警告 | 4 秒 |

这些数字是本计划的回归基线。后续单元的测试数只增不减，全量 lint 的问题文件集合保持为基线的子集。

### 1.2 执行期核实

| 事项 | 结论 | 依据 |
| --- | --- | --- |
| `Job#discard` 的类型 | bull 4.16.5 自带声明 `discard(): Promise<void>`，可直接调用。 | `node_modules/bull/index.d.ts:283` |
| 更新是否刷新 `updated_at` | 会刷新。TypeORM 0.3.22 的 QueryBuilder 更新总会附加 `updated_at = CURRENT_TIMESTAMP`，写入整秒值。直接改值的 SQL 由列定义的 `ON UPDATE CURRENT_TIMESTAMP(6)` 刷新到微秒。值不变的空更新不刷新。U4 每处理一行都写 `last_reconciled_at`，所以被检查过的行会在最小年龄窗口内退出候选集。整秒截断使最小年龄最多提前约 1 秒。 | `UpdateQueryBuilder.js:401`；开发库内回滚事务的读回（`u1-updated-at-readback.log`） |
| 按 CI 的方式只起 mysql 与 redis | mysql 映射到 `127.0.0.1:13307`，redis 映射到 `127.0.0.1:16379`。未设置 `QY_DB_PASSWORD`、`QY_REDIS_PASSWORD` 时，口令取 compose 的默认值。 | `docker-compose.yml` |
| worker 容器内的 `/tmp` | `TMPDIR=/tmp`，没有单独挂载，位于容器可写层内。同一容器重启后文件仍在，所以 U16 要在启动时先删除心跳文件。 | 容器内的 `mount` 与 `df` |
| 令牌注销与 Redis 故障 | 注销时把令牌写入 Redis 键 `token:blacklist:<令牌>`，过期时间为令牌的剩余有效期，并删除库中的签发记录或禁用该用户。全局守卫对白名单以外的每个请求，都先查询这个键。Redis 客户端没有自定义重试与命令超时：Redis 停机时，命令在重连期间排队，约 20 次重试后报错；Redis 被挂起时，命令一直等待回复。两种情况下请求都不会得到 2xx，与 AE13 的断言一致，实测见 U12。 | `auth.service.ts` 的 `clearLoginStatus`、`jwt-auth.guard.ts:77`、`shared/redis/redis.module.ts` |
| Fastify 下的 Nest 中间件 | 可行。中间件结束响应后，`@fastify/middie` 引擎检测到 `res.writableEnded` 就不再继续，守卫与控制器都不执行。全局前缀由 `@nestjs/core` 的 `RouteInfoPathExtractor` 加到中间件路径上，注册 `healthz` 即匹配 `/api/healthz`。KTD12 的首选方案成立，不需要备选方案。 | `@fastify/middie/lib/engine.js`、`@nestjs/core/middleware/route-info-path-extractor.js`（platform-fastify 与 core 11.0.13、fastify 5.2.2、middie 9.0.3） |
| api 启动耗时 | 重启后 2 秒端口可连，5 秒时健康检查首次通过（检查间隔 5 秒，后者有 5 秒粒度）。U10 把启动容忍定为 `start_period: 30s`。 | `u1-baseline-summary.txt` |
| 以项目自有目录作为 lint 输入 | 后端 90 个文件，0 错误、0 警告（见 1.1）。U14 的限定范围 lint 可以按目录设为零容忍。 | 同上 |

### 1.3 依赖漏洞

在 npm 官方源下运行 `pnpm audit --prod` 的结果：

| 包 | 严重 | 高危 | 中危 | 低危 | 公告合计 |
| --- | --- | --- | --- | --- | --- |
| backend | 7 | 119 | 105 | 14 | 213 |
| frontend | 0 | 4 | 4 | 0 | 8 |

严重级别的公告涉及 `handlebars`、`sha.js`、`form-data`、`liquidjs` 与 `@fastify/middie`。高危公告包括 `fastify` 5.2.2（修复版本为 5.12.2）、`@fastify/busboy`、`nodemailer` 与 `systeminformation`；前端是 `xlsx`、`lodash` 与 `defu`。完整清单见 `u1-audit-summary.txt`。

这些依赖都来自上游 `backend/`、`frontend/` 的依赖声明与锁文件，升级要改上游文件，所以按 KTD1 写入上线前置清单（U15）。现在已经有高危与严重漏洞，按 KTD15，U14 为前后端各建一份依赖漏洞基线，只对基线之外的新公告失败。

`@fastify/middie` 有 4 条公告：GHSA-cxrg-g7r8-w69p、GHSA-8p85-9qpw-fwgw、GHSA-72c6-fx6q-fr5w 与 GHSA-v9ww-2j6r-98q6。它们都属于"特制路径让中间件不执行，路由仍然命中处理器"一类，攻击前提是中间件承担鉴权。本计划的探针中间件不承担鉴权：它只直接回复探针响应，从不放行到后续处理器。被绕过时，请求会落到没有对应路由的 404，所以这些公告不构成探针设计的安全缺口。上游也没有用路径作用域的中间件做鉴权。升级 middie 同样属于上游依赖，写入清单。

### 1.4 密钥扫描

用 gitleaks 8.24.3（gitleaks-action v3.0.0 的默认版本）扫描全部分支的 53 个提交，命中 10 处，全部判定为误报：

- **位置**：都在上游 nest-admin 的 subtree 导入提交 `dbc6000` 中的演示库 SQL 转储里，当前树中的路径为 `backend/deploy/sql/nest_admin.sql`，第 711–715 行与第 737–741 行。
- **内容**：`user_access_tokens` 与 `user_refresh_tokens` 两张表的数据，是 2024 年 2 月为上游 1 号用户签发的令牌，库内到期时间为 2024-02 至 2024-03。
- **为何不构成风险**：本项目的 compose、脚本与迁移都不加载这份转储，上游初始化迁移也不写入令牌行；全局守卫只接受写入本库 `user_access_tokens` 的令牌。开发环境的 JWT 密钥在被 Git 忽略的 `backend/.env.development` 中，不在仓库里。

处理方式：U14 在 `.gitleaks.toml` 中按路径放行这份转储，并注明原因。没有发现真实密钥，停止条件 4 不触发。

### 1.5 对后续单元的影响

- U4：被检查过的行会因 `updated_at` 刷新，在最小年龄窗口内退出候选集；测试按这个行为断言。
- U10：采用中间件方案，`start_period` 定为 30 秒。
- U14：建前后端依赖漏洞基线；在 `.gitleaks.toml` 中放行上游演示转储；gitleaks 固定为 8.24.3；限定范围 lint 按项目自有目录零容忍。
- U15：清单补充上游依赖漏洞的升级事项，含 `fastify`、`@fastify/middie`、`handlebars` 等。
- U16：心跳文件在启动时先删除。

## 2. 数据模型迁移与回退往返（U2）

- **改动**：新增两个迁移，两个实体同步新列与索引。
  - `1795824000000-res-ticket-production-readiness`：`res_ticket` 新增 `round_credit`、`expires_at` 与两个索引，`res_ticket_execution` 新增 `requeue_count`、`reconcile_failures`、`last_reconciled_at`。
  - `1795824000001-res-ticket-expires-backfill`：为存量的开通成功工单回填到期时间。
- **`scripts/devenv.sh test:int`**：8 个套件、100 个用例全部通过（基线 97 个）。新增的 3 个用例分别覆盖新列的默认值、回填、项目迁移的回退往返。往返用例回退项目自有的四个迁移后，`res_*` 与 `mock_cloud_*` 表全部消失，上游表的列、索引与外键快照不变；再全部执行后，快照与回退前一致。
- **第一次运行的失败与修正**：第一次运行时，计划 001 的"回退结构性种子"用例失败。它假设种子是最新的迁移，结果回退一次只退掉了本计划的回填迁移。本计划的往返用例因此从错误的起点开始，随之失败；它的 `finally` 已把测试库恢复到最新迁移。修正后，该用例先回退本计划的两个迁移，并加上同样的恢复保护；重跑全部通过。
- **`schema:log`（测试库）**：本项目的表没有差异。唯一一条差异语句针对上游 `sys_dict_item` 的外键，是上游实体与表结构之间的既有差异，与本计划的改动无关。
- **开发库**：`scripts/devenv.sh migrate` 成功执行了两个新迁移。8 张开通成功的工单全部回填了到期时间，且都等于 `finished_at` 加申请天数；其他状态的工单为空。`scripts/devenv.sh build` 后，api 在 6 秒内恢复健康；`demo --reset` 正常。
- **单测与 lint**：`scripts/devenv.sh test` 的 156 个用例通过；项目自有目录的 lint 覆盖 92 个文件，0 错误、0 警告。

## 3. 结构化日志与执行链路日志（U3）

- **改动**：
  - 新增 `observability/res-log.ts`。每条日志是单行 `event=<事件名> k=v ... src=<类名>`：固定字段在前，其余白名单字段按字母序附后，不在白名单里的字段一律丢弃。
  - 执行器、处理器与队列服务的日志都改用它。
  - 执行器在结果事务提交之后输出 `attempt.started`、`attempt.succeeded`、`attempt.failed`、`retry.scheduled`、`round.failed` 与 `round.provisioned`；跳过与放弃分别记为 `attempt.skipped`、`attempt.abandoned`。
  - 处理器新增 `queue.error`、`job.failed` 与 `job.stalled`，只记录错误类别与编号，不记录错误原文。
- **先失败后通过**：执行链路的集成用例在改实现之前先运行，按预期失败（没有任何链路事件）；改完实现后通过。
- **测试**：
  - `scripts/devenv.sh test`：165 个用例通过，新增 9 个格式与白名单单测。
  - `scripts/devenv.sh test:int`：103 个用例通过。新增 3 个，分别覆盖"失败一次后成功"的六个链路事件、三个队列事件处理函数，以及经真实 bull 失败链路触发的 `job.failed`。
  - 项目自有目录的 lint：94 个文件，0 错误。
- **lint 的两处修正**：第一次 lint 报了两个规则问题。一是单测标题需要以小写开头。二是 `@OnQueueError()` 被 `unicorn/throw-new-error` 误判为"未用 `new` 创建错误"，改用等价的 `@OnQueueEvent(BullQueueEvents.ERROR)`。
- **运行栈**：`scripts/devenv.sh build` 后执行 `demo --reset`，再按 `ticketId` 过滤 worker 日志。
  - 开通成功的工单 764 依次出现 `attempt.started`、`attempt.succeeded` 与 `round.provisioned`。
  - 开通失败的工单 765 出现三次尝试，中间有两次 `retry.scheduled`（退避 3000 与 9000 毫秒），最后是 `attempt.failed final=true` 与 `round.failed`。
  - 按执行轮次过滤，还能看到处理器输出的三条 `job.failed`。
  - 摘录见 `u3-worker-log-chain.txt`。

## 4. 加锁顺序与死锁重试（U5）

- **改动**：
  - 新增 `utils/transaction-retry.ts`。`withDeadlockRetry` 遇到 1213、1205 时整笔重试，至多 2 次，随机退避 20–100 毫秒，每次记一条不含数据的 `tx.retry`；`lockTicketRow` 在事务内锁定工单行。
  - `mysql-errors.ts` 增加死锁与锁等待超时的识别。
  - 开通结果事务与对账器的失败收尾，在锁定执行轮次之后、写尝试与事件之前，先锁定工单行。
  - 命令服务的六个写事务与开通结果事务都由 `withDeadlockRetry` 驱动，入队仍在最终提交之后。对账单行事务不重试（KTD9）。
- **加锁顺序的证明**：
  - 新增的集成用例让测试连接先锁住工单行，再放行开通结果。经 `performance_schema` 查到，结果事务等在 `SELECT ... FROM res_ticket ... FOR UPDATE` 上，此时工单的事件数不变。
  - 把执行器临时换回上一个提交（旧加锁顺序）再运行同一用例，用例失败：等待的语句是 `INSERT INTO res_ticket_event`，即插入事件时外键检查去取工单行的共享锁，与静态推断一致。随后恢复新执行器，哈希一致。
- **重试的证明**：
  - 单测注入随机数与等待函数，覆盖"第一次死锁、第二次成功""三次锁等待超时后抛出原错误""其他错误不重试"与退避区间。
  - 命令集成用例让审批事务第一次在业务写入之后、提交之前抛出死锁。重试后只有一条审批记录、一条审批事件、一个执行轮次与一次入队，日志里有一条 `tx.retry op=approve`。
- **表征压力**：同一工单的旧轮次孤儿关闭与当前轮次开通成功并发 20 次，结果全部一致，没有未处理的错误。但按锁的推演，这个场景里对账器只给工单加共享锁，不会升级为排他锁，旧顺序下也不会形成环。所以它只是守住"并发下结果一致"的表征用例，不能证明死锁已被消除；死锁窗口仍只有静态推断与上面的等待观察作为依据。
- **测试**：
  - `scripts/devenv.sh test`：170 个用例通过，新增 5 个。
  - `scripts/devenv.sh test:int`：106 个用例通过，新增 3 个。
  - 项目自有目录的 lint：96 个文件，0 错误。
  - `scripts/devenv.sh build` 后，`scripts/devenv.sh acceptance` 的 10 个用例通过。
  - 崩溃恢复与多副本回归放在 U4 之后一并运行。

## 5. 对账器健壮性（U4），以及 U4 与 U5 的运行栈回归

- **改动**：
  - `queue/redis-timeout.ts` 新增父类 `RedisOpError` 与非超时失败 `RedisOpFailedError`。队列服务里每次 Redis 操作失败都以 `RedisOpError` 抛出，超时与非超时可以区分；`jobState` 也改为受等待上限约束。
  - `mysql-errors.ts` 增加数据库连接类错误的识别。
  - 对账器按错误类型分别处理：
    - Redis 操作错误与数据库连接类错误：结束本次扫描，不计数。
    - 死锁与锁等待超时：跳过该行，不计数。
    - 其余错误：另开短事务把 `reconcile_failures` 加 1；达到上限（默认 5）的轮次退出候选集，并记一次 `reconcile.quarantined`。
  - 候选与补投：
    - 候选增加"失败计数未达上限"条件，按 `last_reconciled_at`（空值优先）、`id` 排序。
    - 每处理完一行，就在同一事务内记录检查时间，成功时清零失败计数。
    - 补投次数在同一事务内加 1。达到上限（默认 5）后，任务仍在队列中就继续等待，否则按 `RECONCILE_REQUEUE_LIMIT` 失败收尾。
    - 每次扫描输出 `reconcile.scan`，并保留最近一次扫描与最近一次成功扫描的统计。
  - 配置新增 `reconcileFailureLimit` 与 `requeueLimit`，默认都是 5，可由环境变量覆盖；时序不变量会校验它们为正整数。
- **先失败后通过**：按执行说明，先写"编号最小的候选恒定抛普通错误，其余候选仍被处理"的用例，在改实现之前运行：整次扫描因这一个错误而失败。改完实现后用例通过。
- **测试**：
  - `scripts/devenv.sh test`：174 个用例通过，新增 4 个配置与 Redis 错误单测。`redis-timeout.spec.ts` 里原来的"上限内失败时原样抛出原错误"用例，改为断言 `RedisOpFailedError`（原错误放在 `cause` 中）。
  - `scripts/devenv.sh test:int`：116 个用例通过，新增 10 个：对账器 9 个，队列 1 个。
  - 项目自有目录的 lint：96 个文件，0 错误。
- **一次调用方式造成的误报**：同时运行对账器与队列两个集成测试文件、但没有加 `--runInBand` 时，有 9 个用例失败。原因是两个文件并行执行时，队列测试在同一个测试队列上注册了必定失败的处理函数，把对账器测试投递的任务消费掉了。按 `test:int` 的方式串行运行，全部通过。几个集成测试文件共用同一个测试队列，若将来改为并行运行会互相干扰，这一点记为观察。
- **运行栈回归**：在 `scripts/devenv.sh build` 之后严格串行运行，各项开始时负载为 3.6–4.8，峰值 6.0，没有重跑。
  - `redis-fault-test all`：stop、pause 与 acl 三类故障注入全部通过。入队失败的工单在 Redis 恢复后由对账器补投并开通，各自只有一台实例。
  - `crash-test`：通过。
  - `multi-worker-test` 第一次失败：开通结果本身正确，20 张工单都已开通。失败原因是实验在 worker 日志里检索"租约仍由其他执行者持有"这句中文来统计租约竞争，而 U3 已把它改成结构化事件 `attempt.skipped reason=lease_held`，检索结果为 0。这是 U3 引入、到这里才暴露的回归，修正提交为 `9779391`。修正实验的匹配规则后重跑通过：对照组 4 个被竞争的轮次共有 12 条跳过记录，其中 6 条来自另一个副本；kill 组 3 轮都通过。

## 6. 配置类错误立即失败且不计轮次（U6）

- **改动**：
  - 分类：`worker/cloud-provider.client.ts` 把 HTTP 400、401、403、422 归为 `PROVIDER_CONFIG`。这类错误不可重试，错误对象带 HTTP 状态码；其余分类不变。
  - 执行服务遇到配置类错误时：
    - 本次尝试直接作为本轮最后一次。
    - 工单置开通失败的同一条更新里 `round_credit + 1`。若工单已不在本轮开通中，这条更新影响 0 行，额度不返还。
    - `EXECUTION_FAILED` 事件详情增加 `countsTowardLimit` 与 `httpStatus`；`attempt.failed`、`round.failed` 日志增加 `httpStatus`。
  - 处理器：遇到最终且不可重试的失败，先 `job.discard()`、输出 `job.discarded`，再抛出。已对照 bull 4.16.5 源码核实：`discard()` 只置位 `_discarded`，`moveToFailed` 以 `attemptsMade < attempts && !_discarded` 决定是否重试。
  - 有效轮次上限 `roundLimitOf(maxRounds, roundCredit)` 统一用于以下判断：
    - 重试资格；
    - 重试的条件更新：`current_round < :maxRounds + round_credit`；
    - 冲突解释；
    - 终态判断。
    - 视图新增 `roundLimit`；`maxRounds` 仍是配置值。
  - 模拟云新增两个模式，都不需要迁移（`mode` 列为 varchar(16)，放得下）：
    - `unauthorized`：401，错误码 `CREDENTIALS_INVALID`；
    - `unprocessable`：422，错误码 `INVALID_PARAMETER`。
  - 前端：
    - 读取轮次上限的五处都改用 `roundLimit`。
    - 失败说明抽成纯函数 `failureDescriptionOf`。
    - 时间线上 `countsTowardLimit=false` 的轮次注明"本轮不计入重试次数"。
  - README 的模拟云模式表与架构说明已同步。
- **先失败后通过**：
  - 分类的表驱动单测（14 个）先于实现：改实现前 13 个失败，只有"2xx 且字段齐全返回实例"一个通过；改实现后 14 个全部通过。
  - 为确认新集成测试确实约束了实现，临时去掉三处实现（额度返还、丢弃 job、重试条件里的 `round_credit`），只运行带"计划 003"字样的用例。6 个新用例全部失败：
    - 4 个在 `round_credit: 1` 上失败；
    - 真实 bull 用例里 job 进入 `delayed` 而不是 `failed`，说明 bull 还会再重试；
    - 命令用例返回 2002：条件更新影响 0 行，冲突解释回落为状态冲突。
  - 随后三个文件按备份还原，SHA-256 与修改前一致。
- **测试**（结果均来自最终工作树，各项开始时负载 4.2–8.7，峰值 8.7，没有重跑）：
  - `scripts/devenv.sh test`：16 个套件、193 个用例通过，新增 19 个：分类 14 个，有效上限的资格、终态与上限函数 5 个。
  - `scripts/devenv.sh test:int`：8 个套件、125 个用例通过，新增 9 个：
    - 执行服务 4 个：两个配置类模式各 1 个，先 503 后 401 一个，调用期间工单移出本轮不返还额度一个；
    - 真实 bull 丢弃 job 1 个；
    - 模拟云 3 个；
    - 带额度重试的命令用例 1 个。
    - 原"mock 返回 401 记为拒绝"的参数化用例改为按配置类错误断言；`fail` 模式用例增加"失败的轮次计入上限"（`round_credit=0`、`countsTowardLimit=true`）的断言。
  - `scripts/devenv.sh acceptance`：先 `build` 重启运行栈，再运行验收。5 个套件、11 个用例通过，新增的 AE1 用例 6.3 秒：
    - 401 时本轮 1 次尝试即失败，`roundLimit` 变为 4；
    - 4 秒后 bull 中的 job 仍是 `failed`、`attemptsMade=1`；
    - 切回 `success` 后第 2 轮开通成功，只有 1 台实例。
    - 运行栈 worker 日志里，工单 908 依次出现 `attempt.failed`、`round.failed`、`job.discarded`、`job.failed`，都带 `httpStatus=401`，摘录见 `2026-11-28-production-readiness-logs/u6-worker-config-chain.txt`。
  - `scripts/devenv.sh fe:check`：
    - typecheck 与限定范围的 lint 为 0 问题；
    - vitest 6 个文件、40 个用例通过，新增 3 个；
    - 构建成功；输出中的 tinymce 插件 ENOENT 提示在 U1 基线里同样存在。
  - 项目自有目录 lint：97 个文件，0 错误 0 警告。
- **一次门禁漏判**：
  - 第一次完整验证时，lint 那一步记为 rc=0，日志里实际有 3 个错误：两个测试标题以大写的 "HTTP" 开头，另有一处导入顺序不对。原因是 U1 的统计脚本只记录现状，总是返回 0。
  - 修正后新增门禁脚本 `lint-gate.sh`，要求汇总行为 `ERRORS=0 WARNINGS=0`，后续单元一律用它。随后在最终工作树上重跑了单测、集成与 lint。
  - 验收与 fe:check 没有重跑，因为这次修正只改了测试标题与导入顺序，不涉及运行代码。
- **与计划的差异与观察**：
  - 计划列出的 `domain/ticket-status.ts` 无需改动：该文件里没有云厂商错误码的文案，前端也直接显示错误码。
  - 种子迁移里 `res_mock_cloud_mode` 参数的备注仍只列出最初的四个模式。历史迁移不修改，模式清单以 README 为准。
  - 丢弃 job 按计划只用于最终且不可重试的失败。可重试错误到达本轮上限、而 bull 仍有剩余次数时（例如对账器补投的 job），bull 还会再处理一次并按重复消息跳过。这是既有行为，本单元未改。
  - 计划测试清单之外补了以下用例，都只验证本单元的行为：验收 AE1、带额度重试的命令用例、工单移出本轮不返还额度、配置类模式下幂等优先，以及前端时间线注记。

## 7. 复制再申请与管理员重置轮次（U7）

- **改动**：
  - 资格：
    - 复制再申请（COPY）在驳回、撤回之外，也对"开通失败且有效轮次已用尽"的工单开放。
    - 新动作 `RESET_ROUNDS` 只放行管理员：主管、申请人、审计员调用返回 2004；工单必须开通失败且有效轮次已用尽，否则返回 2002。
  - 状态机新增 `RESET_ROUNDS`，从开通失败到开通失败；条件更新里的状态条件与迁移表同源。
  - 命令 `resetRounds`：
    - 先以行锁读出重置前的值，再做条件更新：状态为开通失败、`version = ?`、`current_round >= maxRounds + round_credit`，设置 `round_credit = current_round`、版本加 1。
    - 影响 0 行时沿用现有冲突解释，返回 2001、2002 或 2003。
    - 写 `ROUNDS_RESET` 事件，内容包括原因、版本，以及重置前后的 `currentRound` 与 `roundCredit`。
    - 不入队，重置后由有权限的人发起重试。
  - 路由 `POST /api/res/tickets/:id/reset-rounds`，权限码复用 `res:ticket:retry`；请求体 `ResetRoundsDto` 含版本与原因，原因去除首尾空白后为 2–500 字。
  - `event_type` 为 varchar(32)，不需要迁移；没有新增错误码，也没有改动上游文件。
  - 前端：
    - 新动作出现在追踪页与详情页。
    - 原因输入框带可见标签"重置原因"，校验提示沿用驳回表单的写法。
    - 请求期间工单的按钮禁用：与 `guarded` 共用新抽出的 `trackPending`；弹窗确认按钮带加载态。成功后刷新，并提示"可再发起 N 轮"。
    - 失败说明按当前用户可用的操作给出：管理员提示"重置轮次"，申请人提示"复制再申请"，其他人只说明已用尽；还能重试但没有重试入口的用户（如审计员）不提示点击按钮。
    - 时间线给出重置原因与额度变化。
    - 为便于单测，按钮权限映射 `ACTION_PERMS` 移到纯模块 `constants.ts`。
  - README 与架构说明已同步：管理员能力、轮次用尽后的出口、新路由、终态判定与动作资格。
- **先失败后通过**：临时去掉重置语句里的版本条件，并撤回 COPY 的放宽，相关用例失败 4 个：
  - 带旧版本的重置返回 0（成功），预期是 2003；
  - 申请人的可用操作里没有 COPY；
  - 领域单测的 2 个复制用例失败。
  - 随后两个文件按备份还原，SHA-256 与修改前一致。
- **测试**（同一棵工作树，各项开始时负载 2.8–3.7，E2E 期间峰值 11.1，没有重跑）：
  - `scripts/devenv.sh test`：16 个套件、196 个用例通过，新增 3 个：复制资格、重置资格、状态机。原"轮次用尽后申请人没有操作"的断言改为期望出现 COPY，这正是本单元要改的行为。
  - `scripts/devenv.sh test:int`：8 个套件、129 个用例通过，新增 4 个：
    - 重置后重试：新轮次为第 4 轮，不撞唯一键，不入队；
    - 拒绝码 2004、2002、2003、2001，工单均不变；
    - 参数校验；
    - 并发重置：先用另一连接锁住工单行，让两个请求都通过资格预检、再一起阻塞在加锁读取上，结果确定为一个成功、一个 2003，只留下一条事件。
  - `scripts/devenv.sh acceptance`：先 `build` 重启运行栈，再运行验收。5 个套件、11 个用例通过。AE7 用例在耗尽 3 轮之后接着验证：
    - 申请人的可用操作只剩 COPY，管理员只有 `RESET_ROUNDS`，主管调用返回 2004；
    - 管理员重置后 `roundLimit` 为 6，没有新轮次；
    - 切回 `success` 后申请人重试，第 4 轮开通成功，只有 1 台实例。
    - 整条用例 38.1 秒。
  - `scripts/devenv.sh fe:check`：typecheck 与 lint 为 0 问题；vitest 6 个文件、43 个用例通过，新增 3 个；构建成功。
  - `scripts/devenv.sh e2e`（chromium 全量）：12 个用例通过，用时 3.3 分钟，新增 U7 用例：
    - 申请人在轮次用尽的详情页看到"复制再申请"的提示，复制时用途说明预填，提交出一张新工单；
    - 管理员看到"重置轮次"的提示，空原因提交时显示"请填写重置原因"，填写后重置，随后出现"重试开通"，时间线带原因。
    - 截图在 `2026-11-28-production-readiness-e2e/`，逐条结果见 `2026-11-28-production-readiness-logs/u7-e2e-acceptance-summary.txt`。
  - 项目自有目录 lint 门禁：98 个文件，0 错误 0 警告。
- **E2E 暴露的环境问题与修正**：
  - 第一次单独运行 U7 的 E2E 时，管理员页面仍显示申请人的提示。排查发现 web 容器里的 vite 返回的 `constants.ts` 仍是 U6 之前的版本，而容器内磁盘上的源码是新的，近 2 小时的 vite 日志里也没有任何热更新记录。原因是 colima 的挂载目录不把宿主机的文件变更通知传进容器，vite 一直使用启动时的模块缓存。
  - 修正（提交 `e7dcca8`）：`e2e_prepare` 每次先重启 web。重启后 vite 返回的模块与磁盘一致，该用例随即通过。
  - 这也意味着 U6 的前端改动此前没有在浏览器里跑过；本单元的 E2E 全量覆盖了 U6 与 U7 的前端。
  - 开发者在隔离环境里改前端后同样需要重启 web 才能看到效果，这一点记为观察。
- **证据目录的一次误写**：
  - E2E 默认把截图写到计划 002 的证据目录 `2026-11-27-e2e/`，这次全量运行覆盖了 13 张已入库的历史截图，并多生成了 4 张。
  - 已用 Git 恢复这 13 张，把 U7 的两张移到计划 003 的证据目录，删除另外两张。后续单元运行 E2E 时用 `E2E_EVIDENCE_DIR` 把截图写到运行目录。
- **与计划的差异**：
  - 计划写的是"两个管理员同时重置"，测试库只有一个管理员账号，用同一账号的两个并发请求模拟。
  - 如果不强制两个请求交错，晚于胜者提交才做资格预检的一方会得到 2002（已不再用尽），而不是 2003；两者都提示刷新。测试用行锁固定了交错，使结果稳定为 2003。
  - 计划在 `domain/ticket-status.ts` 下列了 `RESET_ROUNDS`：动作枚举实际定义在 `allowed-actions.ts`，`ticket-status.ts` 只增加了 `ROUNDS_RESET` 事件与标签。
  - 计划文件清单外改了两处，都是为了沿用现有写法或便于单测：重置原因的表单定义放在 `ticket-form-schemas.ts`，`ACTION_PERMS` 移到 `constants.ts`。

## 8. 到期时间与临近到期提示（U8）

- **改动**：
  - 执行服务：开通成功的工单更新里写入 `finished_at = NOW(3)` 与 `expires_at = DATE_ADD(NOW(3), INTERVAL duration_days DAY)`，两者都取数据库时钟，差值恰好是申请天数；失败路径不变。轮次与尝试的完成时间仍取应用时钟，KTD6 只约定了工单的这两个时间。
  - 视图新增 `expiresAt`。`/meta` 新增 `expiryWarningDays`，来自配置 `RES_EXPIRY_WARNING_DAYS`（缺省 3），读取时与时序不变量里都校验为正整数。导出在末尾追加"到期时间"列。
  - 前端：
    - 纯函数 `expiryOf`：只依赖时间戳之差，剩余天数向上取整；剩余不超过阈值为"即将到期"，到期时刻及之后为"已到期"。`expiryText` 与 `EXPIRY_TAG_META` 放在 `constants.ts`。
    - 共享列工厂 `ticketColumns` 新增"到期"列，只对已开通的工单显示：即将到期为橙色标签加剩余天数，已到期为红色标签，其余只显示"剩余 N 天"；单元格不换行，悬停显示具体到期时间。
    - 阈值由页面把 `meta.expiryWarningDays` 以取值函数传入，元数据加载后单元格随之重新渲染；审批队列都是待审批工单，不显示这一列。
    - 详情页的实例信息里显示"到期时间（剩余 N 天）"。
  - README 的配置表补上了 `RES_EXPIRY_WARNING_DAYS`，以及 U4 新增的两个对账上限；功能描述与接口表、架构说明里的 `/meta` 与导出列也已同步。
- **先失败后通过**：临时把工单的完成时间改回应用时钟，"应用时钟比数据库快 10 分钟"的两个用例失败，到期与完成时间的差值比申请天数少约 600 秒。随后文件按备份还原，SHA-256 一致。
- **测试**（第二次完整运行，各项开始时负载 2.8–3.9，E2E 期间峰值 10.6，没有重跑）：
  - `scripts/devenv.sh test`：16 个套件、198 个用例通过，新增 2 个配置用例。
  - `scripts/devenv.sh test:int`：8 个套件、133 个用例通过，新增 4 个：
    - 执行服务 3 个：申请 2 天与 30 天，在应用时钟偏快 10 分钟时差值仍恰好等于申请天数；`fail` 模式中途与最终失败都不写到期时间。
    - 导出 1 个：逐一断言 20 个列头的原文与顺序，只有已开通的行有到期时间。
    - 另在两个"租约丢失、放弃写入"的既有用例里补了 `expires_at` 仍为空的断言。
  - `scripts/devenv.sh acceptance`：5 个套件、11 个用例通过。全链路用例补了 `/meta` 返回 `expiryWarningDays: 3`，以及开通后 `expiresAt − finishedAt = 7 天`。
  - `scripts/devenv.sh fe:check`：typecheck 与 lint 为 0 问题；vitest 6 个文件、45 个用例通过，新增 2 个：剩余 7 天、恰好 3 天、3 天加 1 毫秒、1 毫秒、0、负值、空值，以及同一时刻的 UTC 与东八区写法、进程时区为 UTC 或 Asia/Shanghai 时结果一致。
  - `scripts/devenv.sh e2e`（chromium 全量）：13 个用例通过，新增 U8 用例：
    - 申请 2 天的工单在"我的申请"里显示"即将到期"标签与"剩余 2 天"；
    - 申请 30 天的只显示"剩余 30 天"、没有标签；
    - 悬停显示到期时间；
    - 详情页显示"时间（剩余 30 天）"。
    - 截图在 `2026-11-28-production-readiness-e2e/`，逐条结果见 `2026-11-28-production-readiness-logs/u8-e2e-summary.txt`。
  - 项目自有目录 lint 门禁：98 个文件，0 错误 0 警告。
- **第一次完整运行的两项失败与修正**：
  - lint 门禁报了 18 个错误，都是导出测试里列头数组一行写了多项，违反 `antfu/consistent-list-newline`；改为一行一项。
  - U8 的 E2E 失败：详情页模板里的换行在文字末尾留下一个空格，渲染为"…（剩余 30 天） "。改为由计算属性生成整段文字，避免模板空白混进界面。
  - 随后整套验证在同一棵工作树上重跑，全部通过。
  - 之后从截图发现"即将到期 剩余 2 天"在 160 像素宽的列里折成两行，于是把单元格设为不换行、列宽调到 180，只重跑了 fe:check（45 个通过）与 E2E 全量（13 个通过，峰值负载 5.8）。这次只改前端样式，后端测试与 API 验收的结果沿用。
- **与计划的差异**：
  - 计划列出的 `domain/csv.ts` 与 `domain/csv.spec.ts` 无需改动：列头与行在导出服务里组装，CSV 转义函数不变。改为在导出集成测试里逐一断言列头原文。
  - 计划文件清单外改了三个列表页（`my`、`track`、`approval`），用来传入阈值、在审批队列关闭这一列。
  - 详情页只显示到期时间与剩余天数，不需要阈值，按缺省值计算。
  - 计划里"`/meta` 返回 `expiryWarningDays=3`"由 API 验收的全链路用例覆盖，仓库里没有直接测控制器的集成测试。

## 9. 审批队列按等待时长排序（U9）

- **改动**：
  - 查询服务的分页函数接受排序方式。审批队列在看待审批（缺省）时按 `submitted_at ASC, id ASC` 排序，等得最久的在前，同一时间按编号；筛选其他状态时，以及"我的申请"与追踪列表，仍按 `id DESC`。排序键唯一，翻页不重复不遗漏。
  - 审批页新增"已等待"列，只对待审批的行显示。纯函数 `waitingDurationText` 的规则：不足 1 分钟、按分钟、按小时，满 1 天后显示天数与余下的小时；小于 0（客户端时钟偏慢）按 0 处理。排序完全由服务端决定，前端不在当前页内重排。
  - README 的主流程说明与架构说明的接口表已同步。
- **先失败后通过**：临时让审批队列也按编号倒序，排序用例失败；随后文件按备份还原，SHA-256 一致。
- **索引表征**（只记录，不作断言）：在隔离环境的开发库上执行 `EXPLAIN`。当时库里共 223 行工单、34 张待审批，查询走新增的复合索引 `idx_res_ticket_dept_status_submitted`：类型为 `ref`，在部门与状态上做索引查找，预计 25 行；`Extra` 只有 `Using where`，没有 filesort，申请人不等于本人的条件在索引查找之后过滤。MySQL 8.4.13，原文见 `2026-11-28-production-readiness-logs/u9-explain-approval.txt`。
- **测试**（第二次完整运行，各项开始时负载 2.5–3.7，E2E 期间峰值 9.6，没有重跑）：
  - `scripts/devenv.sh test`：16 个套件、198 个用例通过。
  - `scripts/devenv.sh test:int`：8 个套件、135 个用例通过，新增 2 个：
    - 25 张同部门待审批单，提交时间只有 5 个取值，按 `pageSize=10` 翻 3 页，无重复无遗漏，整体按提交时间升序、同一时间按编号升序；
    - 回归："我的申请"、主管与审计员的追踪列表仍按编号倒序，审批列表筛选"已开通"时也按编号倒序。
  - `scripts/devenv.sh acceptance`：5 个套件、11 个用例通过。
  - `scripts/devenv.sh fe:check`：typecheck 与 lint 为 0 问题；vitest 6 个文件、46 个用例通过，新增 1 个，覆盖 0、59 秒、59 分钟、1 小时、25 小时、48 小时、负值与非法时间。
  - `scripts/devenv.sh e2e`（chromium 全量）：14 个用例通过，新增 U9 用例：
    - 用 `a_emp2` 先后提交 A、B，主管在审批队列按申请人筛选后，A 排在 B 之前，两行都显示已等待时长；
    - 用例结束时撤回这两张，不在运行栈里留下待审批单。
    - 截图在 `2026-11-28-production-readiness-e2e/`，逐条结果见 `2026-11-28-production-readiness-logs/u9-e2e-summary.txt`。
  - 项目自有目录 lint 门禁：98 个文件，0 错误 0 警告。
- **排序变更对既有 E2E 的影响与调整**：
  - 第一次完整运行时，AE13 与计划 002 的 AE5 两个既有用例失败。它们都假设刚提交的单出现在审批队列第一页，而运行栈里积累了 20 多张以前留下的待审批单，新单按等待时长排到了后面几页。这是本单元改变的行为本身，不是缺陷。
  - 调整：新增辅助函数，经接口读出整个队列的顺序（与界面一致），算出工单所在页，再用分页的"跳至"打开那一页。
  - AE1（主管看不到他部门工单）原来只在第一页确认看不到 B 部门的新单。排序改变后，被错误放进队列的新单会排在最后一页，第一页的检查形同虚设。改为先经接口确认整个队列都没有它，再打开最后一页做界面检查。
  - 先单独运行这 4 个用例，全部通过；再在同一棵工作树上重跑整套验证，全部通过。
- **与计划的差异**：
  - 已等待时长满 1 天后同时显示余下的小时，例如"1 天 1 小时"，比只显示天数更利于主管判断先后。
  - 调整了 3 个既有 E2E 用例，原因见上，计划的文件清单里没有列出。

## 10. api 存活与就绪检查（U10）

- **改动**：
  - 新增 `ops/probe.service.ts`、`ops/probe.middleware.ts` 与 `ops/probe.module.ts`，由 `ResourceTicketModule` 导入 `ProbeModule`。
  - `GET /api/healthz` 只表示进程能处理请求，不检查依赖。
  - `GET /api/readyz` 并行检查 MySQL（`SELECT 1`）与 Redis（`PING`），各 2 秒上限；全部正常返回 200，否则 503。响应只有 `status` 与各依赖的 `up`/`down`。
  - 同一时刻至多一次在途检查，并发请求共用结果；不缓存结果。依赖状态变化时记 `probe.dependency_down` / `probe.dependency_up`，只含错误类别。
  - 两条路径由中间件直接答复、不调用后续处理，因此不进入路由，也不经过全局鉴权守卫、限流、拦截器与异常过滤器。
  - compose 中 api 的健康检查改为请求 `/api/readyz` 并判断 200：`interval` 5 秒、`timeout` 3 秒、`retries` 从 30 改为 3、新增 `start_period` 60 秒。
  - 核对了 `scripts/devenv.sh` 与 compose：没有任何地方等待 api 健康，web 只按启动依赖 api，故障实验在复位之后只等 Redis 恢复。所以 api 健康检查改为看依赖后，不会卡住任何流程。
  - README 的"验证安装"与架构说明（新增 9a 节）已同步。
- **方案核实**：中间件方案在 Fastify 加全局前缀下成立。集成测试经真实 HTTP 服务访问 `/api/healthz` 与 `/api/readyz` 均得到中间件的答复，不需要 KTD12 的备选方案（经 `HttpAdapterHost` 注册 Fastify 路由）。
- **先失败后通过**：
  - 临时去掉在途合并，"同时 10 个检查只查一次依赖"的单测失败；
  - 临时清空中间件注册，3 个集成用例全部失败（路径没有答复）。
  - 随后两个文件按备份还原，SHA-256 一致。
- **测试**（各项开始时负载 2.3–3.8，没有重跑）：
  - `scripts/devenv.sh test`：17 个套件、201 个用例通过。新增探针服务单测 3 个：并发合并且完成后重新检查、不答复时 2 秒判为 down、只在状态变化时记日志且日志与结果不含错误原文。
  - `scripts/devenv.sh test:int`：9 个套件、138 个用例通过，新增 `probe.int-spec.ts` 3 个。测试应用复刻全局前缀、全局守卫（用计数守卫代替上游鉴权守卫）、限流守卫与上游响应包装拦截器：
    - 对照路由会被包装、受限流（第 2 次返回 429）并计入守卫；探针连续 5 次都是 200，守卫调用 0 次，响应没有被包装。
    - Redis 指向无服务端口时，`/api/readyz` 0.2 秒返回 503、`redis=down`，响应里没有地址与 `ECONNREFUSED`，`/api/healthz` 仍为 200。
    - 数据库不答复时约 2.0 秒返回 503、`mysql=down`。
  - 项目自有目录 lint 门禁：103 个文件，0 错误 0 警告。
  - `scripts/devenv.sh build` 与 `up` 之后，API 验收 5 个套件、11 个用例通过（回归）。
  - 运行栈：api 按新的健康检查配置重建后约 6 秒即为 healthy；从宿主机请求 `/api/healthz` 与 `/api/readyz` 都返回 200，就绪响应为 `{"status":"ok","checks":{"mysql":"up","redis":"up"}}`。记录见 `2026-11-28-production-readiness-logs/u10-stack-health.txt`。
  - Redis 真实故障下的表现由 U12 的 `health` 模式验证。
  - 本单元没有改前端，未运行 fe:check 与 E2E。
- **一次脚本错误**：第一次运行时，栈健康脚本把 `$status` 后紧跟的全角逗号当成变量名的一部分，在 `set -u` 下报错退出，与被测对象无关。改为 `${status}` 后强制重建 api 重测，结果如上。
- **与计划的差异**：
  - 中间件注册放在新增的 `ProbeModule` 里，由 `ResourceTicketModule` 导入，而不是直接在 `ResourceTicketModule` 实现 `configure`。这样集成测试只需装配探针与依赖，不必拉起依赖 bull 与配置模块的整个工单模块。
  - 两条路径各用一个中间件类，避免在中间件里解析路径：middie 挂载中间件时会改写 `req.url`。

## 11. worker 健康状态、启动与关闭兜底（U16）

- **改动**：
  - 心跳服务：
    - 启动时先删除遗留的心跳文件；
    - 每次写 Redis 受等待上限约束，定时心跳在上一次未完成时跳过本次；
    - 逐条检查 `exec()` 的结果（ioredis 的 MULTI 在单条命令出错时不会拒绝），全部无错，或事务未被中止，才算写成功；
    - 写成功后才刷新 `/tmp/res-worker-heartbeat`，写文件失败只记日志；
    - 关闭时删除文件与在线键；
    - 日志改为结构化事件 `heartbeat.started/skipped/failed/file_failed`。
  - 新增 `worker/worker-bootstrap.ts`：
    - `startWorker` 让"创建应用上下文（含首次心跳）到队列就绪"必须在 `RES_WORKER_STARTUP_TIMEOUT_MS`（缺省 60 秒）内完成，超时或抛错都记录 `worker.startup_timeout` / `worker.startup_failed` 后以 1 退出；超时之后才完成的启动结果被忽略。
    - `installProcessHandlers` 让未处理的拒绝与未捕获异常记录结构化日志后以 1 退出。
    - 启动阶段的日志直接写标准错误：应用日志器接管之前，Nest 会缓存日志。
    - `worker.ts` 改为调用这两个函数。
  - 对账器新增 `beforeApplicationShutdown`，在数据库与队列连接关闭之前执行：清除定时器、不再启动新扫描，等进行中的扫描结束，最多 10 秒；结果记为 `reconcile.stopped`，状态为 `idle`、`scan_finished` 或 `scan_abandoned`。
  - compose：
    - worker 新增健康检查，心跳文件 30 秒内被更新过才算健康：`interval` 5 秒、`timeout` 3 秒、`retries` 2、`start_period` 60 秒；
    - 新增 `stop_grace_period: 30s`。
  - 配置新增 `heartbeatFile`、`workerStartupTimeoutMs`、`reconcileShutdownWaitMs`。
  - README 配置表与架构说明第 10 节已同步。
- **顺带修正**：
  - `errorClassOf` 原来用 `instanceof Error` 判断，Node 内置模块（如 fs）在 Jest 沙箱里抛出的错误不是当前上下文 `Error` 的实例，会被记成 `object`。
  - 改为按 `name` 字段识别，并补了一个用 `vm.runInNewContext` 构造跨上下文错误的单测。
  - 生产环境里不会出现跨上下文的情况，这一改动只是让识别更稳妥，并让测试有意义。
- **先失败后通过**：临时去掉四处实现，相关用例共失败 6 个：
  - 心跳逐条检查 `exec()` 结果、跳过未完成的心跳：心跳单测 2 个失败；
  - 启动超时计时器（改为 1000 倍时长）：启动单测 2 个失败；
  - 对账器关闭时的等待：集成用例 2 个失败。
  - 随后三个文件按备份还原，SHA-256 一致。
- **测试**（各项开始时负载 2.3–4.3，没有重跑）：
  - `scripts/devenv.sh test`：19 个套件、212 个用例通过，新增 11 个：
    - 心跳 6 个：启动删遗留文件并在成功后重写、首次心跳失败时启动抛错且不写文件、`exec` 结果含错或事务中止时不刷新文件、Redis 不答复时等待上限后失败且期间的定时心跳被跳过、写文件失败只记日志、关闭时删除文件与在线键；
    - 启动兜底 5 个：创建上下文不完成时超时退出、队列不就绪时超时退出且忽略迟到的结果、正常就绪不退出、启动抛错退出、两种进程级异常都记录并退出。
  - `scripts/devenv.sh test:int`：9 个套件、141 个用例通过，新增对账器关闭 3 个：
    - 扫描完成后关闭钩子才返回，定时器已清除，之后不再扫描；
    - 扫描超过上限时按时返回并记 `scan_abandoned`；
    - 空闲时立即返回。
  - 项目自有目录 lint 门禁：106 个文件，0 错误 0 警告。第一次运行报了 2 个错误，一个是测试里一行写了两条语句，一个是测试标题以大写字母开头；修正后重跑门禁与这两个单测文件（11 个用例）都通过。
  - `scripts/devenv.sh build` 与 `up` 之后：
    - worker 按新配置重建，约 6 秒为 healthy，心跳文件 1 秒前刚刷新，`StopTimeout` 为 30 秒；
    - API 验收 5 个套件、11 个用例通过；
    - 回归跑了 `crash-test`、`multi-worker-test`（对照组 1 轮、kill 组 3 轮）与 `redis-fault-test all`，全部通过；
    - 三个实验跑完后 worker 仍为 healthy，心跳文件 2 秒前刚刷新。
    - 记录见 `2026-11-28-production-readiness-logs/u16-worker-health.txt`。
  - SIGTERM 下的关闭顺序，以及心跳停止后转为 unhealthy 的运行栈证据，由 U12 提供。
- **与计划的差异**：
  - 首次心跳失败时启动直接失败（以 1 退出、交给重启策略），而不是带着失败的心跳继续运行。理由：首次心跳是计划 KTD13 所说的启动的一部分，Redis 不可用时队列也无法就绪。
  - 启动失败与进程级异常的日志包含 `errorMessage`（截断到 200 字）。启动失败多为配置或依赖问题，只有错误类别不足以定位。

## 12. worker 快照与运维概览（U11）

- **改动**：
  - worker 快照：每次心跳在同一个 MULTI 里写入 `res:worker:snapshot:<WORKER_ID>`（JSON，过期时间与心跳相同），内容为：
    - 队列深度：新增 `ProvisionQueueService.jobCounts()`，经 Redis 等待上限读取 bull `getJobCounts`；
    - 对账器最近一次与最近一次成功扫描的统计。
    - 读取队列计数失败时快照的队列部分为 null，记 `heartbeat.queue_counts_failed`，心跳照常。
    - 关闭时同时删除快照键。
  - `WorkerStatusService.overview()` 在等待上限内一并读取在线状态与各快照；`/meta` 仍走原来的 `status()`，口径不变。
  - 新增 `GET /api/res/ops/summary`，由 `ops/ops.controller.ts` 与 `ops/ops-summary.service.ts` 实现，挂在已注册的 `ResourceTicketModule` 内：
    - 控制器复用权限码 `res:ticket:track`；服务层只放行数据范围为全部的角色，其余返回 2004。
    - 数据库部分（时长按数据库时钟）：各状态工单数、待审批数与最久等待秒数、各活动状态的轮次数与其中最久一轮的秒数、近 15 分钟失败的轮次数、被暂停对账的轮次（总数加最多 20 条编号）、即将到期与已到期数。
    - Redis 部分：在线 worker 数、最近心跳时间、队列深度（各快照取最大值）、最近一次成功对账时间与各快照。Redis 部分失败或超时时为 null、`redisAvailable=false`，并记 `ops.redis_part_failed`。
    - 只返回计数、时长与编号。
  - README 接口表与架构说明（接口清单、第 10 节）已同步。
- **先失败后通过**：
  - 临时去掉写快照的那条 SET：心跳单测 2 个与快照集成用例失败；
  - 临时去掉服务层的数据范围检查：权限用例失败。
  - 随后两个文件按备份还原，SHA-256 一致。
- **测试**（各项开始时负载 2.3–3.7，没有重跑）：
  - `scripts/devenv.sh test`：19 个套件、214 个用例通过，新增心跳快照 2 个：快照与心跳同一个 MULTI、过期时间相同；队列计数失败时快照照写且队列部分为 null。
  - `scripts/devenv.sh test:int`：10 个套件、145 个用例通过，新增 `ops-summary.int-spec.ts` 4 个：
    - covers AE10：造了各状态工单、三种活动轮次、一条被暂停对账的轮次、近期与较早的失败轮次、2 天后到期与已到期的工单，计数与时长都对（时长容差 60 秒）；响应里没有申请人、用途说明与错误原文。
    - 权限：审计员与管理员可用，主管与员工 2004。
    - 快照：真实的心跳服务写入后，概览读到在线数、队列深度与最近成功对账时间；`/meta` 的 `status()` 仍只按心跳键计数。
    - Redis 部分失败：数据库部分照常，`redisAvailable=false`，日志记了错误类别。
  - `scripts/devenv.sh build` 后的 API 验收：6 个套件、12 个用例通过。新增 `ops-summary.acc-spec.ts`，在带真实鉴权守卫的运行栈上验证：
    - 管理员与审计员 200，响应顶层只有 7 个约定字段，带至少一个在线 worker 的快照与队列深度；
    - 主管 2004；员工被权限码拦截，返回 1102。
  - 运行栈摘录：以管理员调用一次，worker 标识替换为占位符，原文见 `2026-11-28-production-readiness-logs/u11-ops-summary-excerpt.json`。当时运行栈库里有 60 张待审批（最久约 2.8 小时，多为测试留下）、312 张已开通、近 15 分钟 7 个失败轮次、5 张即将到期；1 个在线 worker，最近一次成功对账在 5 秒前。
    - 队列深度里 `failed: 165`，是 bull 按 `removeOnFail: 500` 保留的历史失败 job，多来自测试中的失败模式，不代表积压。
  - 项目自有目录 lint 门禁：111 个文件，0 错误 0 警告。第一次运行报了 2 个导入顺序错误，修正后重跑门禁、单测与集成测试全量（145 个），都通过。
- **与计划的差异**：
  - 计划文件清单外新增了 `ops/worker-snapshot.ts`（快照类型，worker 与 api 共用），并修改了 `queue/provision-queue.service.ts`（新增 `jobCounts`），沿用队列服务统一施加 Redis 等待上限的做法。
  - "员工被权限码拦截"由 API 验收在运行栈上验证。集成测试的测试模块不含上游 RBAC 守卫，在服务层员工同样得到 2004。

## 13. SIGTERM、健康状态与注销令牌实验（U12）

- **改动**：
  - 新增 `backend/test/acceptance/sigterm-phases.ts` 与 `scripts/devenv.sh sigterm-test [graceful|forced|all|reset]`：
    - 宿主机负责发信号、停止与启动 worker，dev 容器内的阶段脚本负责业务操作与断言；
    - 实验前关闭 worker 的自动重启，退出时（含失败与中断）由 trap 恢复重启策略、拉起 worker，并复位模拟云模式与开通队列；
    - `reset` 用于脚本被强杀后的收尾。
  - `redis-fault-test` 的 stop 与 pause 两轮：注入前注销一个 `a_emp2` 的令牌，并在 Redis 正常时确认它已被拒绝；故障期间再用它请求工单列表，断言拿不到成功响应。用 `a_emp2` 是因为未开启多端登录时，注销会让该用户的其他会话一并失效。
  - 新增 `redis-fault-test health`：挂起 Redis 60 秒，从宿主机每秒观察 `/api/readyz` 与两个容器的健康状态，恢复后再观察；前后核对 api 与 worker 没有重启。这一模式不在 `all` 中。
  - README 命令行说明与 `devenv.sh` 帮助文字已同步。本单元没有改运行时代码。
- **运行结果**（串行运行，开始时负载 3.1–4.1，峰值 5.0，没有重跑；摘录见 `2026-11-28-production-readiness-logs/u12-experiments.txt`）：
  - covers AE11，场景一（graceful）：
    - timeout 模式下第 1 次尝试进行中时 `docker kill -s TERM`，worker 4.9 秒后退出，退出码 143；
    - 在线心跳键已删除；worker 日志依次出现 `reconcile.stopped state=idle`，以及进行中那次尝试在宽限期内结束时的 `attempt.failed errorCode=PROVIDER_TIMEOUT` 与 `retry.scheduled`；
    - 重新拉起后第 2 次尝试拿到同一台实例；全程没有被中断的尝试，模拟云实例 1 台（`TIMEOUT_CREATED > EXISTING`）。
  - covers AE11，场景二（forced）：
    - `docker stop -t 1` 后 1.2 秒被强杀，退出码 137；
    - 重新拉起后第 1 次尝试被标为 `INTERRUPTED`（`WORKER_INTERRUPTED`），第 2 次成功，实例 1 台；
    - 从重启到观察到已开通 15.5 秒，主要是等租约过期（单次观测）。
  - covers AE13：已注销的令牌在 Redis 正常时返回 1101（登录无效）；stop 与 pause 故障期间都在 15 秒客户端超时内没有拿到成功响应。stop、pause、acl 三轮的其余断言照常通过。
  - covers AE9，health：
    - 挂起后首次 `/api/readyz` 用时 2.03 秒返回 503；
    - api 在 21.2 秒、worker 在 35.1 秒显示 unhealthy；判定上限分别为约 30 秒（按 35 秒判）与 50 秒；
    - 恢复后 `/api/readyz` 30 毫秒返回 200，api 1.1 秒、worker 5.3 秒转回 healthy；
    - 期间 api 与 worker 都没有重启。
  - 结束后 `scripts/devenv.sh ps` 显示环境已复位：worker 恢复运行与重启策略，模拟云模式为 success，开通队列未暂停。
  - 同时跑了项目自有目录 lint 门禁（112 个文件，0 问题）与后端单测（214 个通过）。
- **与计划的差异**：计划写的是场景一 worker"以 0 退出"，实际退出码是 143。
  - 原因：Nest 11.0.13 的 `enableShutdownHooks` 执行完各模块的关闭钩子后，会对自身重发同一个信号（`nest-application-context.js` 中的 `process.kill(process.pid, signal)`），进程因 SIGTERM 结束，tini 下退出码为 128+15。
  - 改为断言：30 秒内结束、退出码 143 而不是 137（说明没有被强杀）、关闭日志与心跳键删除这两项可观察的结果都在。
  - 不为凑 0 而改写 Nest 的信号处理。
- **提交前检查拦下的一处写法**：仓库的提交前钩子检查出 `devenv.sh` 新增的一行日志里，`$a` 后面紧跟全角逗号，与 U10 栈健康脚本的问题同类。这一行只在等待健康超时时执行，本次实验没有走到；改为 `${a}` 后通过 `bash -n`，实验结果不受影响。
- **观察，写入上线前置清单**：stop 故障期间，审批与 `/meta` 的 HTTP 500 响应把 ioredis 的错误原文（"Reached the max retries per request limit…"）原样返回给了客户端。这来自上游的全局异常过滤器，属于向客户端泄露内部错误细节；按约定不改上游文件。

## 14. 按路由的越权表测试（U13）

- **改动**：
  - 新增 `backend/test/support/route-table.ts`：
    - 列出工单、运维概览与模拟云三个控制器的 16 条路由，以及中间件答复的两个探针；
    - 每条路由写明访问方式（权限码、登录即可、公开、模拟云令牌）与所需夹具；
    - 写明匿名、员工、主管、审计员、管理员五种身份的预期结果（成功、401、权限码拦截 1102、领域层拒绝 2004、不在范围 2001）；
    - 带 `:id` 的工单路由另写 B 部门主管访问 A 部门工单的预期。
  - 新增 `route-table.int-spec.ts`：读取 Nest 控制器的路径、方法与 `@Perm` / `@AllowAnon` / `@Public` 元数据，断言：
    - 路由集合与表完全一致；
    - 每条路由的访问方式一致；
    - 表自身完整：每个身份都有预期、带 `:id` 的路由都写了跨部门预期，除公开路由与模拟云外匿名一律 401。
  - 新增 `authz-matrix.acc-spec.ts`：
    - 对运行中的 api 逐条按身份请求；
    - 工单夹具直接写入运行栈数据库，申请人 `a_emp1`；每个用例用一张新工单，会改状态的请求互不影响；
    - 另断言 `page=0`、`pageSize=0` 按上游行为回退为第 1 页、每页 10 条。
  - README 的"越权访问"一行与架构说明的测试分层表已同步。
- **先失败后通过**：
  - 临时从表中删掉"重置轮次"这一条：完整性用例失败；
  - 临时把运维概览对主管的预期改为成功：矩阵中对应用例失败。
  - 随后文件按备份还原，SHA-256 一致。
- **测试**（开始时负载 2.1–2.8，没有重跑）：
  - 项目自有目录 lint 门禁：115 个文件，0 错误 0 警告。
  - `scripts/devenv.sh test:int`：11 个套件、148 个用例通过，新增完整性 3 个。
  - `scripts/devenv.sh acceptance`：7 个套件、110 个用例通过，其中越权矩阵 98 个：
    - 18 条路由 × 5 种身份共 90 个，跨部门 7 个，分页参数 1 个。
    - 重置轮次：审计员被权限码拦截，员工与主管被领域层拒绝（2004）；
    - 运维概览：员工被权限码拦截，主管 2004；
    - 管理员提交、编辑、撤回、审批、驳回都是 2004（跳过权限码、被领域层拒绝）；
    - 跨部门主管对详情与 6 个动作都是 2001；
    - 模拟云不带专用令牌时，匿名与各身份的 JWT 都是 401；
    - 两个探针对所有身份都是 200。
  - 本单元没有改运行时代码，运行栈沿用 U11 的构建。
- **与计划的差异**：模拟云一行只断言"不带专用令牌时一律 401"。带令牌的成功路径由 `mock-cloud.int-spec.ts` 覆盖，验收进程不读取 `.env` 里的令牌。

## 15. GitHub Actions CI 与共用检查脚本（U14）

- **改动**：
  - 新增 `.github/workflows/ci.yml`，三个作业名称固定为 `backend`、`frontend`、`security`：
    - 触发：PR、推送到 `main`、手动、每周一定时；定时触发只运行 `security`；
    - 工作流默认权限只有 `contents: read`，`security` 另加 `pull-requests: read` 并检出完整历史（gitleaks-action 在 PR 事件上经 API 读取提交列表、按提交范围扫描）；
    - 第三方 Action 都固定到提交哈希，版本取 2026-11-28 各自的最新发布：checkout v7.0.1、setup-node v7.1.0、upload-artifact v7.0.2、gitleaks-action v3.0.0，运行时都是 Node 24；
      - 除自动提供的 `GITHUB_TOKEN` 外不用任何 secrets；检出不在工作区保留凭据；setup-node 关闭自动依赖缓存；
    - 所有 `run` 步骤显式使用 bash（GitHub 只在显式指定时加 `-o pipefail`，否则 `pnpm test | tee 日志` 会吞掉测试失败）；
    - 运行环境与 dev 镜像、dev 容器一致：
      - Node 22.22.2；pnpm 10.34.9，与镜像一样用 npm 全局安装，进入 backend 与 frontend 目录后按 `packageManager` 切换到 9.1.0 与 10.10.0（dev 容器内实测相同）；
      - `TZ=Asia/Shanghai`（MySQL 容器同为该时区）、依赖走 npm 官方源、`SKIP_INSTALL_SIMPLE_GIT_HOOKS=1`；
    - `backend`：用仓库的 compose 配置起 mysql 与 redis 并等到健康；`QY_*` 指向 `127.0.0.1` 的映射端口与 compose 的缺省口令；
      - 失败时上传 jest 输出与 `backend/logs`，保留 7 天，不上传环境文件；
    - `frontend`：`fe-check.sh`、全量 lint 与基线比较、e2e 目录 `npm ci` 后做类型检查；
    - `security`：前后端各一次依赖漏洞检查；gitleaks 固定 8.24.3，关闭 PR 评论与结果制品上传。
  - 新增 `scripts/checks/` 下的四个脚本，只依赖当前环境的 node 与 pnpm，本机经 `scripts/devenv.sh` 在 dev 容器内调用，CI 直接调用：
    - `fe-check.sh`：类型检查、项目自有目录的 lint、单测与构建；自有目录的 lint 由原来的只拦错误改为 0 错误 0 警告，与后端一致；
    - `be-lint.sh`：后端项目自有目录的 lint，0 错误 0 警告（范围与 U1 统计的自有目录相同）；
    - `lint-baseline.sh`：由计划 002 的检查脚本改写，直接在当前环境运行。
      - 后端解析 eslint 的 JSON 输出，前端解析 oxlint 的 JSON 输出，按文件与基线比较；
      - 只对基线之外新出现问题的文件，以及自有范围内出现问题时失败；
      - 输出无法解析、缺字段或一条记录都没有时判定失败，不当作“没有问题”；
    - `audit-baseline.sh`：`pnpm audit --prod`（npm 官方源），只拦截高危与严重，按“公告编号 包名”与基线比较；
      - 没有基线文件时，任何高危与严重都失败；`pnpm audit` 自身出错时也失败；
      - `--update` 重写基线；环境变量 `AUDIT_JSON` 指向构造的审计结果，供自测使用。
  - 基线放在 `scripts/checks/baselines/`：
    - `be-lint.txt`（12 个文件、17 个错误）与 `fe-lint.txt`（37 个文件、62 个错误、26 个警告）由计划 002 U1 的基线迁入，内容未改；
    - U1 实测已有高危与严重漏洞，所以创建 `be-audit.txt`（高危 95 条、严重 7 条）与 `fe-audit.txt`（高危 4 条），由当前 `pnpm audit` 结果生成。
      - 与 U1 保存的原始审计 JSON 按同一口径去重后一致。
      - U1 报告的“后端高危 119”取自 `metadata.vulnerabilities`，按受影响的依赖路径计数；U1 原始 JSON 的 `advisories` 中高危 110 条，按公告编号与包名去重后为 95 条。
  - 新增 `.gitleaks.toml`：沿用默认规则，只放行 U1 核实的 10 处上游示例 JWT。
    - 放行条件是 jwt 规则下同时满足两条：subtree 导入提交 dbc6000，以及该提交里的 `deploy/sql/nest_admin.sql`；
    - 之后任何提交新增的密钥仍会被检出，包括改动同一个文件、在同一路径新建文件。
  - `scripts/devenv.sh`：`fe:check` 改为调用 `fe-check.sh`；新增 `lint`（自有目录 lint 与前后端全量 lint 的基线比较）与 `audit`；帮助文字同步。
  - README 的命令表与 CONTRIBUTING 的测试表已同步；CONTRIBUTING 另加“CI 与基线”一节，写明基线的含义与更新规则。
- **本机验证中发现并修正的问题**（都在真实 CI 运行之前）：
  - 工作流初稿没有显式指定 shell，`| tee` 会吞掉测试失败。
  - CI 默认时区 UTC，与 dev 容器、MySQL 容器的 Asia/Shanghai 不一致。
  - dev 容器还设置了依赖源与 `SKIP_INSTALL_SIMPLE_GIT_HOOKS`，dev 镜像用 npm 全局安装 pnpm；初稿用的是 corepack。
  - 以上四处已在工作流中对齐并写进策略检查；其中显式 bash、时区与 pnpm 的安装方式另由变异自测确认，违反时会被拦下。
  - 前端全量 lint 的旧解析方式：`CI=true` 时 oxlint 的默认输出带颜色，并改用 Unicode 标记。
    - 在全新容器里按 CI 环境运行时，解析出 0 条，而 lint 自身统计 62 个错误、26 个警告，脚本的合计校验判定失败。
    - 改为解析 `--format json`；有无 `CI=true` 时，JSON 输出的字节数相同，合计与基线一致。
  - gitleaks 8.24.3 的允许清单写法：在临时克隆里实测了 5 种写法。
    - 顶层 `[[allowlists]]` 被忽略，10 处全部检出；
    - 全局 `[allowlist]` 里的 `condition = "AND"` 不生效，按“任一满足”放行，在同一路径新建文件的新提交被漏掉；
    - 只有挂在 jwt 规则下的 `[[rules.allowlists]]` 同时满足“已有 10 处放行”与“同路径新提交检出”，配置改用这种写法，并注明升级 gitleaks 时需重新运行允许清单自测。
  - Action 版本（U14 提交 a9f514e 之后、准备 U15 时核对计划的外部核实记录发现，修正提交另记）：
    - 初版固定的 checkout v4.2.2、setup-node v4.4.0、upload-artifact v4.6.2、gitleaks-action v2.3.9，其 `action.yml` 的运行时都是 node20，而计划记录 GitHub 托管运行器已于 2026-09-16 移除 Node 20。
    - 改为各自的最新发布（运行时都是 node24，标签对应的提交经 `gh api` 核实，与计划的记录一致）。
    - gitleaks-action v3.0.0 默认的 gitleaks 版本就是 8.24.3，工作流用到的环境变量 `GITLEAKS_VERSION`、`GITLEAKS_ENABLE_COMMENTS`、`GITLEAKS_ENABLE_UPLOAD_ARTIFACT` 仍然支持。
    - 本机策略检查加入已核实版本表：改动固定哈希而没有重新核实时失败。
  - 验证脚本自身的两个问题：
    - 策略检查脚本找不到 `yaml` 依赖：改为按工作目录解析；
    - 变异自测中有一项没有改到文本：perl 把 `@11bd…` 当作数组插值。变异前先确认文本已改变的保护拦下了它，转义后通过。
- **测试**（第 3 轮为完整运行的最终结果；Action 升级后另有只针对工作流的第 4 轮，见本节末尾。第 3 轮开始时负载 2.6–5.6，峰值 6.0，没有重跑；运行期间工作流、配置、脚本与基线的 SHA-256 未变）：
  - actionlint 1.7.7（镜像摘要记录在日志中）：无问题。
  - 工作流策略检查 31 项全部通过：
    - 权限、secrets、固定哈希、制品保留期、检出凭据、定时触发时的作业跳过、gitleaks 设置；
    - 显式 bash；
    - Node 与 pnpm 版本、时区、依赖源、数据库与 Redis 的端口和口令与 dev 镜像、compose 一致。
  - 策略检查的变异自测：原样副本通过；11 种违规各自被拦下：
    - 去掉显式 bash、多引用一个 secret、Action 改用标签、默认权限改为 write、frontend 去掉定时跳过；
    - 打开 gitleaks 制品上传、保留期改为 30 天、检出保留凭据；
    - 时区不一致、数据库端口不一致、改用 corepack。
  - 基线脚本自测 12 项通过：
    - 后端：上游目录多出有问题的文件、自有目录出现 lint 问题都失败；去掉后都通过。
    - 前端：以 `CI=true` 运行，上游目录多出只有警告的文件（报告新增 `src/zz-ci-selftest.ts`，警告数 26 → 27）、自有目录出现 lint 错误都失败；去掉后通过。
    - 依赖漏洞：
      - 基线之外的高危记录失败；只有基线内的高危与中危记录时通过；
      - `pnpm audit` 输出错误时失败；
      - 没有基线文件时，有高危即失败，没有高危与严重时通过。
  - `scripts/devenv.sh lint`：
    - 后端自有目录 0 错误 0 警告；
    - 后端全量 12 个问题文件，前端全量 37 个问题文件，都是基线的子集，自有范围内为 0。
  - `scripts/devenv.sh audit`：后端高危 95、严重 7，前端高危 4，都在基线内。
  - `scripts/devenv.sh fe:check`：自有目录 lint 0 错误 0 警告，前端单测 6 个文件 46 个用例通过，构建通过。
  - gitleaks 8.24.3 扫描完整历史（69 个提交）：0 处。
  - gitleaks 允许清单自测 5 项通过：
    - 只用默认规则时检出 10 处，用本仓库配置时 0 处；
    - 新提交改动被放行的文件，检出 1 处，由 jwt 规则检出；
    - 再在同一路径新建文件的新提交，两处都检出。
  - CI 等价运行：从 `ci.yml` 导出每个作业的环境变量（另加 `CI=true`）与 `run` 步骤。
    - 每个作业在全新的 dev 镜像容器里运行：不进 dev 容器，所以没有它的环境变量与 node_modules 卷；用 `--network host` 让 `127.0.0.1` 的映射端口可达。
    - 工作区是干净副本：入库文件与本次将要提交的新文件，共 1554 个，不含 `backend/.env.development` 等被忽略的本机文件，做成 git 仓库。
    - 每个 `run` 步骤与 GitHub 一样用 `bash -eo pipefail` 单独执行。
    - `backend`：类型检查、单测 19 个套件 214 个用例、自有目录 lint、全量 lint 基线比较、集成测试 11 个套件 148 个用例，全部通过，用时 84 秒。数据库与 Redis 经 `127.0.0.1:13307`、`127.0.0.1:16379` 连接。
    - `frontend`：安装（pnpm 切换到 10.10.0）、前端检查（单测 46 个用例、构建）、全量 lint 基线比较、E2E 代码类型检查，全部通过，用时 68 秒。
    - `security`：前后端依赖漏洞检查通过，用时 10 秒。
    - `uses:` 步骤的处理：检出由干净副本代替，Node 由镜像提供，失败时的制品上传不模拟，gitleaks 由上面同版本的扫描与自测覆盖。
  - 第 4 轮（Action 升级与关闭 setup-node 自动缓存之后，只针对工作流）：
    - actionlint 无问题；
    - 策略检查 34 项全部通过，新增已核实版本、版本注释一致、setup-node 关闭自动缓存三项；
    - 变异自测：原样副本通过，14 种违规各自被拦下，新增改用 node20 的旧版本哈希、版本注释与哈希不一致、打开自动缓存三种；
    - 重新导出的三个作业的环境变量与 `run` 步骤和第 3 轮逐字相同。作业等价运行只执行 `run` 步骤，所以第 3 轮的运行结果对升级后的工作流同样成立。
  - 日志：`2026-11-28-production-readiness-logs/u14-local-ci.txt`（第 3 轮的完整摘录、第 4 轮、gitleaks 写法实测、前几轮发现的问题）。
- **未完成（deferred）**：
  - AE12：首次真实运行三个作业均为绿色，以及在临时分支上故意让一个集成测试失败、确认 `backend` 作业变红，都需要推送授权，本单元没有进行。
    - 负责人：用户。
    - 解除条件：授权推送分支并触发工作流。
  - 已经确认（只读接口）：远端仓库属于个人账号且为私有，gitleaks-action 不需要许可证；Actions 已启用。私有仓库的运行会消耗账号的 Actions 分钟额度。
  - README 的 CI 徽标按计划在首次真实运行后再加。
- **运行特性**：`security` 作业每次都向 npm 官方源查询最新的漏洞公告。新公布的高危漏洞会让与之无关的 PR 也失败；这是有意的，处理方式是升级依赖，或在单独的提交里更新基线并写明原因。
- **与计划的差异**：
  - 计划写“在 dev 容器里依次运行三个作业的检查命令”。本单元两种都做了：
    - devenv 的 `lint`、`audit`、`fe:check` 在 dev 容器里运行；
    - 三个作业的 `run` 步骤按 `ci.yml` 导出，在全新容器里运行。
    - 原因：dev 容器带有 CI 没有的环境变量与被忽略的本机文件。上面前端 lint 解析方式的问题，就是全新容器里的运行发现的。
  - `fe:check` 的自有目录 lint 加了 `--max-warnings 0`。
  - gitleaks 的允许清单用规则级写法，原因见上。

---

## 16. U15 上线前清单补齐与工程化交付后继验证（2026-12-01）

- **U15 状态**：已补齐上线前检查表 [docs/operations/pre-launch-checklist.md](../operations/pre-launch-checklist.md)，并在后继工程化交付分支 `feat/engineering-delivery` 上完成了安全加固、多并发基准实测、独立生产容器与备份恢复演练。
- **审计基线与 OOM 修复**：针对 Dev 容器中 `pnpm audit` 触发 `pnpm@9.1.0` OOM 的问题，已在 [scripts/checks/audit-baseline.sh](../../scripts/checks/audit-baseline.sh) 中固定 `NPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS=false` 保持使用 `pnpm@10.34.9`；[scripts/checks/baselines/be-audit.txt](../../scripts/checks/baselines/be-audit.txt) 已更新记录上游新增的 2 条 CVE 基线说明。
- **全量交付证据**：
  - 门禁报告：[docs/governance/reports/phase5-gate.md](../governance/reports/phase5-gate.md)（12/12 项门禁通过）
  - 生产容器与恢复演练：[docs/governance/reports/phase7-prod-recovery.md](../governance/reports/phase7-prod-recovery.md)
  - 工程化基准实测：[docs/validation/2026-12-01-engineering-metrics-report.md](./2026-12-01-engineering-metrics-report.md)
  - 8 张真实环境截图已基于当前代码刷新至 `docs/assets/readme/*.png`。
- **AE12（GitHub Actions 实跑）**：将随 `feat/engineering-delivery` 推送与合入 `main` 在远端 GitHub Actions 中实跑确认。

