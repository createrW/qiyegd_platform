# 资源工单 MVP 加固测试报告（2026-11-27，计划 002）

本报告记录后继计划 `docs/plans/2026-11-27-002-feat-resource-ticket-hardening-plan.md` 的实测结论。前序 MVP 的测试结论见 `docs/validation/2026-11-27-resource-ticket-mvp-test-report.md`，本报告不重复。

记录原则：
- 所有结论都来自在隔离环境实际运行的命令。每节注明运行时的提交号。
- 恢复时长、持锁时长、请求耗时一律是**单次观测**，不代表典型值或上限。本报告不给出吞吐、容量或性能结论。
- “已验证”“已验证但有缺陷”“仍未验证”三种状态分开写。缺陷按计划 KTD7 分流，结果见“缺陷清单”一节。

## 1. 运行对象与环境

- **分支**：`feat/resource-ticket-mvp`。基线提交是 `bace176`。它与 `607105f` 只差新增的计划文件，代码完全相同。
- **环境**：项目专属的 colima profile `qiyegd`。docker 命令一律带 `DOCKER_CONTEXT=colima-qiyegd`，经 `scripts/devenv.sh` 执行。服务包括 mysql 8.4.13、redis 7.4.12、dev、api、worker、web，浏览器用例在 `mcr.microsoft.com/playwright:v1.65.1-noble` 容器里运行。
- **证据性质**：`transcribed` 加 `source-bound`。命令输出的摘录与当时的提交号一并记录；原始日志放在 `docs/validation/2026-11-27-hardening-logs/`。日志中不出现 Redis 口令与令牌。

## 2. 基线与前置核实（U1）

运行于提交 `bace176`。

### 2.1 全量 lint 基线

| 范围 | 命令 | 退出码 | 结果 |
| --- | --- | --- | --- |
| 后端 | `scripts/devenv.sh exec "cd /workspace/backend && pnpm exec eslint . -f json"` | 1 | 12 个文件，17 个错误，0 个警告 |
| 前端 | `scripts/devenv.sh exec "cd /workspace/frontend && pnpm lint"` | 1 | 37 个文件，62 个错误，26 个警告 |

- **后端**：文件清单与旧报告第 7 节逐一相同，见 `2026-11-27-hardening-logs/u1-be-lint-baseline.txt`。
- **前端**：旧报告只列了示例文件，这里补全为 37 个文件，见 `2026-11-27-hardening-logs/u1-fe-lint-baseline.txt`。其中 `resource-ticket` 与 `permCode` 相关文件出现 0 次。
- **验收口径**：本计划结束时，前后端全量 lint 的错误（及前端警告）所在文件集合必须是上述集合的子集。

### 2.2 执行期未知项核实

| 事项 | 结论 | 依据 |
| --- | --- | --- |
| bull 4.16.5 的客户端选项 | 普通客户端（`client`）直接 `new Redis(config)`，沿用 ioredis 默认值；阻塞客户端与订阅客户端把 `maxRetriesPerRequest` 设为 `null`；所有客户端 `enableReadyCheck: false` | 容器内 `node_modules/bull/lib/queue.js` 第 122–127 行与第 289–298 行 |
| ioredis 5.6.0 默认值 | 无 `commandTimeout`（命令可以无限期等待）、`enableOfflineQueue: true`、`maxRetriesPerRequest: 20`、`connectTimeout: 10000` | `node_modules/ioredis/built/redis/RedisOptions.js` |
| axios 1.8.4 的 `timeout` | Node 适配器用 `req.setTimeout(timeout)`，语义是 socket **空闲**超时，不是整体耗时上限。模拟云的超时模式在等待期间不发送数据，实际效果等同整体超时；逐字节慢速返回的真实厂商可能让单次调用超过 `providerTimeoutMs`。这不影响“不会重复开通”的结论，因为开通按工单幂等键去重 | `node_modules/axios/lib/adapters/http.js` 第 629–662 行 |
| MySQL 锁等待 | `innodb_lock_wait_timeout = 50`（秒）；`time_zone` 为 `SYSTEM`（CST） | `docker compose exec mysql mysql -e "select @@innodb_lock_wait_timeout, ..."` |
| `ACTIVE_EXECUTION_STATUSES` | `QUEUED`、`RUNNING`、`RETRY_WAIT` | `backend/src/modules/resource-ticket/domain/ticket-state-machine.ts` 第 57 行 |
| `test:int` 与运行栈的 Redis | 同一个 Redis 实例。集成测试用库 5，并在用例前 `flushdb`；运行栈与 API 验收用库 0 | `backend/test/support/test-redis.ts`、`api-client.ts`、`mock-mode.ts` |
| e2e 镜像中的浏览器 | `/ms-playwright` 含 `chromium-1255`、`chromium_headless_shell-1255`、`firefox-1572`、`webkit-2388` | `docker compose --profile e2e run --rm -T e2e sh -c 'ls /ms-playwright'` |
| 环境文件中的 `NODE_ENV` | 只有 `docker-compose.yml` 为 api 与 worker 设为 `development`；`devenv/bootstrap.sh` 与 `backend/.env*` 未设置 | `grep -rn NODE_ENV` |

