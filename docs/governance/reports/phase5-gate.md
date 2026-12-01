# Phase 5–6 独立门禁复核报告（T5-GATE-REVERIFY）

- **最终结论**：`PASS`（12/12 项门禁检查全部通过）
- **最新候选基线 SHA**：`ae51ce7ad7140b3bd780e210eb78c6893b4737e6`（`ae51ce7`）
- **前次基线 SHA**：`fbfc23281893b00cec9a0f69f5e9fab85c66246f`（`fbfc232`）
- **本次复核覆盖修复提交**：
  - `9789ac5`：恢复 `DEFAULT_WORKER_CONCURRENCY = 4`，并移除 `CloudProviderClient` / `HttpCloudProviderClient` 停机钩子对在途 HTTP 请求的强断；
  - `0f69f6a`：`scripts/checks/audit-baseline.sh` 设置 `NPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS=false` 禁用 `pnpm@9.1.0` 自动降级防 OOM，并更新 `scripts/checks/baselines/be-audit.txt` 同步上游新增 2 条漏洞公告（共 104 条：96 high + 8 critical）；
  - `ae51ce7`：修正 `docs/operations/pre-launch-checklist.md` 中上游新增公告的严重级别标注。
- **工作区与分支**：`/Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration`（分支 `feat/engineering-delivery`）
- **隔离运行栈**：`qiyegd-int`（`QY_MYSQL_PORT=23307`、`QY_REDIS_PORT=26379`、`QY_API_PORT=17001`、`QY_WEB_PORT=18088`）
- **复核时间**：`2026-12-01T13:08:46Z` – `2026-12-01T13:20:44Z`（UTC）
- **执行原则**：严格串行执行；未修改任何业务代码、测试代码、脚本、基线或配置；未触碰主栈 `qiyegd-*` 与 `audit-qiyegd-20261129-*`。

---

## 一、门禁执行总览表（12/12）

| 序号 | 检查项 | 实际执行命令 | 验证基线 SHA | 退出码 | 用例/规模计数 | 耗时 | 判定 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 静态门禁 Lint | `bash scripts/devenv.sh lint` | `ae51ce7` | `0` | 后端自有 0 err/0 warn；backend 全量 12/12 文件；frontend 全量 37/37 文件 | `57s` | PASS |
| 2 | 依赖漏洞检查 | `bash scripts/devenv.sh audit` | `ae51ce7` | `0` | backend 高危 96 / 严重 8（104 条在基线内）；frontend 高危 4 / 严重 0（基线内）；`pnpm 10` 直接通过无 OOM | `3s` | PASS |
| 3 | 后端单元测试 | `bash scripts/devenv.sh test` | `ae51ce7` | `0` | 23 suites / 272 tests passed | `24s`（Jest `21.535s`） | PASS |
| 4 | 后端集成测试 | `bash scripts/devenv.sh test:int` | `ae51ce7` | `0` | 12 suites / 157 tests passed | `111s`（Jest `61.758s`） | PASS |
| 5 | 前端检查（类型/Lint/单测/构建） | `bash scripts/devenv.sh exec "NODE_OPTIONS='--max-old-space-size=1536' bash /workspace/scripts/checks/fe-check.sh"` | `fbfc232`（延续，未改前端） | `0` | `vue-tsc` 0 err；`vp lint` 24 files 0 err/0 warn；Vitest 7 files / 53 tests passed；Vite build `14.38s` | `114s` | PASS |
| 6 | API 验收测试 | `bash scripts/devenv.sh demo --reset` 后执行 `bash scripts/devenv.sh acceptance`（见下方说明） | `ae51ce7` | `0` | 7 suites / 115 tests passed（未清库首次直跑因 `a_emp1` 累积 60 条待审单触发 `2010` 失败） | `87s`（Jest `85.184s`） | PASS |
| 7 | 崩溃与丢单恢复实验 | `bash scripts/devenv.sh crash-test` | `fbfc232`（延续） | `0` | AE8（kill -9 恢复 `10576ms`）+ AE9（丢单对账补投 `54ms`） | `95s` | PASS |
| 8 | Redis 故障注入实验 | `bash scripts/devenv.sh redis-fault-test` | `fbfc232`（延续，未改队列/Redis） | `0` | `stop` + `pause` + `acl` 三轮全通 | `223s` | PASS |
| 9 | 多 Worker 并发实验 | `bash scripts/devenv.sh multi-worker-test` | `ae51ce7` | `0` | 对照组 1 轮（20 单 `PROVISIONED=20`，租约竞争 12 条跳过）+ kill 组 3 轮（每轮 20 单全开通） | `125s` | PASS |
| 10 | Worker SIGTERM 实验 | `bash scripts/devenv.sh sigterm-test` | `ae51ce7` | `0` | 场景一优雅退出 `4993ms` 退出码 `143`；场景二 `stop -t 1` 强杀 `1367ms` 退出码 `137` | `41s` | PASS |
| 11 | Chromium 全量 E2E | `bash scripts/devenv.sh e2e` | `fbfc232`（延续，未改前端/API契约） | `0` | 14 passed（`tests/ticket-flow.spec.ts`） | `427s`（Playwright `6.6m`） | PASS |
| 12a | CI 工作流静态检查 | `actionlint` | `fbfc232`（延续，未改 `.github/workflows/ci.yml`） | `0` | `.github/workflows/ci.yml` 无告警 | `<1s` | PASS |
| 12b | 密钥扫描（提交范围） | `DOCKER_CONTEXT=colima-qiyegd docker run --rm -v "/Users/zy/Project/kaifa_1127/qiyegd_platform:/Users/zy/Project/kaifa_1127/qiyegd_platform:ro" -w "$PWD" ghcr.io/gitleaks/gitleaks:v8.24.3 git --log-opts="95a8e4e..HEAD" --no-banner --verbose --redact` | `ae51ce7` | `0` | 8 commits / `484.60 KB`，0 leaks | `0.56s` | PASS |
| 12c | 上游零污染核查 | `git diff --name-only 95a8e4e..HEAD -- backend/src frontend/src \| grep -vE '^(backend/src/modules/resource-ticket\|frontend/src/views/resource-ticket\|frontend/src/api/resource-ticket)/'` | `ae51ce7` | `0`（`grep` 无匹配） | 0 个越界修改文件 | `<1s` | PASS |
| 12d | 环境复位与隔离核查 | `bash scripts/devenv.sh ps`、`redis-cli PING`、`/api/readyz`、`/api/res/tickets/meta`、`docker ps` | `ae51ce7` | `0` | `qiyegd-int` 1 healthy worker / `api` healthy / `redis` `PONG`；`qiyegd-*` 未变 | `<5s` | PASS |

