# 资源工单 MVP 架构说明

> 对应计划：[`docs/plans/2026-11-27-001-feat-resource-ticket-mvp-plan.md`](../plans/2026-11-27-001-feat-resource-ticket-mvp-plan.md)（需求 R1–R23、验收示例 AE1–AE13、关键技术决策 KTD1–KTD17）。本文描述实现后的实际情况；与计划不同之处在文中标注。

## 1. 范围

- 一种资源：开发测试云主机（规格 2/4/8 核、三种镜像、使用 1–90 天）。
- 一级审批：申请人所在部门的主管同意或驳回，主管不能审批本人申请。
- 一个开通接口：运行在 api 进程内的**模拟云接口**，按工单幂等，可切换成功/失败/超时/抖动模式。
- 不接真实云资源，不发布公网，不做性能与容量测试。

## 2. 底座选型

按用户给定的优先级做了简短核查（GitHub 元数据与依赖清单，核查日 2026-11-27）：

| 候选 | 许可 | 核查时的 HEAD | 已有能力 | 结论 |
| --- | --- | --- | --- | --- |
| buqiyuan/nest-admin + buqiyuan/vue3-antdv-admin | MIT / MIT | `5b549e5`（2026-11-02）/ `6a112f4`（2026-11-26） | NestJS + TypeORM + MySQL + Redis；已用 bull 跑系统定时任务；RBAC 细到按钮；用户/部门/角色/菜单/参数配置；配套前端的动态路由、动态表格与表单 | **选用** |
| soybeanjs/soybean-admin-nestjs | MIT | `a6be4f2`（2026-10-13） | NestJS + CQRS/DDD 单仓；ORM 为 Prisma，权限基于 Casbin；无现成任务队列 | 落选（无现成队列等） |
| aiknew/aiknew-admin | MIT | `c4ff4cf`（2025-11-12） | Nest.js + Element Plus；最近一次提交在一年前；无现成任务队列 | 落选（无现成队列等） |

选定后以 `git subtree --squash` 导入 `main`（`backend/`、`frontend/`），开发在分支 `feat/resource-ticket-mvp`。沿用上游的 ORM（TypeORM）、数据库（MySQL）、队列（bull）与前端，不拼接其他项目。

## 3. 运行拓扑

```mermaid
flowchart TB
  subgraph host[宿主机：只编辑文件与运行 git]
    browser[浏览器 127.0.0.1:8088]
  end
  subgraph vm[colima profile qiyegd：独立 VM 与 Docker daemon]
    web[web：vite dev server :8088]
    api[api：NestJS :7001<br/>工单 API + 模拟云接口]
    worker[worker：独立进程<br/>开通处理器 + 对账器 + 心跳]
    mysql[(MySQL 8.4<br/>状态权威)]
    redis[(Redis 7.4 AOF<br/>bull 队列 / 验证码 / 权限缓存 / 心跳)]
    dev[dev 工具箱：构建 / 迁移 / 测试]
    e2e[e2e：Playwright 按需]
  end
  browser -->|/api 代理| web
  web -->|去掉一层 /api| api
  api -->|事务写入| mysql
  api -->|提交后入队 res-provision| redis
  worker -->|消费 res-provision| redis
  worker -->|租约、尝试、终态回写| mysql
  worker -->|HTTP，幂等键 ticket-id| api
  e2e --> web
  e2e -->|读取登录验证码| redis
```

- **api**：`node dist/main.js`，只投递开通任务，不消费。
- **worker**：`node dist/worker.js`，由 `NestFactory.createApplicationContext(WorkerModule)` 启动。WorkerModule 只导入配置、CLS、日志、数据库、Redis、定时调度与开通模块，**不导入** AppModule、SharedModule、TaskModule，避免系统定时任务重复执行、系统队列被清空以及 Socket/SSE/邮件等副作用（KTD7）。
- 两个进程都运行一次性 `nest build` 的产物，规避 `nest start -w` 清空 dist 与 worker 共用产物的冲突。

## 4. 数据模型

新增 8 张表（迁移 `1795737600000-res-ticket-schema`，utf8mb4/InnoDB；不建到 `sys_*` 的外键，保存姓名与部门快照）：

| 表 | 作用 | 关键约束 |
| --- | --- | --- |
| `res_ticket` | 工单（申请内容、申请人与部门快照、状态、`version`、当前轮次、实例信息、最近错误） | `uk_res_ticket_applicant_request(applicant_id, client_request_id)` |
| `res_ticket_approval` | 审批记录（审批人快照、结论、意见、审批时的工单版本） | `uk_res_ticket_approval_ticket(ticket_id)`：一单至多一条 |
| `res_ticket_execution` | 执行轮次（触发方式、状态、每轮上限、失败次数、租约、下次重试时间、最近错误） | `uk_res_ticket_execution_round(ticket_id, round_no)` |
| `res_ticket_attempt` | 每次实际调用开通接口的尝试（执行者、bull 已失败次数、耗时、错误码与摘要、实例 id） | `uk_res_ticket_attempt_no(execution_id, attempt_no)` |
| `res_ticket_event` | 只追加的审计事件（操作者类型 USER/WORKER/SYSTEM、前后状态、JSON 明细） | 与业务变更同事务 |
| `res_export_log` | 导出日志（导出人、范围、实际生效的筛选、行数） | — |
| `mock_cloud_instance` | 模拟云侧实例，只在成功时落行 | `uk_mock_cloud_instance_key(idempotency_key)` |
| `mock_cloud_request` | 模拟云请求日志（模式、结果、HTTP 状态、耗时） | — |