**推论**：
- Redis 卡住时，bull 普通客户端的命令既不会超时，也不会立即失败：连接保持而无响应（`pause`）时会无限期挂起；连接断开（`stop`）时会进入离线队列，按重试次数等待。这证实了计划 KTD3 的前提：有界性必须由调用点提供。
- 等待上限 `RES_REDIS_OP_TIMEOUT_MS` 默认 3000，小于执行租约 7000，也远小于锁等待超时 50 秒。持有租约的执行者写结果时，如果被对账器的行锁挡住，最多等到对账器的等待上限结束，不会触发 50 秒的锁等待超时。因此保留“等待上限小于租约”作为启动时校验的时序不变量。
- 故障注入会影响同一实例上的集成测试，所以 `redis-fault-test` 与 `test:int`、`acceptance`、`crash-test` 必须串行。

## 3. Redis 故障注入：修复前观测（U2）

- **提交**：`d011bf0`。这次提交只新增了编排脚本，api 与 worker 运行的仍是 `607105f` 的代码。
- **命令**：`scripts/devenv.sh redis-fault-test all`，退出码 0。
- **日志**：`2026-11-27-hardening-logs/u2-pre-fix-redis-fault-all.log`。已去除终端控制符，并核对不含口令、口令哈希与令牌。

### 3.1 每轮步骤

1. 确认执行器在线。员工提交一张工单，主管和管理员在 Redis 正常时登录，会话缓存在 dev 容器的临时文件里。
2. stop 与 pause 轮另造一个对账候选：全局暂停开通队列，同意一张工单，删除它的 job，再恢复队列。这条执行轮次停在“已排队但队列中没有 job”的状态，达到对账最小年龄（20 秒）后会由对账器补投。
3. acl 轮另造一张开通失败的工单：在 fail 模式下自动尝试耗尽，供故障期间手动重试。
4. 注入故障，期间同时审批并请求 `/meta`。客户端等待上限为 15 秒，以覆盖前端 axios 10 秒的超时口径。stop 与 pause 轮再保持故障 30 秒，每 500 毫秒从 `performance_schema.data_locks` 采样执行轮次行锁。
5. 复位故障，等待全部工单收敛，然后断言：每张工单已开通、模拟云实例为 1、最后一个事件为 PROVISIONED、对账候选出现系统补投事件、api 与 worker 的重启次数和启动时间不变。

### 3.2 观测结果（均为单次观测）

| 故障 | 故障期间审批 | 故障期间 `/meta` | 执行轮次行锁 | 复位后收敛 |
| --- | --- | --- | --- | --- |
| stop（`docker compose stop redis`） | HTTP 500，`Reached the max retries per request limit (which is 20)`，约 8.0 秒；未生效，复位后再次审批成功 | 同样 HTTP 500，约 8.0 秒 | 1 个对账事务持锁，采样结束时已持续 23571ms | 复位后约 16.5 秒两张工单都已开通 |
| pause（`docker compose pause redis`） | 客户端 15 秒超时中止；**复位后这次审批照样生效** | 客户端 15 秒超时中止 | 1 个对账事务持锁，采样结束时已持续 23913ms | 复位后 0.1 秒内两张工单都已开通 |
| acl（`ACL SETUSER default -@scripting`） | 成功（HTTP 201，code 200，208ms），工单进入开通中并写入 ENQUEUE_FAILED，队列中没有对应 job | 正常（HTTP 200，140ms），执行器在线 | 未采样（该故障不阻塞普通命令） | 复位后约 26 秒对账器补投，两张工单都已开通 |

- **前一轮试跑的差异**：同一代码上较早的单轮试跑中，stop 轮的审批与 `/meta` 都挂到客户端 15 秒超时，没有返回 500。可见 Redis 停机时，请求要么挂住，要么约 8 秒后以 500 失败，取决于 ioredis 的重连时序。挂住与失败都发生在鉴权层：每个请求都先 `await` Redis，与 U1 核实的“普通客户端无命令超时”一致。
- **三轮共同结果**：每张工单最终只有一台模拟云实例，api 与 worker 均未重启，Redis、ACL 与模拟云模式都已复位。ACL 复位后的规则与注入前逐字一致。

### 3.3 结论与分流（按计划 KTD7）