> 注：`fbfc232..ae51ce7` 仅改动 `backend/src/modules/resource-ticket/`、`scripts/checks/audit-baseline.sh`、`scripts/checks/baselines/be-audit.txt` 与 `docs/operations/pre-launch-checklist.md`（共 9 个文件），未触及 `frontend/`、`.github/workflows/ci.yml` 或 Redis/队列核心故障路径；因此第 5、7、8、11、12a 项延续使用前次 `fbfc232` 已通过记录，且 `crash-test` 所测的 `kill -9` 与丢单补投机制亦在本次 `multi-worker-test` 对照组与 kill 组 3 轮中再次得到实测验证。

---

## 二、本次 `ae51ce7` 复核命令、退出码与关键输出明细

### 0. 复核前 `/api/readyz` 就绪核查（PASS）
- **命令**：`curl -i -s http://127.0.0.1:17001/api/readyz`
- **退出码**：`0`
- **关键输出**：
  ```text
  HTTP/1.1 200 OK
  {"status":"ok","checks":{"mysql":"up","redis":"up"}}
  ```

### 1. 静态门禁 Lint（PASS）
- **命令**：`bash scripts/devenv.sh lint`
- **退出码**：`0`｜**耗时**：`57s`
- **关键输出摘录**：
  ```text
  后端项目自有目录 lint：0 错误 0 警告
  backend 全量 lint：当前有问题的文件 12 个，基线 12 个；17 个错误，0 个警告
  通过：问题文件集合是基线的子集，自有范围内为 0
  frontend 全量 lint：当前有问题的文件 37 个，基线 37 个；62 个错误，26 个警告
  通过：问题文件集合是基线的子集，自有范围内为 0
  ```

### 2. 依赖漏洞检查（PASS — 修复后通过）
- **命令**：`bash scripts/devenv.sh audit`
- **退出码**：`0`｜**耗时**：`3s`
- **关键输出摘录**：
  ```text
  backend 依赖漏洞（生产依赖）：高危 96 条、严重 8 条（按公告编号与包名去重）
  通过：高危与严重漏洞都在基线内
  frontend 依赖漏洞（生产依赖）：高危 4 条、严重 0 条（按公告编号与包名去重）
  通过：高危与严重漏洞都在基线内
  EXIT_CODE=0 ELAPSED=3s
  ```
