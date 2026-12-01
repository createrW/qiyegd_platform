# Phase 7 生产容器构建、加密凭据闭环与备份恢复演练报告（T7-PROD）

- **最终结论**：`PASS`（构建修复、非 root 加固、Nginx 反代、`MOCK_CLOUD_ENABLED=true` fail-fast、`HttpCloudProviderClient` + AES-256-GCM 受控桩开通闭环、以及 `backup` / 破坏 / `rollback` / `migrate` / `restore` 无损恢复全部实测通过）
- **基线 SHA**：`785537918284e66c641c13a7bca58276896708d2`（`7855379`）
- **工作区与分支**：`/Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration`（分支 `feat/engineering-delivery`）
- **演练隔离项目**：`qiyegd-prod-smoke`（`QY_PROD_API_PORT=28001`、`QY_PROD_WEB_PORT=28080`、`DOCKER_CONTEXT=colima-qiyegd`）
- **实测授权修复文件**（均为实测暴露的构建/冷启动阻塞缺陷，未触及任何业务或上游代码）：
  - `deploy/Dockerfile.backend`
  - `scripts/deploy.sh`
- **脱敏声明**：演练期间所有随机口令、JWT 密钥、AES-256-GCM 主密钥、密文与 Bearer Token 均只写入 `/tmp/qiyegd-prod-*.env` 与 `/tmp/qiyegd-prod-stub-token`（演练结束已彻底删除），本报告严禁且不包含任何明文密钥、口令、Token 或密文。

---

## 一、演练总览表

| 阶段 | 检查项 | 退出码 | 耗时 | 核心实测结果 | 判定 |
| --- | --- | --- | --- | --- | --- |
| 0 | 暂停 `qiyegd-int` 运行时腾出 Colima 6GiB 内存 | `0` | ~11s | `api`/`worker`/`web` 停止，`MemTotal=6197452800`（4 CPUs） | PASS |
| 1a | 生产镜像构建（首次暴露缺陷修复后复建） | `0` | `68s` | `qiyegd/backend:prod`（`728MB`）、`qiyegd/web:prod`（`87.9MB`） | PASS |
| 1b | 干净冷启动 `deploy.sh up` + `migrate`（修复冷启动时序后） | `0` | `25s` + `3s` = `28s` | `api`/`worker`/`mysql`/`redis`/`web` 全起，`up` 内完成 6 个迁移 | PASS |
| 1c | `MOCK_CLOUD_ENABLED=true` 生产 fail-fast 负向检查 | `1` / `1` | ~5s | `node dist/main.js` 与 `node dist/worker.js` 均非零退出并拒绝启动 | PASS |
| 2a | 非 root 运行与镜像纯净度核查 | `0` | <2s | `api`/`worker` 均以 `node(uid=1000)` 运行；`/app` 无 `src/`、`test/`、`.env*` | PASS |
| 2b | Nginx 静态托管、安全头、反代与产物纯净度 | `0` | <2s | `/` `200` 含三大安全头；`/api/readyz` `200`；`/api-docs` `404`；0 处 `nest-admin-api.pages.dev` | PASS |
| 2c | `HttpCloudProviderClient` + AES-256-GCM 开通闭环与指标递增 | `0` | ~16s | 工单 `id=1` `PROVISIONED`（`vm-prod-101` / `10.88.0.101`），`metrics` 真实递增 | PASS |
| 3a | `deploy.sh backup`（MySQL + Redis 快照 + SHA-256） | `0` | `1s` | 生成 `mysql.sql.gz` 与 Redis 快照，`SHA256SUMS` 5/5 `OK` | PASS |
| 3b | 破坏数据 + `rollback --confirm-rollback` + `migrate` + `restore` | `0` | `4s` + `4s` + `2s` | 4 张核心表清零且迁移回退至 5 条后，`restore` 2s 100% 无损复原 | PASS |
| 4 | 清理 `qiyegd-prod-smoke` 并恢复 `qiyegd-int` | `0` | ~20s | 临时容器/卷/备份/密钥文件全清；`qiyegd-int` `/api/readyz` `200`；主栈未变 | PASS |

---

## 二、实测发现并修复的部署/构建缺陷（根因与验证）