- **已证实缺陷**：对账器在持有执行轮次行锁的事务内访问 Redis。Redis 停机或挂起期间，这把锁会一直被持有，两轮的采样窗口结束时都已超过 23 秒。这正是计划 C6 / R3 的问题，没有造成重复开通、越权或数据错误，由 U3 有界修复。
- **鉴权层依赖**：整库故障（stop、pause）下，请求先卡在鉴权层（上游文件 `jwt-auth.guard.ts`），到不了被包装的入队调用。这一现象属计划已登记的延后项，按 KTD7 只记录。因此 U3 对入队有界的承诺只在 acl 这类“鉴权已通过、入队才失败”的窄窗口下可验证。
- **“超时不等于未生效”**：pause 轮中，客户端放弃后，服务端仍在 Redis 恢复后完成了审批。若主管看到超时后再次审批，会作为重复审批被拒（2002 / 2003），仍只有一次有效执行。这是既有并发控制覆盖的情形，记入已知限制，不改代码。
- **acl 下的入队失败路径**符合计划 001 KTD9 的设计：审批成功、入队失败、对账补投，复位后约 26 秒收敛。这与“对账最小年龄 20 秒加扫描间隔 15 秒”推算出的上界一致。

## 4. Redis 操作有界等待：修复与复测（U3）

### 4.1 改动

- **等待上限**：新增环境变量 `RES_REDIS_OP_TIMEOUT_MS`，默认 3000。时序不变量要求它小于执行租约（默认 7000），api 与 worker 启动时都会校验，不满足即拒绝启动。
- **包装位置**：`queue/redis-timeout.ts` 的 `withRedisTimeout` 包住 `ProvisionQueueService` 的 `enqueue` 与 `ensureRequeued`，每次包住的是整个操作，内含多次 Redis 往返。超时即抛 `RedisOpTimeoutError`；被放弃的底层命令不会被取消。
- **入队**：命令服务的处理不变。入队超时与其他入队失败一样，写 ENQUEUE_FAILED，等待对账补投。
- **对账器**：遇到 `RedisOpTimeoutError` 时，当前行事务因异常回滚并释放行锁，本次扫描立即结束，不再逐条各等一次上限。报告的 `aborted` 字段标明在哪条候选上中止及原因，worker 日志打出“对账提前结束”警告，下一周期重试。其他错误的处理方式不变。

### 4.2 自动化测试

- **单测**：新增 12 个。`withRedisTimeout` 覆盖：上限内返回、上限内失败、到达上限抛错、同步抛错、迟到拒绝不产生未处理拒绝。配置覆盖：缺省值、覆盖、非正整数报错、不小于租约时报时序违例。`scripts/devenv.sh exec "cd backend && pnpm exec jest"` 共 13 个套件、146 个用例全部通过。
- **集成测试**：对账器、队列、命令服务三个套件共 45 个用例全部通过，其中新增：
  - **AE3**：`getJob` 永不返回时，对账约 1 秒（等待上限设为 1000ms）内结束并回滚；另一连接 `SELECT ... FOR UPDATE NOWAIT` 立即拿到行锁；行的状态、`job_id`、`updated_at` 与事件都未改变。
  - **三条候选**：首条超时后本次扫描只访问了一次 Redis；Redis 恢复后，下一次扫描三条全部补投。
  - **迟到成功**：本次不写补投事件；下一次对账判为健康，不重复补投；队列中恰好一个该 jobId 的 job。
  - **入队有界**：`enqueue` 与 `ensureRequeued` 在等待上限内以 `RedisOpTimeoutError` 失败。
  - **AE4**：真实投递服务配上永不返回的队列替身，同意约 0.5 秒返回成功，工单进入开通中，并留下含“超过等待上限 500ms”的 ENQUEUE_FAILED。
- **修复前的失败证据**：先写测试、后改代码。新增集成测试在修复前运行时，300 秒内没有结束。原因是 `getJob` 挂住后，对账事务一直持有行锁，用例的清理步骤也被挡住。手动结束测试进程后，确认数据库中没有遗留事务。

### 4.3 故障注入复测

- **提交**：工作区含 U3 改动，基线为 `7d0c011`，已重新构建 api 与 worker。
- **命令**：`scripts/devenv.sh redis-fault-test all`，退出码 0。
- **日志**：`2026-11-27-hardening-logs/u3-post-fix-redis-fault-all.log`；worker 的“对账提前结束”日志见 `u3-worker-reconcile-aborted.log`。

| 故障 | 修复前：执行轮次行锁 | 修复后：执行轮次行锁 | 修复后：复位后收敛 |
| --- | --- | --- | --- |
| stop | 1 个事务持锁，采样结束时已持续 23571ms | 2 个事务（两个对账周期）各持锁最长 3400ms、3635ms，随后回滚 | 两张工单都已开通，各 1 台实例 |
| pause | 1 个事务持锁，采样结束时已持续 23913ms | 2 个事务各持锁最长 3878ms、3579ms，随后回滚 | 两张工单都已开通，各 1 台实例 |
| acl | 不阻塞普通命令 | 同修复前：审批与重试成功并写入 ENQUEUE_FAILED，复位后由对账器补投 | 两张工单都已开通，各 1 台实例 |