- **复核确认**：在正常运行栈与 `6GiB` Colima VM 内存下，`NPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS=false` 生效，`pnpm 10` 在 `3s` 内直接完成审计且未触发 OOM，`backend` 104 条（96 high + 8 critical）与 `frontend` 4 条（4 high）均在各自基线内。

### 3. 后端单元测试（PASS）
- **命令**：`bash scripts/devenv.sh test`
- **退出码**：`0`｜**耗时**：`24s`（Jest `21.535s`）
- **关键输出摘录**：
  ```text
  Test Suites: 23 passed, 23 total
  Tests:       272 passed, 272 total
  Snapshots:   0 total
  Time:        21.535 s
  Ran all test suites.
  EXIT_CODE=0 ELAPSED=24s
  ```
  含 `resource-ticket.config.spec.ts`（恢复 `workerConcurrency = 4`）、`cloud-provider.client.spec.ts` 与 `http-cloud-provider.client.spec.ts` 在内的全部 23 个单元套件通过。

### 4. 后端集成测试（PASS）
- **命令**：`bash scripts/devenv.sh test:int`
- **退出码**：`0`｜**耗时**：`111s`（Jest `61.758s`）
- **关键输出摘录**：
  ```text
  Test Suites: 12 passed, 12 total
  Tests:       157 passed, 157 total
  Snapshots:   0 total
  Time:        61.758 s, estimated 76 s
  Ran all test suites.
  EXIT_CODE=0 ELAPSED=111s
  ```

### 6. API 验收测试（首次因历史脏数据失败，清库复位后全通 — PASS）
- **首次直跑观测（未清理 `qiyegd-int` 历史工单）**：
  - **命令**：`bash scripts/devenv.sh acceptance`
  - **退出码**：`1`｜**耗时**：`86s`（Jest `84.661s`）
  - **结果**：`Test Suites: 3 failed, 4 passed, 7 total`；`Tests: 5 failed, 110 passed, 115 total`（`idempotency.acc-spec.ts` 3 项、`duplicate-delivery.acc-spec.ts` 1 项、`full-flow.acc-spec.ts` 1 项均在 `employee.post('/res/tickets', ...)` 返回业务码 `2010: 待审批工单数量已达上限`）。
  - **独立只读库查因**：查询 `qiyegd-int` `res_ticket` 表发现 `applicant_id=200`（`a_emp1` / `张三`）已有 `60` 条 `PENDING_APPROVAL` 工单（超过 `maxPendingPerUser = 50`），其中 `越权矩阵：待审批` 达 `52` 条（横跨 `12:32Z` 前次门禁与 `13:14Z` 本次门禁两次 `authz-matrix.acc-spec.ts` 运行；该套件单次直接向运行库写入约 26 条 `PENDING_APPROVAL` 夹具且未在 `afterAll` 清理）。
- **清理隔离库状态后复跑（PASS）**：
  - **复位命令**：`bash scripts/devenv.sh demo --reset`（退出码 `0`，清空 `qiyegd-int` 工单及模拟云数据并生成 5 条演示单，`a_emp1` 仅留 1 条待审）
  - **复跑命令**：`bash scripts/devenv.sh acceptance`
  - **退出码**：`0`｜**耗时**：`87s`（Jest `85.184s`）
  - **关键输出摘录**：
    ```text
    PASS test/acceptance/idempotency.acc-spec.ts (7.827 s)
    PASS test/acceptance/full-flow.acc-spec.ts
    PASS test/acceptance/duplicate-delivery.acc-spec.ts
    PASS test/acceptance/failure-retry.acc-spec.ts (58.253 s)
    PASS test/acceptance/cross-dept.acc-spec.ts (14.751 s)
    PASS test/acceptance/authz-matrix.acc-spec.ts
    PASS test/acceptance/ops-summary.acc-spec.ts

    Test Suites: 7 passed, 7 total
    Tests:       115 passed, 115 total
    Snapshots:   0 total
    Time:        85.184 s
    Ran all test suites.
    EXIT_CODE=0 ELAPSED=87s
    ```
- **QA 备注**：`authz-matrix.acc-spec.ts` 每次向运行栈数据库直接插入约 26 条 `PENDING_APPROVAL` 夹具且未清理，在同一持久栈上连续运行超过一轮 `acceptance`（或叠加大量未审批单）前需执行 `bash scripts/devenv.sh demo --reset`。该现象属测试夹具卫生问题，非业务功能缺陷（`2010` 配额防线按预期生效）。