结构性种子迁移 `1795737600001-res-ticket-seed` 写入角色（100 员工、101 部门主管、102 审计员）、菜单与按钮（200–210）、角色菜单关系与参数 `res_mock_cloud_mode=success`，可重复执行，`down` 逆序删除。演示部门与账号不进迁移链，由 `backend/scripts/seed-demo.ts` 幂等写入（只允许 development/test）。

## 5. 状态机

```mermaid
stateDiagram-v2
  [*] --> PENDING_APPROVAL: 提交
  PENDING_APPROVAL --> PENDING_APPROVAL: 修改（version+1）
  PENDING_APPROVAL --> WITHDRAWN: 撤回
  PENDING_APPROVAL --> REJECTED: 驳回
  PENDING_APPROVAL --> PROVISIONING: 同意（建第 1 轮）
  PROVISIONING --> PROVISIONED: 尝试成功
  PROVISIONING --> PROVISION_FAILED: 本轮自动尝试用尽 / 对账置失败
  PROVISION_FAILED --> PROVISIONING: 手动重试（建第 n+1 轮，n < 3）
  PROVISIONED --> [*]
  REJECTED --> [*]
  WITHDRAWN --> [*]
```

- 执行轮次：`QUEUED → RUNNING → (RETRY_WAIT → RUNNING)* → SUCCEEDED | FAILED`。
- 执行尝试：`RUNNING → SUCCEEDED | FAILED | INTERRUPTED`（执行者崩溃或被接管时，由下一次抢占或对账器标记为中断，不计入自动尝试次数）。
- 每轮自动尝试的计数口径：每轮最多 3 次**失败**尝试（FAILED）。中断（INTERRUPTED，含租约已过期仍为 RUNNING 的尝试）不计入失败次数，但累计 3 次即停止自动补投，轮次与工单置失败，原因是 `WORKER_INTERRUPTED_REPEATEDLY`。对账补投时 bull job 的 attempts 取剩余次数，`attemptsMade` 从 0 重新计，权威是数据库里的 `failed_attempts`，所以一轮的尝试记录行数可能超过 3。
- 终态判定：驳回、撤回、已开通；开通失败且轮次已达有效上限（`maxRounds + round_credit`，默认 3）时也视为终态。管理员重置轮次后有效上限增加，这样的工单会重新变为可重试（计划 003 KTD3 / KTD5）。

## 6. 数据范围与权限

| 范围 | 角色 | 列表 / 导出 | 详情与修改类操作 |
| --- | --- | --- | --- |
| SELF | 员工 | 本人工单 | 本人工单 |
| DEPT | 部门主管 | 本人 + 本部门工单 | 本人 + 本部门工单 |
| ALL | 审计员、管理员 | 全部工单 | 全部工单（审计员只读） |

- 范围由 `TicketActorService` 从数据库解析调用者的部门与角色（RbacGuard 已用数据库角色覆盖 JWT 中的角色），列表在 SQL 层过滤，详情先取工单再按同一规则判定；范围外与不存在统一返回 **2001**，不泄露存在性（KTD2）。
- 动作资格（`allowed-actions.ts`）：编辑/撤回限申请人；同意/驳回限同部门主管且非本人（本人返回 **2005**）；重试限申请人、同部门主管或管理员；复制再申请限申请人，适用于驳回、撤回，以及开通失败且有效轮次已用尽；重置轮次只放行管理员，且要求开通失败、有效轮次已用尽（否则 **2002**）；提交限员工或主管且必须有部门（**2004** / **2008**）。
- 判定顺序：先由带范围读取判定可见性（范围外 **2001**，与携带的版本号无关），再依次判定身份资格（**2004** / **2005**）、状态（**2002**）、重试轮次上限（**2006**），最后才做带版本的条件更新；因此范围外的调用者拿不到任何状态或版本信息。
- 接口层仍由上游 RbacGuard 按 `res:ticket:*` 权限字符串校验（每个接口单一权限，上游数组语义为“全部满足”）；前端只按服务端返回的 `allowedActions` 与 `/meta` 的 `canSubmit` 显示按钮。
- 导出与列表使用同一范围与筛选；员工（SELF）调用导出在接口层与服务层都被拒绝。

## 7. 一致性与并发控制

| 场景 | 机制 |
| --- | --- |
| 重复提交 | `(applicant_id, client_request_id)` 唯一键；同键同内容（规范化载荷 SHA-256 相同）返回首单并标记 `replayed`，同键不同内容返回 **2007**（KTD5） |
| 并发审批 / 审批与撤回竞争 | 事务内先做 `UPDATE … WHERE status IN (…) AND version = ?`，影响 0 行即按当前状态区分 2001/2002/2003/2006 回滚；审批表 `ticket_id` 唯一兜底（KTD4） |
| 并发重试 | 条件 `status = PROVISION_FAILED AND current_round = expectedRound AND current_round < 3`；执行轮次 `(ticket_id, round_no)` 唯一 |
| 重复消息 | 固定 jobId `exec-<executionId>`（bull 对已存在的 jobId 返回原 job）；执行时先锁执行轮次，终态或工单已不在本轮开通中即跳过 |
| 执行轮次 id 复用 | 数据库重建或恢复到较早时间点而 Redis 仍保留历史 job 时，新轮次的 jobId 可能被已结束的旧 job 占用，bull 会返回旧 job 而不投递。新轮次投递前若发现同 jobId 的 job 已结束（completed/failed），先移除再投递并记告警日志；等待、执行或延迟中的 job 保持原样。对账器仍兜底（收尾复核时首次发现该问题：修复前每个新轮次都要等对账器补投，约 20–60 秒） |
| 并发执行同一轮次 | 以数据库时间条件 `lease_until IS NULL OR lease_until < NOW(3)` 抢占租约并写入本次唯一令牌；抢不到即跳过、不调用开通接口（KTD8） |
| 执行者停顿被接管 | 结果事务先以 `lease_owner = 本次令牌` 条件更新轮次并释放租约，影响 0 行即整笔放弃；尝试更新另以 `status = RUNNING` 条件兜底 |
| 不重复创建实例 | 开通接口幂等键按工单（`ticket-<id>`）而非轮次；模拟云以唯一键去重，并发插入冲突时回读 |
| 入队失败 | 命令事务只写数据库，提交后才入队；入队失败不回滚，写 `ENQUEUE_FAILED` 事件，由对账器补投（KTD9） |