以上均为单次观测。持锁时长超出等待上限的部分，来自加锁前后的数据库操作与 500 毫秒的采样粒度。修复后不再出现计划 C6 描述的长时间持锁。

### 4.4 复测中观察到的行为（按计划 KTD7 分流）

- **审计空缺在实测中出现**：stop 与 pause 两轮里，对账候选都是靠“迟到成功的补投命令”恢复的。补投超时、事务回滚后，滞留在 ioredis 离线队列（stop）或 socket（pause）中的命令在 Redis 恢复后照常执行，job 被处理，工单开通，但库内没有 EXECUTION_REQUEUED 事件。第一次复测时，脚本按“必须有补投事件”断言而失败（日志保留在运行目录），之后改为如实记录走了哪条恢复路径。
  - **分流结论**：这正是计划 KTD3 已接受的审计空缺，没有重复开通（实例数为 1；固定 jobId 去重，集成测试已覆盖）。按 KTD7 只记录，写入已知限制。审计员看到的时间线是“排队 → 开始尝试 → 成功”，缺少一条“系统对账补投”。
- **AE4 的实测范围**：acl 轮中，bull 的 Lua 命令被拒绝后立即报错，不会挂住，因此入队没有用到等待上限。“入队挂住时有界返回”由上面的 AE4 集成测试证明。整库故障（stop、pause）下，审批请求先卡在鉴权层，修复后表现不变：约 10 秒返回 500，或挂到客户端 15 秒超时。这属于计划已登记的延后项，不在本计划承诺内。

## 5. 模拟云生产环境禁开（U4）

- **提交**：`bab7c67`。
- **改动**：`assertMockCloudConfig` 在开关打开时先判断运行环境：`NODE_ENV` 去空白、转小写后等于 `production` 即抛错，拒绝启动，没有覆盖开关。api 侧原本就经 `mock-cloud.settings.ts` 调用这条断言，worker 侧在模块初始化时补了一次。
- **单测**：`resource-ticket.config.spec.ts` 新增 11 个用例，覆盖以下场景：
  - `production` 且开关打开时拒绝（AE1）；
  - 大小写与空白变体同样拒绝；
  - `production` 但开关关闭时不拒绝；
  - `development`、`test`、未设置时不拒绝；
  - `prod`、`staging` 等别名不拒绝；
  - 令牌过短时沿用原有错误。
- **变异检查**：把生产判断改成永不命中后，4 个用例失败；还原后 18 个用例全部通过。
- **隔离栈回归**：`scripts/devenv.sh build` 后，api 与 worker 正常启动（隔离栈为 `NODE_ENV=development`，模拟云开启），worker 日志没有启动断言错误。
- **边界**：这条规则只防误配。本 MVP 不支持生产运行，关闭开关也没有可用的生产开通配置。`NODE_ENV` 未设置或取别名时不受保护，属有意取舍，已写入 README 与架构说明。没有在真实的生产环境变量下启动过进程，证据来自单测对断言函数的直接调用。

## 6. 重试时间改用数据库时间（U5）与后端回归

### 6.1 改动

- **写入**：开通失败、还会自动重试时，`next_retry_at` 用 `DATE_ADD(NOW(3), INTERVAL … MICROSECOND)` 写入，与对账器比较时用的 `NOW(3)` 是同一个时钟。延迟仍由 `backoffDelayMs` 计算。
- **事件**：RETRY_SCHEDULED 事件里的 `nextRetryAt` 回读自同一事务内刚写入的列值，`delayMs` 直接取退避计算值。
- **清理**：`retry-policy.ts` 里的 `nextRetryAt` 已没有调用方，与对应用例一并删除。

### 6.2 自动化测试

- **既有用例调整**：`provision-processor.int-spec.ts` 的 AE6 用例原来断言 `next_retry_at − finished_at` 恰好等于 3000、9000。这只在两者都取应用时间时成立，现在改为与数据库 `NOW(3)` 比较。
- **新增 AE2 用例**：只伪造应用侧的 `Date`，定时器保持真实，让应用时钟比数据库快 10 分钟，然后断言：
  - 第一次失败后，`next_retry_at` 距数据库当前时间在 (2000, 3000] 毫秒内；第二次失败后在 (8000, 9000] 内；
  - 两条重试事件的 `nextRetryAt` 与库内列值相等，`delayMs` 分别为 3000 与 9000。
- **修复前的失败证据**：
  - 旧实现上，AE2 用例得到的差值是 600323ms，10 分钟的时钟偏移原样进了库。
  - 实现改完后，再做变异检查：把写入改回应用时间，AE2 用例失败，剩余时间为 602987ms；还原后通过。