本次实测在未预先修改的情况下直接运行生产构建与冷启动，真实暴露并修复了以下 3 处阻塞性缺陷（仅修改 `deploy/Dockerfile.backend` 与 `scripts/deploy.sh`）：

### 1. `deploy/Dockerfile.backend` `builder` 阶段缺失 `COPY types ./types`（导致生产构建失败）
- **实测报错**（命令：`DOCKER_CONTEXT=colima-qiyegd docker compose -p qiyegd-prod-smoke -f deploy/docker-compose.prod.yml --env-file /tmp/qiyegd-prod-smoke.env build`，退出码 `1`）：
  ```text
  src/modules/resource-ticket/ticket.controller.ts:201:33 - error TS2304: Cannot find name 'IAuthUser'.
  src/modules/sse/sse.controller.ts:48:42 - error TS2339: Property 'accessToken' does not exist on type 'FastifyRequest<...>'.
  src/shared/logger/logger.service.ts:34:31 - error TS2769: No overload matches this call.
  Found 56 error(s).
  target api: failed to solve: process "/bin/sh -c pnpm build" did not complete successfully: exit code: 1
  ```
- **根因**：`backend/types/` 下的 `global.d.ts`（定义 `IAuthUser`）、`module.d.ts`（扩展 `FastifyRequest.accessToken`）与 `utils.d.ts`（定义 `RecordNamePaths`）参与 TypeScript 编译，但 `Dockerfile.backend` 的 `builder` 阶段仅复制了 `tsconfig*.json` 与 `src/`，遗漏了 `types/`。
- **修复**：在 `deploy/Dockerfile.backend` `builder` 阶段 `COPY src ./src` 前增加 `COPY types ./types`。

### 2. `deploy/Dockerfile.backend` `runtime` 阶段缺失基础迁移 SQL 文件（阻塞首次 `migrate`）
- **根因**：首个迁移 `backend/src/migrations/1707996695540-initData.ts` 在模块加载期执行 `fs.readFileSync(path.join(__dirname, '../../deploy/sql/nest_admin.sql'), 'utf8')`，编译后对应运行时路径 `/app/deploy/sql/nest_admin.sql`。原 `Dockerfile.backend` 仅复制了 `package.json`、`node_modules` 与 `dist`，未复制 `deploy/sql/nest_admin.sql`，会导致空库首次执行 `migrate` 或 `rollback` 立即报 `ENOENT`。
- **修复**：在 `deploy/Dockerfile.backend` `runtime` 阶段补充 `COPY --chown=node:node deploy/sql/nest_admin.sql ./deploy/sql/nest_admin.sql`（仍严禁复制 `src/`、`test/` 与 `.env*`）。
- **验证**：重建后 `qiyegd/backend:prod`（`728MB`）与 `qiyegd/web:prod`（`87.9MB`）在 `68s` 内一次通过，后续 `migrate` 顺利读取并执行全量 6 个迁移。

### 3. `scripts/deploy.sh` `cmd_up` 未在启动 `api`/`worker` 前执行幂等迁移（阻塞空库冷启动）
- **实测报错**（命令：`bash scripts/deploy.sh --project qiyegd-prod-smoke --env prod --env-file /tmp/qiyegd-prod-smoke.env up`，退出码 `1`）：
  ```text
  dependency failed to start: container qiyegd-prod-smoke-api-1 is unhealthy
  ```
  容器日志 `docker logs qiyegd-prod-smoke-api-1`：
  ```text
  QueryFailedError: Table 'qiyegd.sys_task' doesn't exist
    code: 'ER_NO_SUCH_TABLE', errno: 1146, sqlMessage: "Table 'qiyegd.sys_task' doesn't exist"
  ```
- **根因**：在全新空库上，`docker-compose.prod.yml` 的 `api` 与 `worker` 仅 `depends_on` `mysql`/`redis` 健康，而 `migrate` 属于 `profiles: ['migrate']` 不会自动运行。`api` 启动时 `TaskService` 在 `onModuleInit` 阶段查询 `sys_task`，因表尚未创建而崩溃重启并变为 `unhealthy`，导致依赖 `api: service_healthy` 的 `web` 启动失败。
- **修复**：调整 `scripts/deploy.sh` 的 `cmd_up()` 编排时序：先 `compose build` 与 `compose up -d mysql redis`，等待数据库就绪后执行幂等迁移 `compose --profile migrate run --rm migrate`，再执行 `compose up -d --no-build` 启动 `api`/`worker`/`web`。
- **验证**：`down --volumes` 清空卷后重新执行 `up` + `migrate` 一次成功。