## 8. 开通执行生命周期

```mermaid
sequenceDiagram
  participant Q as bull（res-provision）
  participant W as worker 执行服务
  participant DB as MySQL
  participant M as 模拟云（api 内）
  Q->>W: job exec-<id>（attemptsMade, attempts）
  W->>DB: 事务：SELECT 轮次 FOR UPDATE；校验工单仍在本轮开通中
  W->>DB: 条件更新抢占租约（令牌 + NOW(3)+7s）；遗留执行中尝试标为 INTERRUPTED；插入新尝试
  W->>M: POST /api/mock-cloud/v1/instances（幂等键 ticket-<id>，超时 5s）
  alt 成功
    W->>DB: 事务：按令牌释放租约并置轮次成功；尝试成功；工单 PROVISIONED（version+1）；事件
  else 失败（超时 / 不可用 / 拒绝 / 配置类）
    W->>DB: 事务：按令牌释放租约；尝试失败；未到最后一次 → RETRY_WAIT + next_retry_at（按数据库时间写入）；最后一次（含配置类错误）→ 轮次与工单失败
    W-->>Q: 抛出错误，bull 按指数退避重试（3s、9s）；配置类错误先丢弃 job，不再重试
  end
```

- provider 错误分类：超时 → `PROVIDER_TIMEOUT`；连接失败或 5xx → `PROVIDER_UNAVAILABLE`；HTTP 400、401、403、422 → `PROVIDER_CONFIG`（计划 003 KTD4）；其他非 2xx 或缺少实例字段 → `PROVIDER_REJECTED`。`PROVIDER_CONFIG` 不可重试：本次尝试即为本轮最后一次，工单置开通失败的同一条更新里 `round_credit + 1`（不计入申请人的轮次上限），失败事件详情带 `countsTowardLimit: false` 与 `httpStatus`，处理器随后丢弃 job，bull 不再退避重试。`PROVIDER_TIMEOUT`、`PROVIDER_UNAVAILABLE`、`PROVIDER_REJECTED` 按失败处理并进入重试。错误信息截断到 500 字以内，只保存摘要、不保存堆栈（KTD12）。
- “最后一次”判定：错误不可重试，或 `attemptsMade + 1 >= attempts`（已对照 bull 4.16.5 源码核实 `attemptsMade` 在失败后自增），或本轮失败次数达到上限，三者满足其一即置失败。
- 轮次上限：重试资格、重试的条件更新与终态判断都按有效上限 `maxRounds + round_credit`（计划 003 KTD3）；视图同时返回配置值 `maxRounds` 与有效值 `roundLimit`。
- 终态回写在处理器内完成，不依赖 bull 的 failed 事件；处理器失败必须向外抛出（上游系统任务处理器会吞掉异常，不复用）。

### 时间参数与不变量

| 参数 | 缺省 | 约束 |
| --- | --- | --- |
| 调用超时 | 5000ms | < 租约 |
| 执行租约 | 7000ms | < lockDuration / 2（7500ms），使 bull 续锁先于租约到期 |
| Redis 操作等待上限（`RES_REDIS_OP_TIMEOUT_MS`） | 3000ms | < 租约；入队与对账补投超过它即放弃等待 |
| bull lockDuration / stalledInterval / maxStalledCount | 15000ms / 5000ms / 2 | stalled 回收不计入 attemptsMade |
| 模拟云 timeout 模式延迟 | 6500ms | 介于调用超时（5000）与“超时 + 退避基数”（8000）之间，使下一次尝试能拿到已创建的实例 |
| 对账间隔 / 最小年龄 | 15000ms / 20000ms | 最小年龄 > lockDuration |
| 心跳间隔 / 在线键过期 | 5000ms / 15s | 在线键丢失即判定离线 |

api 与 worker 启动时校验上述不变量，不满足则拒绝启动。

## 9. 对账器与恢复

worker 启动时与每 15 秒扫描一次：状态为 QUEUED / RUNNING / RETRY_WAIT、租约为空或已过期、超过最小年龄（RETRY_WAIT 以 `next_retry_at` 计算，其余以 `updated_at` 计算）的轮次，单批最多 50 条，逐行在行锁内复核：