- **比较基准的更正**：最初拿同一条 UPDATE 写入的 `updated_at` 作比较基准，实现正确时仍相差 700 多毫秒。原因是 TypeORM 以不带精度的 `CURRENT_TIMESTAMP` 更新该列，秒以下被截断。因此改为与数据库 `NOW(3)` 比较，并把这一点记入架构说明的已知限制：对账最小年龄因此有不到 1 秒的误差。

### 6.3 后端全量回归

在包含 U3、U4、U5 改动的工作区上（基线 `bab7c67` 加 U5 改动）依次串行运行，退出码全部为 0。

| 命令 | 结果 |
| --- | --- |
| `scripts/devenv.sh build` | 通过，api 与 worker 重启 |
| `scripts/devenv.sh test` | 13 个套件、156 个用例全部通过 |
| `scripts/devenv.sh test:int` | 8 个套件、96 个用例全部通过 |
| `scripts/devenv.sh acceptance` | 5 个套件、10 个用例全部通过 |
| `scripts/devenv.sh crash-test` | 崩溃恢复与投递丢失均通过 |

`crash-test` 的两个时长是单次观测：
- 崩溃恢复：从 worker 容器启动到观察到已开通，7886ms。
- 投递丢失：验证阶段开始后 17ms 内观察到已开通。

## 7. 元数据失败恢复与焦点保持（U6）

### 7.1 改动

- **审批队列页**：新增“重新加载”入口。失败态的空态文案改为“无法确认审批范围，请重新加载”。列表与审批操作不依赖元数据，失败时仍可审批。
- **重试交互**（审批、我的申请、追踪三页一致）：
  - 重试期间入口保留并显示加载态；仍失败时焦点留在入口。
  - 成功后焦点落到约定位置：追踪页为当前激活的页签；我的申请页为“新建申请”，不可用时回退到表格区域；审批页为“审批队列”区域。
  - 每页根节点有一个常驻的 `aria-live` 播报区。首次自动加载不移焦，也不写播报。
- **代码结构**：`useTicketMeta` 仍是元数据状态的唯一所有者，`loadMeta` 改为返回是否成功。新增 `useMetaRecovery`（时序与焦点）、`MetaLiveRegion.vue`（播报区）、`approval-empty-text.ts`（空态文案纯函数）。没有改动上游文件。

### 7.2 实现中发现并修复的问题

- **空态文案不随状态更新**：审批页第一次 E2E 失败，失败态下空态仍显示“暂无待审批的申请”。
  - **原因**：上游 `DynamicTable` 只在挂载时复制一次属性，之后只监听 `dataSource` 与 `columns`，`locale` 的变化传不进去。
  - **影响**：前序 MVP 里“仅部门主管有审批待办”这句文案同样从未在加载完成后生效。这是此前没有被任何测试覆盖到的潜在缺陷。
  - **修复**：不改上游文件，文案变化经表格实例的 `setProps` 传入。E2E 用例断言恢复后空态回到“暂无待审批的申请”。

### 7.3 自动化测试

- **单测**：`frontend/tests/resource-ticket-meta.test.ts` 新增 10 个用例，覆盖 `loadMeta` 的返回值、移焦与播报的四条路径、空态文案的四种组合。
- **`scripts/devenv.sh fe:check`**：退出码 0。类型检查通过，限定范围 lint 0 错误、0 警告，6 个测试文件、37 个用例全部通过，构建成功。
- **浏览器 E2E**（Chromium）：`scripts/devenv.sh e2e` 共 11 个用例全部通过，其中新增 3 个：
  - **AE6（追踪页）**：挂起响应时入口带加载态，播报“正在重新加载页面信息”；返回 503 后焦点仍在“重试”；恢复后焦点落到当前激活的页签。播报区节点在全过程中是同一个 DOM 节点。
  - **AE6（我的申请页）**：仍失败时焦点回到“重新加载”；恢复后焦点落到“新建申请”。
  - **AE5（审批页）**：注入 503 后入口可见，待审批的行与“同意”按钮都在；列表为空时显示“无法确认审批范围，请重新加载”；恢复后入口消失，焦点落到“审批队列”区域。
- **变异检查**（两次，均已还原）：
  - 追踪页改回“重试时卸载入口”后，AE6 追踪页用例失败。
  - 去掉成功后的移焦后，我的申请页用例在 `toBeFocused` 处失败。

### 7.4 未覆盖

- 读屏器的真实播报没有验证，只断言了播报区的文本与节点常驻。
- 只验证了桌面视口；移动视口不在本计划范围内。
- 首次进入页面时焦点不被抢占，只在追踪页的失败路径上断言了（“重试”未获得焦点）。元数据成功的首次进入没有单独的焦点断言，依据是移焦代码只在用户点击的重试路径上执行。

## 8. 跨浏览器 E2E：Firefox 与 WebKit（U7）

### 8.1 改动