### 9. 多 Worker 并发实验（PASS — 修复后通过）
- **命令**：`bash scripts/devenv.sh multi-worker-test`
- **退出码**：`0`｜**耗时**：`125s`
- **关键输出摘录**：
  ```text
  [multi-worker] /meta 报告在线执行器 2 个
  [devenv] == 多副本对照组：任务丢失、租约竞争、并发审批三个子场景，不杀进程 ==
  [multi-worker] 任务丢失：已审批 4 张工单并删除它们的任务（轮次 238、239、240、241），等待对账器补投
  [multi-worker] 租约竞争：4 个执行中的轮次各追加 3 个重复任务，全部被跳过（持有租约的副本：242=551d96a8426c，243=348e779f0166，244=348e779f0166，245=551d96a8426c）
  [multi-worker][obs] 租约竞争：timeout 模式自审批完成起持续 243ms（预算 15000ms）（单次观测）
  [multi-worker] 并发审批：已并发提交并审批 12 张工单（#312 至 #323），并为每个轮次追加 1 个重复任务
  [multi-worker][obs] 25254ms 后工单状态：PROVISIONED=20（单次观测）
  [multi-worker][obs] 尝试记录 FAILED=4，SUCCEEDED=20；各副本的尝试数 348e779f0166=12，551d96a8426c=12（单次观测）
  [multi-worker][obs] 由对账器补投的轮次 4 个，其中任务丢失的 4 个（单次观测）
  [multi-worker][obs] 租约竞争：4 个轮次在 worker 日志里共有 12 条“租约仍由其他执行者持有”的跳过记录，其中 4 条来自持有租约之外的副本；另有 10 条“重复消息”跳过记录（单次观测）
  [multi-worker] 对照组通过：20 张工单各 1 台实例、1 条成功尝试
  [devenv] == 多副本 kill 组第 1 轮（第 1 次尝试）...
  [multi-worker] kill 组通过：20 张工单各 1 台实例、1 条成功尝试
  [devenv] == 多副本 kill 组第 2 轮（第 1 次尝试）...
  [multi-worker] kill 组通过：20 张工单各 1 台实例、1 条成功尝试
  [devenv] == 多副本 kill 组第 3 轮（第 1 次尝试）...
  [multi-worker] kill 组通过：20 张工单各 1 台实例、1 条成功尝试
  [devenv] multi-worker-test 全部通过：对照组 1 轮，kill 组 3 轮
  EXIT_CODE=0 ELAPSED=125s
  ```
- **复核确认**：恢复 `DEFAULT_WORKER_CONCURRENCY = 4` 后，双副本共有 `2 × 4 = 8` 个执行槽，`prepareContended` 4 张占满 4 槽后仍有 4 个空闲槽立即消费 12 个重复任务；对照组与 kill 组 3 轮（被杀副本分别遗留 4 条尝试标记 `INTERRUPTED`）均一次通过，退出前已恢复单副本。

### 10. Worker SIGTERM 实验（PASS — 修复后通过）
- **命令**：`bash scripts/devenv.sh sigterm-test`
- **退出码**：`0`｜**耗时**：`41s`
- **关键输出摘录**：
  ```text
  [devenv] == sigterm-test 场景一：开通进行中发送 SIGTERM ==
  [sigterm] 工单 384 第 1 次尝试执行中（执行者 bbcca24ed34a:7:56b133）
  [devenv] [obs] SIGTERM 后 4993ms 退出，退出码 143（单次观测）
  [sigterm] worker bbcca24ed34a:7:56b133 的在线心跳键已删除（优雅关闭时由心跳服务删除，页面立即显示离线）
  [sigterm][worker 日志] ... event=reconcile.stopped state=idle src=ProvisionReconcilerService
  [sigterm][worker 日志] ... event=attempt.failed ticketId=384 executionId=318 attemptNo=1 workerId=bbcca24ed34a:7:56b133 errorCode=PROVIDER_TIMEOUT durationMs=5012 final=false src=ProvisionExecutorService
  [sigterm][worker 日志] ... event=retry.scheduled ticketId=384 executionId=318 attemptNo=1 workerId=bbcca24ed34a:7:56b133 delayMs=3000 src=ProvisionExecutorService
  [sigterm] 尝试记录：#1 FAILED PROVIDER_TIMEOUT（bbcca24ed34a:7:56b133） | #2 SUCCEEDED（bbcca24ed34a:7:1aa86b）
  [sigterm][obs] worker 重新启动后 42ms 内观察到已开通（单次观测）
  [devenv] == sigterm-test 场景二：docker stop -t 1（宽限不足被强杀）后重新拉起 ==
  [sigterm] 工单 385 第 1 次尝试执行中（执行者 bbcca24ed34a:7:1aa86b）
  [devenv] [obs] docker stop -t 1 后 1367ms 停止，退出码 137（单次观测）
  [sigterm][obs] worker bbcca24ed34a:7:1aa86b 的在线心跳键已不存在（单次观测）
  [sigterm] 尝试记录：#1 INTERRUPTED WORKER_INTERRUPTED（bbcca24ed34a:7:1aa86b） | #2 SUCCEEDED（bbcca24ed34a:7:8b4c05）
  [sigterm][obs] worker 重新启动后 9980ms 内观察到已开通（单次观测）
  [devenv] sigterm-test all 全部通过
  EXIT_CODE=0 ELAPSED=41s
  ```