1. 工单已不在本轮开通中：只关闭执行轮次（避免“跳过—补投”循环）。
2. 本轮中断次数（含租约已过期的执行中尝试）达到 3：轮次与工单置失败，原因“执行器反复中断”，不再补投。
3. 自动尝试次数用尽：轮次与工单置失败。
4. bull job 处于 waiting/active/delayed/paused：视为健康。
5. job 缺失或已 completed/failed：删除旧 job，按剩余次数（每轮上限 − 本轮失败次数）补投，写 `EXECUTION_REQUEUED` 系统事件。

补投对 Redis 的访问发生在持有轮次行锁的事务内，受等待上限 `RES_REDIS_OP_TIMEOUT_MS`（默认 3 秒，启动时校验须小于租约）约束：超时即回滚当前行并释放行锁，本次扫描随即结束，下一周期重试，worker 日志打出“对账提前结束”。命令事务提交后的入队同样受此上限约束，超时按入队失败处理（写 `ENQUEUE_FAILED`，等待对账补投）。被放弃的 Redis 命令不会被取消，可能在 Redis 恢复后迟到成功，见第 15 节。

worker 崩溃恢复路径：进行中的尝试留在 RUNNING，租约 7 秒后过期；bull 锁 15 秒后过期，stalled 检查把 job 放回等待；新 worker 抢占时把遗留尝试标为 INTERRUPTED 并以同一幂等键继续，模拟云返回已创建的同一实例。

## 9a. 存活与就绪探针（计划 003 KTD12）

- `GET /api/healthz`：存活，进程能处理请求即返回 `{"status":"ok"}`，不检查依赖。
- `GET /api/readyz`：就绪，并行检查 MySQL（`SELECT 1`）与 Redis（`PING`），各 2 秒上限；全部正常返回 200，否则 503。响应只有 `status` 与各依赖的 `up`/`down`，不含连接地址与错误原文。同一时刻至多一次在途检查，并发请求共用结果；不缓存结果。依赖状态变化时记录结构化日志 `probe.dependency_down` / `probe.dependency_up`（只含错误类别）。
- 两条路径由 `ProbeModule`（`ResourceTicketModule` 导入）注册的 Nest 中间件直接答复，不进入路由，因此不经过上游的全局鉴权守卫（它在判断公开路由之前就查 Redis）、限流、拦截器与异常过滤器；Fastify 下 middie 在响应结束后不再继续，全局前缀 `api` 同样作用于中间件路径。
- compose 中 api 的健康检查请求 `/api/readyz`：`interval` 5 秒、`timeout` 3 秒、`retries` 3、`start_period` 60 秒，依赖故障后约 15 秒显示 unhealthy。不健康只用于可见性，compose 不会因此重启容器；没有服务以 api 健康作为启动条件。

## 10. 执行器在线状态

worker 每 5 秒写 `res:worker:heartbeat:<主机名:pid:随机串>`（15 秒过期）与 `res:worker:last-seen`（24 小时过期）；正常退出时删除在线键。`GET /api/res/tickets/meta` 以在线键是否存在判定在线，并返回最近心跳时间。前端徽标独立于工单轮询，每 5 秒刷新一次；离线且工单开通中时提示“开通将在执行器恢复后继续”。

计划 003 的补充（KTD12、KTD13）：

- 心跳写入受 Redis 等待上限约束，上一次未完成时跳过本次；ioredis 的 MULTI 在单条命令出错时不会拒绝，所以逐条检查 `exec()` 的结果，全部无错才算写成功，成功后才刷新容器内的 `/tmp/res-worker-heartbeat`（路径可由 `RES_WORKER_HEARTBEAT_FILE` 覆盖）。启动时先删除遗留文件，正常退出时删除文件与在线键。
- compose 中 worker 的健康检查判断心跳文件 30 秒内被更新过（`interval` 5 秒、`timeout` 3 秒、`retries` 2、`start_period` 60 秒），心跳停止后 30–40 秒转为 unhealthy；`stop_grace_period` 30 秒。不健康只用于可见性，compose 不会因此重启容器。
- 启动（`worker/worker-bootstrap.ts`）：从创建应用上下文（含首次心跳）到队列就绪必须在 `RES_WORKER_STARTUP_TIMEOUT_MS`（缺省 60 秒）内完成，超时或启动抛错都记录结构化日志后以 1 退出；未处理的拒绝与未捕获异常同样记录后以 1 退出，交给重启策略拉起。启动阶段的日志直接写标准错误，因为应用日志器接管之前的日志会被缓存。
- 关闭：对账器在数据库与队列连接关闭之前（`beforeApplicationShutdown`）清除定时器、不再启动新扫描，并等进行中的扫描结束，最多 10 秒；超时只记日志，未完成的行事务由数据库回滚，下次启动后重新对账。
- 快照（KTD11）：每次心跳在同一个 MULTI 里写 `res:worker:snapshot:<WORKER_ID>`（JSON，过期时间与心跳相同），含队列深度（bull `getJobCounts`，经 Redis 等待上限）与对账器最近一次、最近一次成功扫描的统计；读取队列计数失败时快照的队列部分为 null，心跳照常。`/meta` 仍只按心跳键判定在线，口径不变；运维概览读取快照，队列深度取各快照的最大值。

## 11. 接口清单

工单接口前缀 `/api/res/tickets`（需登录；业务错误沿用上游约定：HTTP 200 + 业务码）：