---

## 三、分步实测命令、退出码与脱敏输出明细

### Step 0：暂停集成栈运行时容器
- **命令**：
  ```bash
  DOCKER_CONTEXT=colima-qiyegd docker info --format 'MemTotal={{.MemTotal}} CPUs={{.NCPU}}'
  DOCKER_CONTEXT=colima-qiyegd docker compose -p qiyegd-int -f docker-compose.yml stop api worker web
  ```
- **退出码**：`0`
- **关键输出**：
  ```text
  MemTotal=6197452800 CPUs=4
  ✔ Container qiyegd-int-worker-7 Stopped  0.7s
  ✔ Container qiyegd-int-web-1    Stopped 10.3s
  ✔ Container qiyegd-int-api-1    Stopped  0.2s
  ```

### Step 1：生产镜像构建、干净启动计时与 Fail-Fast 负向检查

1. **生产镜像构建（修复后）**
   - **命令**：
     ```bash
     DOCKER_CONTEXT=colima-qiyegd docker compose -p qiyegd-prod-smoke -f deploy/docker-compose.prod.yml --env-file /tmp/qiyegd-prod-smoke.env build
     ```
   - **退出码**：`0`｜**耗时**：`68s`
   - **关键输出**：
     ```text
     ✔ Image qiyegd/backend:prod Built  67.0s
     ✔ Image qiyegd/web:prod     Built  67.1s
     REPOSITORY       TAG                       SIZE
     qiyegd/backend   prod                      728MB
     qiyegd/web       prod                      87.9MB
     ```

2. **干净冷启动计时（`up` + `migrate`）**
   - **命令**：
     ```bash
     bash scripts/deploy.sh --project qiyegd-prod-smoke --env prod --env-file /tmp/qiyegd-prod-smoke.env down --volumes
     t0=$(date +%s)
     bash scripts/deploy.sh --project qiyegd-prod-smoke --env prod --env-file /tmp/qiyegd-prod-smoke.env up
     t1=$(date +%s)
     bash scripts/deploy.sh --project qiyegd-prod-smoke --env prod --env-file /tmp/qiyegd-prod-smoke.env migrate
     t2=$(date +%s)
     ```
   - **退出码**：`0`｜**耗时**：`up` `25s`（含依赖启动、6 个初始化迁移执行及服务健康检查就绪）、`migrate` `3s`（幂等复检）、合计 `28s`
   - **关键输出**：
     ```text
     NAME                         IMAGE                 SERVICE   STATUS
     qiyegd-prod-smoke-api-1      qiyegd/backend:prod   api       Up 6 seconds (healthy)
     qiyegd-prod-smoke-mysql-1    mysql:8.4.13          mysql     Up 20 seconds (healthy)
     qiyegd-prod-smoke-redis-1    redis:7.4.12-alpine   redis     Up 20 seconds (healthy)
     qiyegd-prod-smoke-web-1      qiyegd/web:prod       web       Up Less than a second (health: starting)
     qiyegd-prod-smoke-worker-1   qiyegd/backend:prod   worker    Up 6 seconds (healthy)
     ...
     No migrations are pending
     UP_ELAPSED=25s MIGRATE_ELAPSED=3s TOTAL_ELAPSED=28s
     ```