- **Playwright 配置**：新增 `firefox` 与 `webkit` 两个 project，视口与 Chromium 相同（1440 × 900），仍是单 worker 串行。
- **`scripts/devenv.sh e2e`**：不带 `--project` 时自动追加 `--project=chromium`，默认门禁仍只跑 Chromium。显式传 `--project=firefox`、`--project=webkit` 或空格写法 `--project webkit` 时原样透传。
- **截图隔离**：引擎不是 Chromium、且调用方没有设置 `E2E_EVIDENCE_DIR` 时，截图自动写到未入库的 `e2e/test-results/evidence-<引擎>/`。
- **`scripts/devenv.sh e2e:cross`**：依次串行跑三个引擎，全部跑完后任一失败即整体失败。
- **`crash-test --with-browser`**：观察用例固定为 `--project=chromium`。

### 8.2 运行记录

以下都在隔离环境实际运行。运行对象是包含 U7 改动的工作区，基线提交为 `448360f`。耗时为单次观测。

| 序号 | 命令 | 结果 | 说明 |
| --- | --- | --- | --- |
| 1 | `e2e --project=firefox` | 1 通过、1 失败、9 未执行 | 失败的是刷新用例，见 8.3 第 1 条；其余因串行模式被跳过 |
| 2 | `e2e --project webkit` | 1 通过、1 失败、9 未执行 | 同上 |
| 3 | `e2e --project=firefox` | 11 个全部通过，5.9 分钟 | 已做 8.3 第 1、2 条的修正 |
| 4 | `e2e --project=webkit` | 9 通过、2 失败，13.4 分钟 | 失败原因见 8.3 第 3 条 |
| 5 | `e2e:cross` | Chromium 11 通过；Firefox 11 通过；WebKit 8 通过、2 失败、1 未执行 | WebKit 运行中 mysql 容器被 OOM 终止，见 8.3 第 3 条 |
| 6 | `e2e --project=webkit` | 11 个全部通过，2.7 分钟 | 已做 8.3 第 3 条的修正 |
| 7 | `e2e:cross`（正式） | Chromium 11 通过（2.2 分钟）；Firefox 11 通过（2.1 分钟）；WebKit 11 通过（3.6 分钟） | 退出码 0 |
| 8 | `E2E_EVIDENCE_DIR=/workspace/docs/validation/2026-11-27-hardening-e2e scripts/devenv.sh e2e` | Chromium 11 个全部通过，2.4 分钟 | 默认只跑 Chromium；14 张截图存入 `docs/validation/2026-11-27-hardening-e2e/` |
| 9 | `scripts/devenv.sh crash-test --with-browser` | 通过 | 观察用例只在 Chromium 运行 1 次并通过；崩溃恢复耗时 6191ms（单次观测） |
| 10 | `docker compose --profile e2e run --rm -T e2e npx tsc --noEmit -p tsconfig.json` | 退出码 0 | E2E 目录的 TypeScript 类型检查 |

修正完成后，Firefox 与 WebKit 各有两次以上的完整通过：Firefox 是第 3、5、7 次，WebKit 是第 6、7 次。

### 8.3 失败归因与处理

没有发现 `resource-ticket` 视图在 Firefox 或 WebKit 上的兼容缺陷。三处问题都出在用例与测试基础设施上，只改了 `e2e/` 下的文件。

1. **刷新用例依赖约 8 秒的时序窗口**
   - **现象**：用例在 timeout 模式下要赶在工单开通前刷新详情页并比对；Firefox 与 WebKit 上刷新完成时工单已经开通。先试过“预热页面后再审批、最多换三张工单”，仍然赶不上。
   - **处理**：审批前先全局暂停开通队列，工单稳定停在“开通中”，刷新比对完成后再恢复队列。暂停与恢复用一段与 bull 4.16 的 `pause-5.lua` 等价的 Redis 脚本实现（`e2e/support/redis.ts`），E2E 包不依赖 bull。
   - **含义**：现在“开通中”的快照取自“轮次已排队、尚未开始尝试”的状态，不再是“尝试执行中”。页面与接口一致性的断言不变，终态的尝试记录断言也不变。
2. **串行模式掩盖其余用例**
   - **现象**：用例文件原先设为 serial，一个用例失败会让其后的全部跳过，一轮只能看到一个失败。
   - **处理**：去掉 serial。用例彼此独立，执行顺序仍由 `workers: 1` 保证。