| 方法与路径 | 权限 | 说明 |
| --- | --- | --- |
| `GET /meta` | 仅登录 | 提交资格与原因、数据范围、轮次上限、到期提醒天数 `expiryWarningDays`（计划 003 KTD6）、执行器状态、部门选项（仅 ALL 范围）、枚举标签 |
| `GET /mine` | `res:ticket:list` | 我的申请 |
| `GET /approvals` | `res:ticket:approval` | 审批队列（本部门他人提交、默认待审批）；看待审批时按 `submitted_at ASC, id ASC` 排序（等得最久的在前，计划 003 KTD7，由复合索引 `(applicant_dept_id, status, submitted_at, id)` 支撑），筛选其他状态时与其他列表一样按 `id DESC` |
| `GET /` | `res:ticket:track` | 工单追踪（按调用者范围；筛选：状态、申请人、提交时间区间、部门） |
| `GET /export` | `res:ticket:export` | 导出 CSV（UTF-8 BOM、公式前缀转义、行数上限；计划 003 在末尾追加“到期时间”列，既有列不变）；失败时返回 JSON 业务码 |
| `GET /export-logs` | `res:ticket:export` | 导出日志（仅 ALL 范围） |
| `GET /:id` | `res:ticket:read` | 详情：工单、审批、执行轮次与尝试、事件 |
| `POST /` | `res:ticket:create` | 提交（`clientRequestId` 幂等） |
| `PUT /:id` | `res:ticket:update` | 修改（携带 `version`） |
| `POST /:id/withdraw` | `res:ticket:update` | 撤回（携带 `version`） |
| `POST /:id/approve` | `res:ticket:approve` | 同意（携带 `version`，意见可选） |
| `POST /:id/reject` | `res:ticket:approve` | 驳回（携带 `version`，意见 2–500 字必填） |
| `POST /:id/retry` | `res:ticket:retry` | 手动重试（携带 `expectedRound`） |
| `POST /:id/reset-rounds` | `res:ticket:retry` | 重置轮次（计划 003 KTD5）：复用重试的权限码，领域层只放行管理员，且要求开通失败、有效轮次已用尽；携带 `version` 与原因（2–500 字）；`round_credit` 设为 `current_round`，写 `ROUNDS_RESET` 事件，不自动入队 |
| `GET /api/res/ops/summary` | `res:ticket:track` | 运维概览（计划 003 KTD11）：服务层只放行数据范围为全部的角色（管理员、审计员），主管返回 2004，员工被权限码拦截（1102）。数据库部分与 Redis 部分分开读取，Redis 部分失败或超时时 `redisAvailable=false`、`workers=null`，仍返回数据库部分；时长按数据库时钟计算，只返回计数、时长与编号 |
| `GET /api/res/ops/metrics` | `res:ticket:track` | 运行指标（工程化交付阶段补充）：同样仅放行数据范围为全部的角色（管理员/审计员），返回运行时计数、worker 快照摘要及 API 进程内存指标 |

模拟云接口（仅 `MOCK_CLOUD_ENABLED=true` 时注册；`NODE_ENV=production` 时开启会使 api 与 worker 拒绝启动，内部令牌头 `x-mock-cloud-token`，跳过 JWT 与限流，返回厂商风格原始 JSON 与真实 HTTP 状态）：`POST /api/mock-cloud/v1/instances`。

业务码（追加在上游 `ErrorEnum`）：2001 不存在或无权访问、2002 状态已变化、2003 内容已被更新（版本或轮次过期）、2004 无权执行、2005 不能审批本人、2006 重试次数已达上限、2007 提交编号用于不同内容、2008 申请人无部门、2009 导出超过上限、2010 待审批（PENDING_APPROVAL）工单超出配额上限。

## 12. 前端

- 页面：`views/resource-ticket/{my,approval,track,detail}/index.vue`；菜单由迁移写入 `sys_menu`，`component` 映射到 views（详情为隐藏菜单，通过 `?id=` 定位，`keep_alive=0`）。
- API 手写在 `src/api/resource-ticket/`（不放入 openapi 生成目录以免被覆盖）；导出使用带鉴权头的 blob 请求，保存前确认是 CSV，否则解析 JSON 业务码并提示，不保存文件。
- 详情页轮询：开通中 2 秒；待审批与仍可重试的开通失败 10 秒；终态停止；瞬时错误退避重试 3 次后暂停并显示“自动刷新已暂停”与手动刷新；收到 2001 展示“工单不存在或无权访问”。手动刷新、操作后刷新与轮询可能并发，按请求序号只采纳最后发起的请求，丢弃先发后到的旧响应（否则撤回后可能回显“待审批”，直到下一次轮询才纠正）。
- 页面元数据（`GET /meta`）加载失败时不停留在加载骨架，三个列表页都能在页内恢复（`components/useTicketMeta.ts` 持有元数据状态，`components/useMetaRecovery.ts` 只管重试的时序与焦点）：
  - 追踪页显示“页面信息加载失败”与“重试”；我的申请页在工具栏显示“重新加载”，成功后才显示“新建申请”。
  - 审批队列在工具栏显示“重新加载”。列表与审批操作不依赖元数据，失败时仍可审批；元数据只用来判断当前账号是否为部门主管，所以失败态的空态文案是“无法确认审批范围，请重新加载”，不会误报成“暂无待审批的申请”。上游 `DynamicTable` 只在挂载时读取一次 `locale`，文案变化经表格实例的 `setProps` 传入。
  - 用户点击重试后：请求期间入口保留并显示加载态；仍失败时焦点留在入口；成功后焦点落到约定位置（追踪页为当前激活的页签，我的申请页为“新建申请”，不可用时回退到表格区域，审批页为“审批队列”区域）。首次自动加载不移焦。
  - 每页根节点内有一个常驻的 `aria-live` 播报区（`components/MetaLiveRegion.vue`，视觉隐藏），文案随重试结果变化。读屏器的真实播报没有自动化验证，只由“播报区不被卸载”的结构保证。