3. **Fail-Fast 负向测试（`NODE_ENV=production` + `MOCK_CLOUD_ENABLED=true` + 37 位随机 `MOCK_CLOUD_TOKEN`）**
   - **命令**：
     ```bash
     DOCKER_CONTEXT=colima-qiyegd docker run --rm --network qiyegd-prod-smoke_default --env-file /tmp/qiyegd-prod-failfast.env qiyegd/backend:prod node dist/main.js
     DOCKER_CONTEXT=colima-qiyegd docker run --rm --network qiyegd-prod-smoke_default --env-file /tmp/qiyegd-prod-failfast.env qiyegd/backend:prod node dist/worker.js
     ```
   - **退出码**：`api` 退出码 `1`、`worker` 退出码 `1`
   - **关键输出**：
     ```text
     [Nest] 6  - 12/01/2026, 9:31:45 PM   ERROR [ExceptionHandler] Error: [resource-ticket] NODE_ENV=production 时不允许开启模拟云（MOCK_CLOUD_ENABLED=true），拒绝启动：本 MVP 不支持生产运行，请关闭 MOCK_CLOUD_ENABLED 或改在非生产环境运行
     FAILFAST_API_EXIT=1
     event=worker.startup_failed errorClass=Error errorMessage="[resource-ticket] NODE_ENV=production 时不允许开启模拟云（MOCK_CLOUD_ENABLED=true），拒绝启动：本 MVP 不支持生产运行，请关闭 MOCK_CLOUD_ENABLED 或改在非生产环境运行" src=WorkerBootstrap
     FAILFAST_WORKER_EXIT=1
     ```

### Step 2：受控 HTTP Provider 桩与生产全栈验证

1. **启动受控 HTTP Provider 桩（`prod-http-stub`）**
   - 在 `qiyegd-prod-smoke_default` 网络内启动 `node:22.22.2-bookworm-slim` 容器 `prod-http-stub` 监听 `:19090`，校验 `Authorization: Bearer <REDACTED>` 恒定时间精确匹配，并按 `idempotencyKey` 幂等返回 `{ instanceId, privateIp, existing }`。
   - **启动日志**：`[stub] listening on :19090`

2. **非 root 运行与容器目录纯净度检查**
   - **命令**：
     ```bash
     DOCKER_CONTEXT=colima-qiyegd docker exec qiyegd-prod-smoke-api-1 sh -c 'echo "user=$(id -un) uid=$(id -u)"; ls -la /app; find /app -maxdepth 2 \( -name "src" -o -name "test" -o -name ".env*" \) -print'
     DOCKER_CONTEXT=colima-qiyegd docker exec qiyegd-prod-smoke-worker-1 sh -c 'echo "user=$(id -un) uid=$(id -u)"; ls -la /app; find /app -maxdepth 2 \( -name "src" -o -name "test" -o -name ".env*" \) -print'
     ```
   - **退出码**：`0`
   - **关键输出**：
     - `api`：`user=node uid=1000`；`/app` 仅含 `deploy`、`dist`、`logs`、`node_modules`、`package.json`、`public`；`find` 无输出（0 个 `src/`、`test/`、`.env*`）。
     - `worker`：`user=node uid=1000`；`/app` 目录一致；`find` 无输出。

3. **Nginx 静态前端、安全头、反代与产物纯净度**
   - **命令**：
     ```bash
     curl -sI http://127.0.0.1:28080/
     curl -s -w '\nHTTP_STATUS=%{http_code}\n' http://127.0.0.1:28080/api/readyz
     curl -s -w '\nHTTP_STATUS=%{http_code}\n' http://127.0.0.1:28001/api/readyz
     curl -s -o /dev/null -w 'API_DOCS_STATUS=%{http_code}\n' http://127.0.0.1:28001/api-docs
     DOCKER_CONTEXT=colima-qiyegd docker exec qiyegd-prod-smoke-web-1 sh -c 'grep -rl "nest-admin-api.pages.dev" /usr/share/nginx/html/assets || echo "ZERO_MATCHES_IN_ALL_BUILT_ASSETS"'
     ```
   - **退出码**：`0`
   - **关键输出**：
     ```text
     HTTP/1.1 200 OK
     Server: nginx
     X-Content-Type-Options: nosniff
     X-Frame-Options: SAMEORIGIN
     Referrer-Policy: strict-origin-when-cross-origin

     {"status":"ok","checks":{"mysql":"up","redis":"up"}}
     HTTP_STATUS=200 (28080 & 28001)
     API_DOCS_STATUS=404
     JS_FILES_COUNT=67
     NEST_ADMIN_PAGES_DEV_HITS=0
     ZERO_MATCHES_IN_ALL_BUILT_ASSETS
     ```