3. **浏览器上下文泄漏导致内存耗尽**
   - **现象**：WebKit 第 4 次运行用时 13.4 分钟且有 2 个超时类失败；第 5 次运行中途，mysql 容器被 OOM 终止（退出码 137，`OOMKilled=true`），API 随即报 `getaddrinfo ENOTFOUND mysql`。
   - **原因**：每个用例都用 `browser.newContext()` 手动创建上下文，却从不关闭。11 个用例跑下来，同一个浏览器进程里累积了十几个加载着完整应用的页面，隔离环境的 VM 只有 6GiB 内存。
   - **处理**：用例结束时统一关闭它创建的上下文（`test.afterEach`）。
   - **效果**：WebKit 从 13.4 分钟降到 2.7–3.6 分钟并全部通过；Chromium 从约 4 分钟降到 2.2 分钟，Firefox 从约 6 分钟降到 2.1 分钟。
   - **撤回的改动**：定位到泄漏之前，曾误判为“引擎本身慢”，给 Firefox 与 WebKit 单独放宽了等待上限。修掉泄漏后已撤回，三个引擎使用同一套等待上限。第 7 次正式运行就是在撤回之后做的。

### 8.4 截图隔离的核对

- 直接运行 `e2e --project=firefox` 与 `e2e --project webkit` 之后，`git status` 显示 `docs/validation/2026-11-27-e2e` 没有改动；非 Chromium 的截图落在 `e2e/test-results/evidence-<引擎>/`，该目录被 `.gitignore` 忽略。
- Playwright 每次运行开始时会清空 `e2e/test-results/`，所以连续运行多个引擎后，只留下最后一个引擎的截图。这些截图本来就不入库。
- `e2e:cross` 里的 Chromium 那一段仍按默认写入已入库的 `docs/validation/2026-11-27-e2e/`，这是前序计划就有的默认行为。本轮运行后已用 git 还原该目录，不改动前序计划的证据。本计划的 Chromium 截图另存于 `docs/validation/2026-11-27-hardening-e2e/`。

### 8.5 观察与未覆盖

- **基础服务没有重启策略**：mysql 被 OOM 终止后没有自动恢复，是手动 `docker compose up -d mysql` 拉起的，InnoDB 崩溃恢复正常。按计划 KTD7 只记录：给 mysql 与 redis 加重启策略属于环境加固，不在本计划范围内。
- **运行对象是 vite dev server**，不是生产构建。
- **WebKit 是 Playwright 的 Linux 构建**，不等同于 macOS 或 iOS 上的 Safari。
- 没有覆盖移动视口与真实设备。

## 9. 启动路径缺陷与从零克隆验证

这一节不属于计划 002 的任何实现单元，是在准备 U8 实验时发现的缺陷，按 KTD7 分流后做了有界修复。

### 9.1 发现经过与原因

- **现象**：隔离环境的虚拟机停止之后重新执行 `scripts/devenv.sh up`，脚本在第一步退出，退出码 1，报错 `scripts/devenv.sh: line 21: PROFILE<0xEF>: unbound variable`。原始输出见 `2026-11-27-hardening-logs/startup-pre-fix-up-on-stopped-vm.log`。
- **原因**：出错的这一行是 `log "启动 colima profile $PROFILE（…"`。macOS 自带的 bash 3.2 在 UTF-8 locale 下解析 `$PROFILE` 时，把紧跟其后的全角括号的首字节（`0xEF`）也并进了变量名；脚本开着 `set -u`，于是按“变量未定义”退出。在 `LC_ALL=C` 下同一行可以正常执行，因此问题只出现在默认的终端环境里。
- **为什么之前没有暴露**：这一行只在“虚拟机不存在或已停止”时执行。开发期间虚拟机一直在运行；前序计划的“干净复现”（MVP 测试报告第 2 节）是在虚拟机运行的前提下从空卷开始的，没有走到这里。
- **影响**：在一台新机器上按 README 执行 `scripts/devenv.sh setup` 会在第一步失败；虚拟机停止之后（例如重启电脑）执行 `up` 同样失败。已推送的提交 `4e00292` 带有这个缺陷。
- **同类写法**：`scripts/devenv.sh` 里共 3 处（另外 2 处在报错分支，会把真正的错误信息换成“变量未定义”），`devenv/bootstrap.sh` 里 2 处。后者在容器内的 bash 5 下执行，不受影响，一并改掉。
- **顺带发现的第二个问题**：首次创建虚拟机时没有指定规格。colima 的缺省值是 2 核、2GiB 内存、100GiB 磁盘，而本项目的全部验证都在 4 核、6GiB 的虚拟机上完成。

### 9.2 改动

只改了 3 个环境脚本，没有改产品代码，也没有新增持久化的数据或接口：

- **`scripts/devenv.sh`**
  - `$变量名` 后面紧跟非 ASCII 字符的地方一律改成 `${变量名}`。
  - `ensure_vm` 区分两种情况：profile 不存在时按 4 核、6GiB 内存、40GiB 磁盘创建（可用 `QY_VM_CPU`、`QY_VM_MEMORY`、`QY_VM_DISK` 调整）；已存在但停止时原样启动。两种情况都带 `--activate=false`，不切换宿主机的全局 docker context。
  - 启动前检查宿主机上是否有 colima、docker 命令行与 compose 插件，缺少时给出安装提示。
  - `DOCKER_CONTEXT` 始终由 profile 名推出，不再沿用调用方环境里已有的值，避免误操作别的 docker 环境。
  - profile 名可以用 `QY_COLIMA_PROFILE` 更换。下面的从零验证正是靠它在不动主环境的前提下完成的。