- 业务码到界面反应统一映射（`components/constants.ts`）：2001 展示不存在并刷新；2002/2003/2006 关闭弹窗并刷新；2004/2005 保持；2007 更换提交编号且保留弹窗；2009 提示缩小筛选范围。

## 13. 测试分层

| 层次 | 位置 | 运行环境 |
| --- | --- | --- |
| 单元测试 | `backend/src/**/*.spec.ts`、`frontend/tests/*.test.ts` | dev 容器 |
| 集成测试 | `backend/test/integration/*.int-spec.ts` | 真实 MySQL（`qiyegd_test`）与 Redis 独立库 |
| API 验收 | `backend/test/acceptance/*.acc-spec.ts` | 运行中的 api + worker + 模拟云 |
| 崩溃恢复 | `scripts/devenv.sh crash-test` + `backend/test/acceptance/recovery-phases.ts` | 宿主脚本对 worker 执行 `kill -9` |
| Redis 故障注入 | `scripts/devenv.sh redis-fault-test` + `backend/test/acceptance/redis-fault-phases.ts` | 宿主脚本停止、挂起 Redis，或撤销它的脚本权限 |
| 多副本验证 | `scripts/devenv.sh multi-worker-test` + `backend/test/acceptance/multi-worker-phases.ts` | 宿主脚本扩到两个 worker 副本，并对其中一个执行 `kill -9` |
| SIGTERM 实验 | `scripts/devenv.sh sigterm-test` + `backend/test/acceptance/sigterm-phases.ts` | 宿主脚本在开通进行中对 worker 发 SIGTERM，或 `docker stop -t 1` 强杀后重新拉起（计划 003 U12） |
| 健康状态实验 | `scripts/devenv.sh redis-fault-test health` | 宿主脚本挂起 Redis 60 秒，观察 `/api/readyz` 与两个容器的健康状态（计划 003 U12） |
| 越权表 | `backend/test/support/route-table.ts`：`route-table.int-spec.ts`（集成，核对控制器元数据）+ `authz-matrix.acc-spec.ts`（验收，逐条按角色请求） | 集成测试不需要数据库；验收对运行中的 api（计划 003 U13） |
| 浏览器 E2E | `e2e/tests/*.spec.ts` | Playwright 官方镜像 1.65.1 |

登录验证码由测试从 Redis `captcha:img:<id>` 读取，产品代码中没有任何绕过开关。实际运行结果见测试报告。

## 14. 上游复用 / 个人新增

统计口径：`git diff 2d1d4b6 c0dcae7`（从上游导入提交到加固计划 U7 的提交）；行数为新增行，不含锁文件、截图与 spec-first 运行时文件。

### 14.1 上游复用（未修改，直接使用）

| 能力 | 上游位置 | 本项目用法 |
| --- | --- | --- |
| JWT 登录与图形验证码 | `backend/src/modules/auth` | 原样使用；测试读取 Redis 中的验证码答案，不加绕过开关 |
| RBAC 守卫、`definePermission` / `@Perm` | `backend/src/modules/auth` | 工单接口使用 `res:ticket:*` 权限字符串 |
| 用户、部门、角色、菜单管理 | `backend/src/modules/system/*` | 演示部门与账号写入上游表；角色与菜单由种子迁移写入 |
| 参数配置 | `backend/src/modules/system/param-config` | 模拟云模式存于 `sys_config.res_mock_cloud_mode`，管理员在现有页面修改 |
| 数据库、Redis、日志模块 | `backend/src/shared/{database,redis,logger}` | api 原样使用；worker 直接导入复用 |
| bull 队列基础设施 | `@nestjs/bull` 与 `system/task/task.module.ts` 的注册写法 | 新建独立队列 `res-provision`（不复用会被清空重建的 `system:sys-task` 队列） |
| 响应包装、异常过滤、`@Bypass`、ValidationPipe、分页 | `backend/src/common`、`backend/src/helper/paginate` | 原样使用 |
| 迁移流程 | TypeORM migration（`DB_SYNCHRONIZE=false`） | 新增两份迁移，不修改上游 SQL 与 initData |
| 请求封装、DynamicTable、SchemaForm、useFormModal、`$auth`、动态路由、布局与标签页 | `frontend/src/*` | 页面全部基于这些组件构建 |

### 14.2 扩展（对上游文件的增量修改）

| 文件 | 改动 | 行数 |
| --- | --- | --- |
| `backend/src/app.module.ts` | 注册 `ResourceTicketModule`；用 `ConditionalModule` 按 `MOCK_CLOUD_ENABLED` 注册 `MockCloudModule` | +7 −2 |
| `backend/src/constants/error-code.constant.ts` | 追加 2001–2009 码段 | +11 |
| `backend/src/shared/shared.module.ts` | 限流阈值改为读取 `THROTTLE_LIMIT` / `THROTTLE_TTL_MS`（缺省仍为 20 次 / 60 秒） | +10 −8 |
| `backend/package.json` | 追加 `start:worker`、`test:integration`、`test:acceptance`、`seed:demo`、`demo:flow` 脚本 | +5 |
| `frontend/src/permission/permCode.ts` | 追加 `res:ticket:*` 权限码类型 | +10 |
| `frontend/docs` | 删除悬空的 gitlink（上游子模块配置不在导入范围内，导致 lint-staged 读取暂存区失败） | −1 |