4. **AES-256-GCM 密文凭据 + `HttpCloudProviderClient` 业务闭环与运维指标递增**
   - 演练配置采用 `RES_PROVIDER_DRIVER=http`、`RES_PROVIDER_BASE_URL=http://prod-http-stub:19090`、`RES_PROVIDER_ALLOW_HTTP=true`、`RES_PROVIDER_ALLOW_PRIVATE_CIDRS=172.16.0.0/12,10.0.0.0/8,192.168.0.0/16`、`RES_MASTER_KEYS=k1:<REDACTED>`、`RES_MASTER_KEY_ACTIVE=k1`、`RES_PROVIDER_TOKEN_ENC=enc:v1:k1:<REDACTED>`。
   - 经由临时脚本 `/tmp/qiyegd-prod-drill.mjs`（执行后立即删除）在生产 MySQL 写入部门 `101`（`研发一部`）及 3 个随机强口令临时用户（`smoke_emp` 角色 `100`、`smoke_mgr` 角色 `100/101`、`smoke_adm` 角色 `1`），全部请求通过 Nginx 入口 `http://127.0.0.1:28080/api/` 完成：
     1. 管理员登录并采集 `GET /api/res/ops/metrics` 基线；
     2. 员工从生产 Redis 读取图形验证码登录并提交工单（`ticketId=1`，`PENDING_APPROVAL`）；
     3. 主管登录审批通过（`PROVISIONING`）；
     4. Worker 通过 `HttpCloudProviderClient` 解密 `enc:v1:k1:<REDACTED>` 携带 `Bearer <REDACTED>` 调用 `prod-http-stub` 开通成功；
     5. 管理员再次查询 `GET /api/res/ops/metrics` 验证指标递增。
   - **关键输出摘录**：
     ```text
     [drill] METRICS_BEFORE: requestsTotal=1, tickets.PROVISIONED=0, workers.online=1, provisionAttemptsTotal=[], provisionLatencyMs.sampleCount=0
     [drill] submitted ticketId=1 status=PENDING_APPROVAL version=1
     [drill] approved ticketId=1 status=PROVISIONING
     [stub]  provisioned key=ticket-1 ticketId=1 spec=small os=debian-12 instanceId=vm-prod-101 privateIp=10.88.0.101
     [drill] METRICS_AFTER:  requestsTotal=34, tickets.PROVISIONED=1, workers.online=1, provisionAttemptsTotal=[{"outcome":"SUCCEEDED","errorCode":"NONE","count":1}], provisionLatencyMs={"sampleCount":1,"windowSize":1,"p50Ms":54,"p95Ms":54,"p99Ms":54}
     ```

### Step 3：备份、破坏/回滚与无损恢复演练

1. **备份前基线快照**
   - 表行数：`res_ticket=1`、`res_ticket_execution=1`、`res_ticket_attempt=1`、`res_ticket_event=6`、`migrations=6`。
   - 工单主记录：`id=1`、`status=PROVISIONED`、`instance_id=vm-prod-101`、`instance_ip=10.88.0.101`、`current_round=1`、`expires_at=2026-12-08 21:32:59.837`。
   - 执行记录：`res_ticket_execution` `id=1`（`ticket_id=1, round_no=1, status=SUCCEEDED`）；`res_ticket_attempt` `id=1`（`execution_id=1, attempt_no=1, status=SUCCEEDED, provider_instance_id=vm-prod-101`）；`res_ticket_event` `id=1..6`（`SUBMITTED -> APPROVED -> EXECUTION_QUEUED -> ATTEMPT_STARTED -> ATTEMPT_SUCCEEDED -> PROVISIONED`）。

2. **执行 `deploy.sh backup` 与校验**
   - **命令**：`bash scripts/deploy.sh --project qiyegd-prod-smoke --env prod --env-file /tmp/qiyegd-prod-smoke.env backup`
   - **退出码**：`0`｜**耗时**：`1s`
   - **关键输出（`SHA256SUMS` 与 `shasum -a 256 -c`）**：
     ```text
     14568867dc469a48cf424c918309808f44a459e83975638955dc81b6cbd398c0  mysql.sql.gz
     7a62e201ed4294f24e0cc0d44caa64a78e8da866b90604e3b94a43ffffcedaed  redis/appendonlydir/appendonly.aof.1.base.rdb
     3902bdf3e8414528b89b387a25e98f61724f44d890316fd36ced6fb80008c638  redis/appendonlydir/appendonly.aof.1.incr.aof
     ca465c5845ad4d4c0a2b4cda8853efeb9423cb4242a4eaaa5ecbaa00a4e75492  redis/appendonlydir/appendonly.aof.manifest
     0375452e636811efa9e1b7ebb28400da1085701ab3b93dcd10c0f3693ef74e9e  redis/dump.rdb
     mysql.sql.gz: OK
     redis/appendonlydir/appendonly.aof.1.base.rdb: OK
     redis/appendonlydir/appendonly.aof.1.incr.aof: OK
     redis/appendonlydir/appendonly.aof.manifest: OK
     redis/dump.rdb: OK
     ```