- **`devenv/git-hooks/pre-commit`**：新增一项只在宿主机上做的静态检查。暂存的 shell 脚本里出现“`$变量名` 后面紧跟非 ASCII 字符”时拒绝提交。docker 上下文的推导方式与 `scripts/devenv.sh` 保持一致。
- **`devenv/bootstrap.sh`**：2 处变量展开加花括号。

### 9.3 从零克隆验证

- **做法**：停掉主虚拟机；把提交 `4e00292` 克隆到一个新目录，换上修复后的 3 个文件；在克隆目录里执行 `QY_COLIMA_PROFILE=qiyegd-verify scripts/devenv.sh setup`，随后逐层运行测试。这是一台全新的虚拟机：没有镜像缓存，没有依赖缓存，数据库为空。
- **核对**：被验证的 3 个文件与随后提交的内容逐字节相同（`git hash-object` 一致）。
- **负载说明**：运行期间宿主机负载很高（10 核的机器，负载均值在 7 到 21 之间，来自与本项目无关的进程），各套件的耗时是平时的数倍。下表的耗时只说明“当时用了多久”，不作参考。

| 步骤 | 子命令 | 退出码 | 用时 | 结果 |
| --- | --- | --- | --- | --- |
| 创建虚拟机并初始化 | `setup` | 0 | 403 秒 | 按 4 核、6GiB、40GiB 创建虚拟机；构建 dev 镜像；安装前后端依赖；生成 2 个 env 文件；构建后端；执行 4 个迁移；写入演示账号；启动 api、worker、web |
| 前端可访问 | 宿主机请求 `http://127.0.0.1:8088/` | 0 | 39 秒后返回 200 | vite 首次启动需要预构建依赖 |
| 接口文档可访问 | 宿主机请求 `http://127.0.0.1:7001/api-docs` | 0 | 1 秒 | 返回 200 |
| 演示数据 | `demo --reset` | 0 | 45 秒 | 生成 5 张工单：待审批、已撤回、已驳回、已开通、开通失败各一张 |
| 后端单元测试 | `test` | 0 | 246 秒 | 13 个套件、156 个用例全部通过 |
| 后端集成测试 | `test:int` | 0 | 188 秒 | 8 个套件、96 个用例全部通过 |
| API 验收 | `acceptance` | 0 | 94 秒 | 5 个套件、10 个用例全部通过 |
| 前端检查 | `fe:check` | 0 | 140 秒 | 类型检查、限定范围 lint、单测与构建全部通过 |
| 浏览器 E2E | `e2e` | 0 | 319 秒 | Chromium 上 11 个用例全部通过（用例执行 3.1 分钟；用时包含首次拉取 Playwright 镜像） |
| 崩溃恢复 | `crash-test` | 0 | 91 秒 | worker 崩溃恢复与投递丢失两个场景都通过；崩溃恢复耗时 9613ms（单次观测） |

- 各步骤的退出码与用时摘自 `2026-11-27-hardening-logs/startup-fresh-clone-summary.txt`。
- 验证结束后，临时虚拟机 `qiyegd-verify` 与克隆目录都已删除，主虚拟机用修复后的脚本重新启动（走的是“已存在但停止”这条分支）。

### 9.4 修复前后的对照

| 场景 | 修复前 | 修复后 |
| --- | --- | --- |
| 虚拟机已停止，执行 `up` | 第一步以 `unbound variable` 退出，退出码 1 | 退出码 0；日志打印“启动已有的 colima profile qiyegd”，各服务恢复运行 |
| 虚拟机不存在，执行 `setup` | 没有实测；这条路径执行的是同一行代码，按代码推断同样退出 | 见 9.3：创建虚拟机并完成初始化 |
| 首次创建的虚拟机规格 | colima 缺省值：2 核、2GiB | 4 核、6GiB、40GiB |

### 9.5 未覆盖

- 只在 macOS（Apple 芯片）加 colima 0.10.3 上验证过。Linux 宿主机、Intel 芯片的 Mac、Docker Desktop 都没有验证。
- 前置检查的三条提示是用改写 `PATH` 与一个总是失败的 `docker` 替身触发的：分别对应缺少 colima、缺少 docker 命令行、compose 插件不可用，三种情况都在动手之前以退出码 1 结束并打印对应提示。没有在一台真正缺少这些工具的机器上试过。
- 没有在 2 核、2GiB 的虚拟机上试过，无法说明规格不足时会在哪一步失败。