### 14.3 个人新增

| 区域 | 内容 | 行数 |
| --- | --- | --- |
| `backend/src/modules/resource-ticket/` | 领域规则（状态机、范围、动作资格、重试判定、CSV、载荷哈希）、实体、DTO、命令/查询/导出/事件服务、开通队列、worker 执行服务、处理器、对账器、心跳、控制器 | 42 个源文件 +3345，另有 8 个单测文件 +476 |
| `backend/src/modules/mock-cloud/` | 模拟云接口（幂等、初始四种模式并由计划 003 扩展至六种、令牌守卫、请求日志） | 9 个文件，+381 |
| `backend/src/worker.ts`、`worker.module.ts`、`migrations/*` | worker 入口与根模块、建表与种子迁移 | 4 个文件，+193 |
| `backend/scripts/` | 演示账号种子、演示工单脚本 | 2 个文件，+224 |
| `backend/test/` | 集成测试、API 验收、崩溃恢复与故障注入的阶段脚本、测试辅助 | 25 个文件，+3860 |
| `frontend/src/api/resource-ticket/`、`frontend/src/views/resource-ticket/`、`frontend/tests/` | 类型化 API、四个页面与共享组件、单元测试 | 页面与接口 19 个文件 +2152，单测 2 个文件 +336 |
| `e2e/` | Playwright 配置、辅助与用例 | 9 个文件，+809（不含锁文件） |
| `devenv/`、`docker-compose.yml`、`scripts/devenv.sh`、`.gitignore` | 隔离运行环境与编排 | 6 个文件，+815 |
| `docs/` | 计划、架构说明、测试报告、验证证据 | — |
| `.claude/`、`CLAUDE.md`、`CHANGELOG.md` | spec-first v1.16.0 运行时（工具链生成，非业务代码） | — |

### 14.4 已知上游差异

上游实体与初始化 SQL 存在一处既有差异：`schema:log` 显示 `ALTER TABLE sys_dict_item DROP FOREIGN KEY FK_d68ea74fcb041c8cfd1fd659844`。该差异与本功能无关，未为其补迁移；新增表与实体之间无差异（以 `pnpm typeorm schema:log` 核对，输出见测试报告）。

## 15. 已知限制

- 模拟云运行在 api 进程内，与真实云厂商的网络与失败形态不同；超时模式只模拟“客户端已放弃、服务端仍完成”的一种情况。
- 只有一级审批与一种资源；没有配额、费用、到期回收与通知。
- worker 并发度固定为 4；未做吞吐与容量测试，测试报告中的耗时仅为单次观测值。
- 多个 worker 副本并存只在“2 个副本、同一台虚拟机、每轮 20 张工单”的条件下实测过（对照组与三轮 `kill -9`，见加固测试报告第 10 节）：没有出现重复开通、重复补投或残留的执行中尝试。更多副本、跨主机、网络分区、两个副本接连被杀都没有验证；“重试尝试执行中被杀”这个阶段也没有覆盖，因为现有的模拟云模式造不出停留足够久的重试。触发条件是需要按多副本部署。
- 自动重试时间 `next_retry_at` 由数据库时间写入（`DATE_ADD(NOW(3), …)`），与对账器比较、租约判定使用同一时钟；重试事件里的时间回读自该列，`delayMs` 取退避计算值。仍按应用时间写入的只有展示用的开始、结束时间与耗时。另外，`updated_at` 由 TypeORM 以不带精度的 `CURRENT_TIMESTAMP` 更新，秒以下被截断，对账最小年龄（20 秒）因此有不到 1 秒的误差。
- 执行租约（默认 7 秒）不续租；结果事务遇到非租约类数据库异常时租约不会立即释放，只能等租约过期后由对账器补投，恢复较慢但可收敛。对账器仍在持有轮次行锁的事务内访问 Redis，但受等待上限约束：故障注入实测中，Redis 停机或挂起时的持锁从超过 23 秒降到约 3.4–3.9 秒（单次观测，见加固测试报告第 3、4 节）。把 Redis 访问移出行锁（拆事务）没有做，会改变“补投与事件同事务”的原子性；重新评估的触发条件是复测持锁仍明显超出等待上限。
- 补投或入队因超过等待上限被放弃后，滞留在 ioredis 离线队列或 socket 中的命令可能在 Redis 恢复后迟到成功。此时 job 照常被处理、工单正常开通，但已回滚的事务里没有 `EXECUTION_REQUEUED` 事件，审计时间线缺少这一条；入队迟到成功时则是先有 `ENQUEUE_FAILED`、随后直接出现尝试记录。两种情况都只开通一次（固定 jobId 与按工单的幂等键去重），故障注入实测中已出现前一种。
- Redis 整库故障（停机或挂起）时，请求先卡在上游的鉴权守卫（每个请求都读 Redis），到不了业务层：实测审批与 `/meta` 要么约 8–10 秒后返回 500，要么挂到客户端超时。等待上限只保证“鉴权已通过后”的入队与对账补投有界。挂起场景下，客户端超时并不等于操作未生效：Redis 恢复后服务端可能照常完成那次审批，重复审批会被既有的并发控制拒绝（2002 / 2003）。
- 执行租约不续租不会导致重复开通：启动时校验“调用超时 < 租约 < lockDuration / 2”；开通按工单幂等键（`ticket-<id>`）去重，模拟云对该键有唯一索引，租约过期后即使两个执行者并发调用也只有一台实例，较晚者的结果因租约令牌不匹配被整笔放弃。另外，axios 的 `timeout` 是 socket 空闲超时，逐字节慢速返回的厂商可能让单次调用超过调用超时，同样靠幂等键兜底。对接真实云时必须要求厂商支持幂等键，否则要先实现续租或围栏令牌；触发条件是接入真实云或出现重复开通证据。
- 命令事务提交后、入队前是有意保留的非原子窗口：入队失败只写 `ENQUEUE_FAILED`，由对账器补投，前提是至少有一个 worker 的对账器在线。上界约为“最小年龄 20 秒 + 扫描间隔 15 秒”；故障注入实测中，撤销 Redis 脚本权限后审批的工单在复位后约 24–26 秒开通（单次观测）。没有改成事务性 outbox；触发条件是实测补投延迟不可接受。
- 同 jobId 的旧 job 仍存活（等待、执行中、延迟）时保持原样，其 attempts 与 backoff 选项沿用旧值。自动尝试上限的权威是数据库里的 `max_attempts`：bull 多重试一次时，轮次已失败，抢占返回空而跳过，不调用开通接口。触发条件是出现由此导致的重复调用证据。
- 审计事件的“只追加”只在应用层保证：`TicketEventService` 只有追加方法，源码中没有更新或删除事件的路径；数据库层没有触发器或账号权限分离，隔离环境里各进程共用同一个高权限账号。触发条件是出现合规要求或引入第二个写入方。
- 工单接口限流为 `max(300, THROTTLE_LIMIT)` 次 / 60 秒（按 IP 计，含前端轮询）；模拟云接口跳过限流；其余接口沿用全局阈值（缺省 20 次 / 60 秒，隔离环境设为 600）。
- 前后端全量 lint 在未改动的上游文件上失败（后端 12 个文件、17 个错误；前端 37 个文件、62 个错误与 26 个警告），本项目不改上游文件，以“限定范围 lint 为 0、全量 lint 的问题文件集合不新增”作为验收口径。
- 主管能力依赖“员工 + 部门主管”双角色绑定（种子迁移按此分配菜单权限，演示数据亦如此）；只绑定 `res_manager` 的账号没有提交与重试权限。
- 前端以 vite dev server 运行，未提供生产构建的部署配置。
- 本 MVP 不支持生产运行。模拟云的生产禁开（`NODE_ENV=production` 且 `MOCK_CLOUD_ENABLED=true` 时 api 与 worker 拒绝启动）只防误配，不代表存在可用的生产开通配置：worker 唯一的 `CloudProvider` 实现只调用模拟云，接入真实云时须实现新的 `CloudProvider` 并重新评估这条规则。保护只认精确的 `production` 取值（去空白、不分大小写），`NODE_ENV` 未设置或取 `prod`、`staging` 等别名时不生效，属有意取舍。