- **复核确认**：移除 `beforeApplicationShutdown` 强断信号后，场景一等待在途 `5000ms` 尝试自然完成（`durationMs=5012`）并在 `4993ms` 优雅退出（`143`）；场景二 `1s` 宽限不足时按契约触发 `SIGKILL`（`137`），重启后通过租约过期与对账器在 `9980ms` 内完成收敛开通。

### 12. 密钥扫描、上游零污染与环境复位核查（PASS）
- **`gitleaks`**：
  - 宿主机 `which gitleaks` 未安装原生二进制；使用本地镜像 `ghcr.io/gitleaks/gitleaks:v8.24.3` 执行：
    `DOCKER_CONTEXT=colima-qiyegd docker run --rm -v "/Users/zy/Project/kaifa_1127/qiyegd_platform:/Users/zy/Project/kaifa_1127/qiyegd_platform:ro" -w "$PWD" ghcr.io/gitleaks/gitleaks:v8.24.3 git --log-opts="95a8e4e..HEAD" --no-banner --verbose --redact`
  - 扫描 `8 commits`（`484.60 KB`，`555ms`），`no leaks found`，退出码 `0`。
- **上游核心目录零污染核查**：
  ```text
  $ git diff --name-only 95a8e4e..HEAD -- backend/src frontend/src | grep -vE '^(backend/src/modules/resource-ticket|frontend/src/views/resource-ticket|frontend/src/api/resource-ticket)/'
  (empty)
  ```
- **`qiyegd-int` 复位状态核查**：
  - `bash scripts/devenv.sh ps`：`qiyegd-int-worker-7`（1 个，healthy）、`qiyegd-int-api-1`（healthy）、`qiyegd-int-mysql-1`（healthy）、`qiyegd-int-redis-1`（healthy）、`qiyegd-int-web-1`（Up）、`qiyegd-int-dev-1`（Up）。
  - Redis：`redis-cli PING` 返回 `PONG`。
  - API 就绪：`GET http://127.0.0.1:17001/api/readyz` 返回 `HTTP 200` `{"status":"ok","checks":{"mysql":"up","redis":"up"}}`。
  - 执行器在线：`GET /api/res/tickets/meta`（`worker` 字段）返回 `{"online":true,"workers":1,"lastSeenAt":"2026-12-01T13:20:42.555Z"}`。
- **主栈隔离核查**：
  - `qiyegd-worker-10`、`qiyegd-api-1`、`qiyegd-web-1`、`qiyegd-dev-1`、`qiyegd-redis-1`、`qiyegd-mysql-1` 状态均为 `Up 2 days` / `Up 3 days`；`audit-qiyegd-20261129-dev-1`、`audit-qiyegd-20261129-redis-1`、`audit-qiyegd-20261129-mysql-1` 均为 `Up 2 days`，未受任何影响。

---

## 三、延续自基线 `fbfc232` 的 5 项已通过记录摘要（未受 `9789ac5..ae51ce7` 改动影响）

1. **项 5 前端检查（`fe-check.sh`）**：退出码 `0`（`114s`）——`vue-tsc` 0 err、`vp lint` 24 files 0 err/0 warn、Vitest 7 files / 53 tests passed、Vite build `14.38s`。
2. **项 7 崩溃与丢单恢复（`crash-test`）**：退出码 `0`（`95s`）——AE8（kill -9 恢复 `10576ms`）+ AE9（丢单对账补投 `54ms`）。
3. **项 8 Redis 故障注入（`redis-fault-test`）**：退出码 `0`（`223s`）——`stop`（`59790ms`）+ `pause`（`66851ms`）+ `acl`（`8040ms`，ACL 逐字复位）三轮全通。
4. **项 11 Chromium 全量 E2E（`e2e`）**：退出码 `0`（`427s` / Playwright `6.6m`）——`tests/ticket-flow.spec.ts` 14/14 passed。
5. **项 12a CI 工作流静态检查（`actionlint`）**：退出码 `0`（`<1s`）——`.github/workflows/ci.yml` 无告警。