3. **模拟破坏、迁移回滚/重迁移与 `restore` 无损恢复**
   - **破坏操作**：清空 `res_ticket_event`、`res_ticket_attempt`、`res_ticket_execution`、`res_ticket_approval`、`res_ticket`，核验 4 张表均为 `0` 行。
   - **回滚命令**：`bash scripts/deploy.sh --project qiyegd-prod-smoke --env prod --env-file /tmp/qiyegd-prod-smoke.env rollback --confirm-rollback`
     - **退出码**：`0`｜**耗时**：`4s`｜**结果**：成功回退 `ResTicketExpiresBackfill1795824000001`，`migrations` 降为 5 条。
   - **重迁移命令**：`bash scripts/deploy.sh --project qiyegd-prod-smoke --env prod --env-file /tmp/qiyegd-prod-smoke.env migrate`
     - **退出码**：`0`｜**耗时**：`4s`｜**结果**：重新执行 `ResTicketExpiresBackfill1795824000001`，`migrations` 恢复 6 条。
   - **备份恢复命令**：`bash scripts/deploy.sh --project qiyegd-prod-smoke --env prod --env-file /tmp/qiyegd-prod-smoke.env restore --backup-dir .artifacts/backups/qiyegd-prod-smoke/20261201T133334Z`
     - **退出码**：`0`｜**耗时**：`2s`
     - **关键输出与恢复后核对**：
       ```text
       [deploy] 校验备份文件 SHA-256...
       mysql.sql.gz: OK ... redis/dump.rdb: OK
       [deploy] 恢复 MySQL 数据库 qiyegd...
       tbl                  row_count
       sys_user             6
       sys_dept             10
       res_ticket           1
       res_ticket_execution 1
       res_ticket_attempt   1
       res_ticket_event     6
       migrations           6
       ```
     - **逐行核对**：`res_ticket`（`id=1, status=PROVISIONED, instance_id=vm-prod-101, instance_ip=10.88.0.101, current_round=1, expires_at=2026-12-08 21:32:59.837`）、`res_ticket_execution`（`id=1`）、`res_ticket_attempt`（`id=1, provider_instance_id=vm-prod-101`）与 `res_ticket_event`（`id=1..6`）与备份前 **100% 一致**。

### Step 4：清理演练资源与恢复集成环境
- **命令**：
  ```bash
  DOCKER_CONTEXT=colima-qiyegd docker rm -f prod-http-stub
  bash scripts/deploy.sh --project qiyegd-prod-smoke --env prod --env-file /tmp/qiyegd-prod-smoke.env down --volumes
  rm -rf .artifacts/backups/qiyegd-prod-smoke /tmp/qiyegd-prod-*.env /tmp/qiyegd-prod-stub-token
  DOCKER_CONTEXT=colima-qiyegd docker compose -p qiyegd-int -f docker-compose.yml start api worker web
  curl -s -w '\nHTTP_STATUS=%{http_code}\n' http://127.0.0.1:17001/api/readyz
  ```
- **退出码**：`0`
- **关键输出**：
  - `qiyegd-prod-smoke` 全部容器、命名卷、网络、`prod-http-stub`、`.artifacts/backups/qiyegd-prod-smoke` 与 `/tmp/qiyegd-prod-*` 临时文件已彻底清理；
  - `qiyegd-int` 恢复就绪：`http://127.0.0.1:17001/api/readyz` 返回 `200`（`{"status":"ok","checks":{"mysql":"up","redis":"up"}}`），`qiyegd-int-worker-7` `healthy`；
  - 主栈 `qiyegd-*`（Up 3 days）与审计栈 `audit-qiyegd-20261129-*`（Up 2 days）全程未受影响。