## 16. 工程化交付演进（Route B：小而美独立系统 + 轻量 CLI 示例）

在 MVP 与加固版之后，为满足少量团队（1–20 人）可验证、可观测、安全与可部署交付，按 [ADR-001](adr-001-product-route-and-contracts.md) 选择了 Route B（保留全栈闭环并补齐生产基础设施与 CLI 示例），主要演进如下：

1. **安全与外部开通扩展点**：
   - `security/credential-vault.ts`：AES-256-GCM 多密钥版本（`kid`）凭据加解密与密钥轮换支持。
   - `security/ssrf-guard.ts`：拦截内网/环回/链路本地与云元数据（`169.254.0.0/16`、`fd00:ec2::254` 等），配合自定义 `lookup(all:true)` 防 DNS 重绑定与重定向绕过。
   - `worker/http-cloud-provider.client.ts`：受控外部 HTTP 开通驱动（`RES_PROVIDER_DRIVER=mock|http`），强制墙钟总超时、64KB 响应上限、禁止重定向与严格 schema 校验。
   - `domain/csv.ts`：增强前置空白及控制字符后的公式前缀转义；`ticket.controller.ts#export` 添加 `X-Content-Type-Options: nosniff`。
   - `ticket-command.service.ts`：新增单用户待审批（`PENDING_APPROVAL`）工单配额（`RES_MAX_PENDING_PER_USER`，默认 50，超限抛业务码 `2010`）与结构化 `ResLog` 日志。
2. **可观测与前端生命周期收口**：
   - `observability/res-metrics.service.ts` 与 `GET /api/res/ops/metrics`：提供核心业务计数器、worker 最近一次对账统计及进程内存快照。
   - 前端 `useLatestListRequest.ts` 与页面组件增加切换请求取消与卸载清理（`AbortController` + 序号去重）。
3. **生产容器编排、隔离、CLI 与架构图**：
   - `deploy/`（非 root API/Worker 容器、Nginx 反向代理与安全响应头）及 `scripts/deploy.sh`（冷启动构建、迁移、在线备份、SHA256 校验与无损回滚恢复）。
   - `examples/ticket-cli.mjs`：零依赖 Node 22 客户端命令行示例。
   - 独立可渲染 Mermaid 图表位于 `docs/architecture/diagrams/`（`system-architecture.mmd`、`request-provision-sequence.mmd`、`failure-recovery-flow.mmd`）。
4. **实测基准**：详见 [工程化基准实测报告](../validation/2026-12-01-engineering-metrics-report.md)（1/5/10 并发幂等提交与异步开通端到端实测）。
