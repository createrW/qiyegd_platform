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
