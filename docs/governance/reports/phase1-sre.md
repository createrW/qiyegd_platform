# Phase 1 SRE 与交付审计报告（T1-SRE）

- **任务 ID**：`T1-SRE`
- **审计状态**：COMPLETED（只读审计完成）
- **基线 SHA**：`95a8e4e752321e993395ba4c22b7e4b60fe2f119`
- **工作目录与分支**：`/Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration`（分支 `feat/engineering-delivery`）
- **实际修改文件**：仅新建 [`docs/governance/reports/phase1-sre.md`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/docs/governance/reports/phase1-sre.md)
- **只读运行环境核实**：已通过 `DOCKER_CONTEXT=colima-qiyegd docker ps -a` 核实当前 Colima VM 中同时存在主仓库默认栈 `qiyegd-*`（`qiyegd-mysql-1` `127.0.0.1:13307->3306`、`qiyegd-redis-1` `127.0.0.1:16379->6379`、`qiyegd-api-1` `127.0.0.1:7001->7001`、`qiyegd-web-1` `127.0.0.1:8088->8088`、`qiyegd-worker-10`、`qiyegd-dev-1`）及只读审计栈 `audit-qiyegd-20261129-*`（未绑定宿主机端口）。所有审计结论均基于只读文件核查与只读容器状态观测，未改动任何容器或 VM 状态。

---

## 1. 审计总览与现状盘点

`qiyegd_platform` 已在计划 001–003 中建立了较为扎实的 Worker 侧可靠性基座（独立 `WorkerModule`、租约与对账器逐行隔离、`/api/healthz` 与 `/api/readyz` 中间件探针、`/api/res/ops/summary` 只读运维概览、结构化单行白名单日志 `ResLog`、`SIGTERM` 优雅关闭对账等待及心跳文件健康检查），并具备 `scripts/devenv.sh` 与 `.github/workflows/ci.yml`。

但在**多环境并行隔离、生产交付制品与部署编排、计划 003 U15 上线前置清单、低基数可观测指标与基准压测、API 侧优雅关闭与备份回滚闭环**五个维度存在明确缺口：

| 审计域 | 严重度分布 | 核心阻塞点摘要 |
| --- | --- | --- |
| 1. 环境隔离 | **P0 × 3, P1 × 2** | 根目录 `docker-compose.yml` 硬编码 `name: qiyegd` 与固定宿主机端口 `13307/16379/7001/8088`，`scripts/devenv.sh` 与 `devenv/git-hooks/pre-commit` 无项目隔离与工作目录防碰撞护栏，直接运行将覆盖并破坏主仓库正在运行的 `qiyegd-*` 栈 |
| 2. 生产制品与备份回滚 | **P0 × 4, P1 × 3** | 缺少本项目生产级多阶段 Dockerfile、Nginx 反代与 `prod` Compose；上游 `frontend/.env.production` 指向公网 demo 站 `nest-admin-api.pages.dev` 且子路径为 `/vue3-antdv-admin/`；上游 `backend/Dockerfile` 与 `ecosystem.config.js` 缺少独立 `worker` 服务、Node 版本与 `devenv`（22 vs 20）不一致；缺少 MySQL/Redis 备份恢复及迁移回滚演练脚本 |
| 3. 计划 003 U15 遗留 | **P1 × 1** | `docs/operations/pre-launch-checklist.md` 完全缺失；`2026-11-28-production-readiness-test-report.md` 仅记录至 U14，缺少 U15 清单与文档对齐记录 |
| 4. 可观测性与基准测试 | **P1 × 3, P2 × 2** | 缺乏请求级 `requestId/traceId` 透传、无低基数 `/metrics`（Prometheus/JSON）指标端点（HTTP 时延分位、错误率、Bull 队列深度、Worker 处理耗时、Node 事件循环/RSS 内存）；`LoggerService.warn` 丢失 `context`；前端 `performanceMonitor.ts` 残留未接线的 demo 上报地址；缺少性能基准测试脚本 |
| 5. 优雅关闭与恢复 | **P1 × 2, P2 × 1** | `api` 在 `docker-compose.yml` 中以 `NODE_ENV=development` 运行导致 `main.ts:57` `!isDev && app.enableShutdownHooks()` 被跳过，且 `api`/`web` 缺少 `stop_grace_period`；`fastify.adapter.ts:9` 注释了 `forceCloseConnections`；`api` 侧 Bull 队列客户端与 SSE 连接在非生产/未启用钩子时无法优雅排空 |

---

## 2. 逐项差距详情（按文件行号定位）

### 2.1 多环境并行隔离差距

| 编号 | 文件与行号 | 现状与问题 | 影响与根因 | 优先级 | 修复方案 | 验收方法 |
| --- | --- | --- | --- | --- | --- | --- |
| **ISO-01** | `docker-compose.yml:8` | 硬编码顶层 `name: qiyegd`，未支持环境变量覆盖。 | **影响**：在 `.spec-first/workspace/integration` 或任何其他 worktree 执行 `docker compose` 会直接接管并重建主仓库正在运行的 `qiyegd-*` 容器，导致容器挂载 `/workspace` 被切换、数据卷被复用污染。<br>**根因**：初始单工作区开发假设未参数化 `COMPOSE_PROJECT_NAME`。 | **P0** | 改为 `name: ${QY_COMPOSE_PROJECT:-qiyegd}`，保持未传参时与 CI（`.github/workflows/ci.yml:66`）和默认环境向后兼容；配合卷前缀统一随 Compose 项目名自然隔离。 | `QY_COMPOSE_PROJECT=qiyegd-test docker compose config` 输出 `name: qiyegd-test`；不传参输出 `name: qiyegd`；主栈 `qiyegd-*` 与新栈同时 `ps` 无交集。 |
| **ISO-02** | `docker-compose.yml:56,70,109,160`<br>`scripts/devenv.sh:467,791` | 宿主机端口硬编码：`mysql` `127.0.0.1:13307:3306`、`redis` `127.0.0.1:16379:6379`、`api` `127.0.0.1:7001:7001`、`web` `127.0.0.1:8088:8088`；`readyz_probe()`（`scripts/devenv.sh:467`）及 `setup` 提示（`:791`）硬编码 `7001`/`8088`。 | **影响**：即使改了 Compose 项目名，第二套环境在 Colima VM 内启动时仍会因宿主机端口冲突报错 `port is already allocated`，无法并行启动测试/演示/CI 隔离栈。<br>**根因**：端口映射和宿主机探测脚本未变量化。 | **P0** | `docker-compose.yml` 改为 `127.0.0.1:${QY_MYSQL_PORT:-13307}:3306`、`127.0.0.1:${QY_REDIS_PORT:-16379}:6379`、`127.0.0.1:${QY_API_PORT:-7001}:7001`、`127.0.0.1:${QY_WEB_PORT:-8088}:8088`；`scripts/devenv.sh` 引入动态端口发现/绑定函数，探针与日志改用 `${QY_API_PORT:-7001}` 与 `${QY_WEB_PORT:-8088}`。 | 启动第二套隔离栈并运行 `readyz_probe`，两套栈同时健康运行且不占用 `7001/8088/13307/16379`；`.github/workflows/ci.yml:47-53` 默认端口保持不变。 |
| **ISO-03** | `scripts/devenv.sh:6-14,169`<br>`devenv/git-hooks/pre-commit:11-12,28,53-74` | `scripts/devenv.sh` 未校验工作目录与已有 Compose 项目的 `working_dir` 标签是否匹配，也未要求非主仓库必须显式隔离（`QY_ENV_NAME` / `QY_COMPOSE_PROJECT`）；`devenv/git-hooks/pre-commit` 硬编码调用默认项目名 `dev` 容器，若在 worktree 提交会误入主仓库 `qiyegd-dev-1` 并触发 `container_state` 不一致报错。 | **影响**：在 worktree 中执行 `scripts/devenv.sh` 或 `git commit` 会误操作主仓库栈或阻断提交。<br>**根因**：缺少 `QY_ENV_NAME` 护栏与 `com.docker.compose.project.working_dir` 一致性检查。 | **P0** | 在 `scripts/devenv.sh` 与 `pre-commit` 增加统一环境解析与护栏（详见第 3 节 Phase 3 设计）：按 `QY_ENV_NAME` 派生 `QY_COMPOSE_PROJECT`、禁止 worktree 落入默认 `qiyegd`、校验现有容器 `working_dir` 标签并校验端口占用冲突。 | 在 `.spec-first/workspace/integration` 未设置隔离变量执行 `scripts/devenv.sh up` 被护栏拒绝（非零退出）；传入隔离环境变量后成功启动独立栈。 |
| **ISO-04** | `devenv/bootstrap.sh:34`<br>`docker-compose.yml:53` | `docker-compose.yml:53` 支持 `${QY_DB_DATABASE:-qiyegd}`，但 `devenv/bootstrap.sh:34` 硬编码 `DB_DATABASE = qiyegd`；此外若共享外部 MySQL/Redis，`backend/test/support/test-db.ts:10` 与 `test-redis.ts:6-7` 使用固定的 `qiyegd_test` 与 `db=5`。 | **影响**：通过 `QY_DB_DATABASE` 定制库名时，`bootstrap.sh` 生成的 `backend/.env.development` 会与 MySQL 初始化库名不一致。<br>**根因**：`bootstrap.sh` 未同步读取 `QY_DB_DATABASE`（或 Compose 未注入该变量给 `dev`）。 | **P1** | 在 `docker-compose.yml` `dev.environment` 补充 `QY_DB_DATABASE: ${QY_DB_DATABASE:-qiyegd}`，并在 `devenv/bootstrap.sh:34` 改为 `DB_DATABASE = ${QY_DB_DATABASE:-qiyegd}`；测试辅助手册保持默认库 `qiyegd_test`（因隔离栈有独立 MySQL/Redis 容器）。 | 在隔离栈设置 `QY_DB_DATABASE=qiyegd_custom` 后运行 `bootstrap`，核对 `backend/.env.development` 内 `DB_DATABASE` 一致。 |
| **ISO-05** | `e2e/support/api.ts:9`<br>`e2e/playwright.config.ts:19`<br>`scripts/devenv.sh:169,179` | `e2e` 服务在 `docker-compose.yml:179-185` 使用内部服务名 `http://web:8088`、`http://api:7001/api`、`redis:6379`，同一 Compose 项目内天然隔离；但 `scripts/devenv.sh:169` 将 `signal_dir` 固定在 `$ROOT/e2e/observer`，且 `docker-compose.yml:182` 默认 `E2E_EVIDENCE_DIR` 指向仓库已跟踪路径 `/workspace/docs/validation/2026-11-27-e2e`。 | **影响**：若在隔离验证中直接执行 `e2e` 而未覆盖 `E2E_EVIDENCE_DIR`，会覆盖已跟踪截图；宿主机直连调试脚本若引用固定 `7001/8088` 将连到主栈而非隔离栈。<br>**根因**：默认证据目录指向受控资产目录。 | **P1** | 在 `scripts/devenv.sh` 非默认环境（`QY_ENV_NAME != default`）下默认将 `E2E_EVIDENCE_DIR` 重定向到 `/workspace/e2e/test-results/evidence-${QY_ENV_NAME}`（除非显式指定）。 | 在隔离栈运行 `e2e` 后检查 `git status` 无已跟踪截图被修改。 |

---

### 2.2 生产构建制品、部署配置与备份回滚差距

| 编号 | 文件与行号 | 现状与问题 | 影响与根因 | 优先级 | 修复方案 | 验收方法 |
| --- | --- | --- | --- | --- | --- | --- |
| **PROD-01** | `frontend/.env.production:5,8`<br>`frontend/Dockerfile:16,19-20,27`<br>`frontend/docker-compose.yml:1-15` | 1) `frontend/.env.production:5` 硬编码 `VITE_BASE_API_URL = 'https://nest-admin-api.pages.dev'`（上游公网 demo），第 8 行 `VITE_BASE_URL = /vue3-antdv-admin/`；<br>2) `frontend/Dockerfile:16` 使用 `pnpm install`（非 `--frozen-lockfile`），第 19 行只覆盖了 `VITE_BASE_URL=/`，未覆盖 `VITE_BASE_API_URL=/api`，导致生产镜像将 API 请求发往外部公网 demo 站；<br>3) `frontend/Dockerfile:27` 注释了 `nginx.conf` 复制，最终镜像无 SPA `try_files` 回退且无 `/api/` 反代。 | **影响**：按现有前端 Dockerfile 构建的生产包完全无法用于自建部署（前端路由刷新 404，接口请求打到外部上游站）。<br>**根因**：直接继承上游 `vue3-antdv-admin` 演示站构建配置，未按本平台前后端同源 `/api` 代理契约适配。 | **P0** | 新建本项目生产构建配置（或通过根级生产编排传入 build-arg 与独立 Nginx 配置，避免无授权改上游默认行为或明确覆盖 `VITE_BASE_API_URL=/api` 与 `VITE_BASE_URL=/`）：使用 `pnpm install --frozen-lockfile`、Nginx 启用 `try_files $uri $uri/ /index.html`、`location ^~ /api/ { proxy_pass http://api:7001/; }`（保留剥离一层 `/api` 的契约，与 `frontend/src/api/resource-ticket/index.ts:3,21` 及 `frontend/vite.config.ts:102` 一致）以及静态资源缓存头/gzip/安全头。 | 生产容器构建成功；浏览器访问 `http://127.0.0.1:<port>/` 静态资源 200，刷新深层路由返回 200，登录与 `/api/res/tickets/meta` 经 Nginx 代理到达自建 `api` 容器而非外部域名。 |
| **PROD-02** | `backend/Dockerfile:5,22,29,52-55,64`<br>`backend/ecosystem.config.js:5-22` | 1) `backend/Dockerfile:5` 基于 `node:20-slim`，与 `devenv/Dockerfile:6`（`node:22.22.2-bookworm-slim`）和 `frontend/package.json:27`（Node 22）主版本不一致；<br>2) 第 29 行 `COPY ./ $PROJECT_DIR` 后第 52 行 `FROM base` 直接继承了源码 `src/`、`test/`、`.env*` 等非运行时文件；<br>3) 第 22 行 `yarn global add pm2` 与第 64 行 `ENTRYPOINT` 在每次启动 API 容器时执行 `migration:run` 后拉起 `pm2-runtime ecosystem.config.js`；<br>4) `backend/ecosystem.config.js:11-13` 使用 PM2 `cluster` 多实例仅启动 `./dist/main.js`，**完全没有 `dist/worker.js`（Worker 进程）配置**，且多实例启动时内部 `TasksModule` / `ScheduleModule`（非工单模块）存在副作用风险。 | **影响**：无法构建出真正包含 `api` + `worker` 双角色、精简无源码泄露且运行时版本一致的生产后端镜像；容器启动时自动跑 `migration:run` 在多副本扩缩时存在竞态风险。<br>**根因**：上游单进程 `nest-admin` 镜像未适配本项目 `api` + `worker` 分离架构（架构文档第 3 节）。 | **P0** | 新建本项目生产多阶段 Dockerfile（或独立 `deploy/prod/backend.Dockerfile` + `deploy/prod/frontend.Dockerfile`，对齐 Node `22.22.2-bookworm-slim` 与 `pnpm@9.1.0`/`10.10.0`）：<br>1) 仅复制 `dist/`、`node_modules`（prod-only）、`package.json` 及 `assets/templates` 到干净 runtime 镜像，使用非 root 用户（`node`）与 `tini`；<br>2) 镜像不内嵌 `.env*`，启动不自动跑 `migration:run`（迁移由独立的 `migrate` job/init 步骤显式执行）；<br>3) 通过不同 `CMD` 分别运行 `node dist/main.js`（`api`）与 `node dist/worker.js`（`worker`），去除不必要的 `pm2` cluster 封装，交给 Compose/编排器管理副本与健康检查。 | 生产镜像体积明显收敛、无 `src/`/`test/`/`.env*` 残留；`node -v` 为 `v22.22.2`；`api` 与 `worker` 可用同一镜像分别启动并通过 `/api/readyz` 与心跳健康检查。 |
| **PROD-03** | `backend/docker-compose.yml:1-80`<br>`backend/docker-compose.prod.yml:1-23`<br>`backend/deploy/web/default.conf:32-52` | 1) 根目录完全缺少生产 Compose 编排文件（如 `docker-compose.prod.yml`），仅有开发用的 `docker-compose.yml`（`web` 运行 `pnpm dev`、`api`/`worker` 挂载源码卷与 `NODE_ENV=development`）；<br>2) `backend/docker-compose.yml` 与 `backend/docker-compose.prod.yml` 均为上游模板（固定 `container_name: nest-admin-*`、`image: mysql:latest`、无 `worker` 服务、无健康检查、引用外部镜像 `buqiyuan/*`）；<br>3) `backend/deploy/web/default.conf:33,41` 硬编码上游主机名 `nest-admin-server:7001`，且将 `/ws-api/` 转发到 `7002`（实际 `RedisIoAdapter` 挂载在 Nest 应用同端口 `7001`，详见 `backend/src/common/adapters/socket.adapter.ts:14` 与 `backend/src/main.ts:82`）。 | **影响**：无法一键拉起生产拓扑（`mysql` + `redis` + `migrate` + `api` + `worker` + `web(nginx)`）；WebSocket 代理端口错误且缺少非生产开关护栏验证。<br>**根因**：未交付根级生产编排与配套 Nginx 配置。 | **P0** | 新增根级 `docker-compose.prod.yml`（及 `deploy/nginx/default.conf`、`deploy/prod/.env.prod.example`）：<br>1) 编排 `mysql:8.4.13`、`redis:7.4.12-alpine`（AOF + 密码）、一次性 `migrate` 服务（或 profile）、`api`（`NODE_ENV=production`、`MOCK_CLOUD_ENABLED=false`、`/api/readyz` 健康检查、`stop_grace_period: 30s`）、`worker`（`NODE_ENV=production`、心跳健康检查、`stop_grace_period: 30s`）、`web`（Nginx 提供 `dist/` 并反代 `/api/` 与 `/socket.io/` 至 `api:7001`）；<br>2) 全部支持 `${QY_COMPOSE_PROJECT:-qiyegd-prod}` 与可配置端口映射、禁止使用 `mysql:latest`、禁止挂载开发源码卷。 | 在隔离环境中运行 `docker compose -f docker-compose.prod.yml up -d --build`：静态构建前端、生产运行 `api` + `worker`（无 `MOCK_CLOUD_ENABLED` 报错需明确真实云或关闭模拟云的行为边界）、全部服务 `healthy`。 |
| **PROD-04** | `scripts/devenv.sh:778-781`<br>`backend/package.json:40-41`<br>全仓库脚本检索 | `scripts/devenv.sh:778-781` 仅封装了 `migrate`（`pnpm migration:run` + `seed:demo`），**没有任何数据库迁移回滚封装（`migration:revert` / `migration:show`）及 MySQL/Redis 备份与恢复脚本**；`backend/deploy/sql/nest_admin.sql` 仅为上游初始演示转储。 | **影响**：上线变更失败或数据误删时无标准化的 MySQL 逻辑/物理备份、校验与回滚路径，Redis AOF 队列任务状态也无快照备份与恢复指引，无法满足 RTO/RPO 运维要求。<br>**根因**：MVP 与加固阶段仅验证了测试库迁移回退往返（`migrations.int-spec.ts`），未沉淀生产运维脚本。 | **P0** | 新增运维脚本目录（如 `scripts/ops/`）：<br>1) `backup.sh`：执行 `mysqldump --single-transaction --routines --triggers --databases ... \| gzip` 并附带 `sha256sum` 校验与 Redis `BGSAVE` / RDB+AOF 归档；<br>2) `restore.sh`：支持在隔离/维护窗口按备份文件校验 SHA-256 后恢复 MySQL 与验证表行数/迁移版本；<br>3) `migrate.sh`：执行前强制先做预备份（或检查 `--backup-file`），支持 `status` / `up` / `revert`（显式确认）。 | 在隔离栈演练：`backup.sh` 产出带校验和的备份包 -> 模拟数据变更或 `migration:revert` -> `restore.sh` 恢复后核对工单数与 `migrations` 表状态完全一致。 |
| **PROD-05** | `backend/.env.production.example:10-64`<br>`backend/src/modules/resource-ticket/resource-ticket.config.ts:138-156` | `backend/.env.production.example:10-64` 沿用上游示例（含 `DB_DATABASE=nest_admin`、`DB_PASSWORD=root`、`REDIS_PASSWORD=123456`、`SWAGGER_ENABLE=true`、`DEMO_MODE=true`、`IS_DEMO=true`），未包含资源工单必需环境变量（`RES_TICKET_*`、`MOCK_CLOUD_ENABLED=false`、`THROTTLE_LIMIT`、`METRICS_*`），且提醒注释仍是 `nest-admin-api.pages.dev`。 | **影响**：按示例文件部署会误开 `IS_DEMO=true`（全站只读 403）和 `SWAGGER_ENABLE=true`（暴露 API 文档），且缺少工单超时/租约/对账参数说明。<br>**根因**：示例配置未随业务模块升级更新。 | **P1** | 新增自建生产环境配置模板（如 `deploy/prod/backend.env.example`）：默认 `IS_DEMO=false`、`DEMO_MODE=false`、`SWAGGER_ENABLE=false`、`MOCK_CLOUD_ENABLED=false`、`LOGGER_LEVEL=info`，并补齐强口令占位警告与 `RES_*` 调优参数说明。 | 配置模板键名与 `backend/src/config/*.ts` 及 `resource-ticket.config.ts` 逐项核对一致，可被 `docker-compose.prod.yml` 直接加载启动（在真实云/关闭 mock 模式下）。 |
| **PROD-06** | `backend/src/modules/health/health.controller.ts:31-35` | 上游 `HealthController` 的 `GET /api/health/network` 硬编码向外网 `https://vue3-antdv-admin.pages.dev` 发 HTTP Ping（需权限 `app:health:network`）。 | **影响**：在离线/内网生产环境调用该健康检查必败并产生无意义外网出站请求。<br>**根因**：上游演示代码未剥离。 | **P1** | 生产运维文档与探针统一使用 `/api/healthz` 与 `/api/readyz`；将该上游接口的禁用/内网替换风险写入上线前置清单（或评估是否需要在 `deploy` Nginx 层阻断 `/api/health/network`）。 | Nginx/网关层可按需拦截或告警；前置清单明确记录该风险与处理方式。 |
| **PROD-07** | `.github/workflows/ci.yml:41-153` | CI 工作流仅运行 `backend`（typecheck/unit/lint/integration）、`frontend`（typecheck/lint/unit/vp build）与 `security`（audit/gitleaks），未验证生产 Docker 镜像构建（`backend` + `frontend`）与生产 Compose 配置语法校验。 | **影响**：Dockerfile 失配（如上述 Node 20 vs 22、`frontend/.env.production` 污染）无法在 PR/CI 阶段被发现。<br>**根因**：计划 003 U14 仅将 CI 范围限定在开发检查脚本。 | **P1** | 在交付工程中增加生产镜像构建与 `docker compose -f docker-compose.prod.yml config -q` 验证步骤（本地门禁与可选 CI job）。 | `docker compose -f docker-compose.prod.yml config -q` 退出码 0；前后端生产镜像可成功构建并通过容器烟雾测试。 |

---

### 2.3 计划 003 遗留 U15（上线前置清单与文档同步）差距

| 编号 | 文件与行号 | 现状与问题 | 影响与根因 | 优先级 | 修复方案 | 验收方法 |
| --- | --- | --- | --- | --- | --- | --- |
| **DOC-01** | `docs/operations/pre-launch-checklist.md`（**文件不存在**）<br>`docs/plans/2026-11-28-001-feat-resource-ticket-production-readiness-plan.md:488,959-983`<br>`docs/validation/2026-11-28-production-readiness-test-report.md:516-615` | 1) 计划 003 明确定义的工作单元 **U15**（新建 `docs/operations/pre-launch-checklist.md` 并同步 `README.md`、`CONTRIBUTING.md`、`docs/architecture/resource-ticket-architecture.md`、`docs/validation/2026-11-28-production-readiness-test-report.md`）在基线 `95a8e4e` 上**尚未交付**；<br>2) `docs/operations/` 目录不存在，`2026-11-28-production-readiness-test-report.md` 只记录到第 15 节（U14），缺失 U15 验收章节；<br>3) 计划第 974 行要求清点至少 20+ 项前置事项（含信任代理头与内存限流、MD5 口令与开放注册、CORS `origin: '*'` 与安全响应头、Swagger/演示模式、API 关闭钩子、上游高危依赖基线、`reconcile_failures` 暂停工单人工清理步骤、真实云幂等键与租约续期条件、指标告警、备份回滚等）目前均无统一操作手册。 | **影响**：上线前安全、运维与合规交接无单据可依，值班人员遇到对账暂停（`reconcile_failures >= 5`）或 Redis 故障时缺乏可执行 Runbook。<br>**根因**：计划 003 在 U14（`95a8e4e`）后暂停进入当前工程化交付阶段，U15 成为明确遗留项。 | **P1** | 补齐 `docs/operations/pre-launch-checklist.md`（覆盖计划 003 R15/U15 全部条目 + 本次工程化交付新增的隔离/备份回滚/指标告警/生产部署运行手册），并同步更新架构说明与验证报告，确保文档内命令名、配置项、路由路径与代码一致。 | 文件存在且逐项包含“现状、风险、建议做法、触发条件、关联文件/行号、验证命令”；检索脚本核对文档中的命令与配置键 100% 匹配仓库实际。 |

---

### 2.4 可观测性（Trace / Metrics / Logging）与基准测试差距

| 编号 | 文件与行号 | 现状与问题 | 影响与根因 | 优先级 | 修复方案 | 验收方法 |
| --- | --- | --- | --- | --- | --- | --- |
| **OBS-01** | `backend/src/modules/resource-ticket/ops/ops.controller.ts:18-30`<br>`backend/src/modules/resource-ticket/ops/ops-summary.service.ts:23-156`<br>`backend/src/modules/system/serve/serve.controller.ts:17-31` | 目前仅有：<br>1) `/api/res/ops/summary`（需登录+管理员/审计员权限，返回业务数据库快照计数与 Worker 心跳快照）；<br>2) 上游 `/api/serve/stat`（公开匿名 `@AllowAnon()`，调用 `systeminformation` 采集 OS/CPU/Disk 信息并缓存 10 秒）。<br>**缺失标准低基数指标端点**（如 Prometheus 文本格式 `/api/metrics` 或结构化 `/api/res/ops/metrics`）：无 HTTP 请求总数/按状态码与路由模板聚合耗时直方图/错误率、无工单提交/审批/开通成功与失败计数器、无 Bull `res-provision` 队列积压与处理耗时分位、无 `process.memoryUsage()`（RSS / HeapUsed / External）及 Event Loop 延迟指标。 | **影响**：无法接入 Prometheus/Grafana 进行时序监控与 SLO 告警（如 5xx 激增、P95 延迟劣化、内存泄漏、队列积压持续升高）；且现有 `/api/serve/stat` 被 `@AllowAnon()` 暴露，存在信息泄露风险。<br>**根因**：计划 003 将“指标与告警”推迟至上线前置清单。 | **P1** | 在项目自有模块内新增低基数指标采集器与端点（遵循严格低基数原则：**严禁将 `ticketId`、用户 ID、原始 URL 带数字 ID 作为标签**，仅使用归一化路由模板 `route`、方法 `method`、状态码段 `status_class`、`outcome`/`error_code`）：<br>- 暴露 Prometheus 文本格式（或双格式）端点（如 `/api/metrics`，建议配合内网/Bearer Token 或独立管理口/限流保护，避免公网裸露）；<br>- 指标涵盖：HTTP 请求计数与耗时直方图、业务工单/开通尝试计数与耗时、`res-provision` 队列 waiting/active/delayed/failed、Worker 在线数、Node.js `rss`/`heapUsed`/`heapTotal` 与事件循环延迟。 | 单测与集成测试验证路由归一化（`/api/res/tickets/123` 聚合为 `/api/res/tickets/:id`，防基数爆炸）、并发请求后计数器/直方图/内存指标正确递增、响应满足 Prometheus exposition 0.0.4 格式。 |
| **OBS-02** | `backend/src/common/interceptors/logging.interceptor.ts:11-34`<br>`backend/src/main.ts:59-61`<br>`backend/src/modules/resource-ticket/observability/res-log.ts:11-99`<br>`backend/src/shared/logger/logger.service.ts:100-104` | 1) HTTP 层无请求关联标识（`X-Request-Id` / `traceId`）注入与回写，CLS（`app.module.ts:45-58`）仅存 `operateId`，导致 HTTP 请求日志、`TicketCommandService` 日志、DB `EXECUTION_QUEUED` 与 Worker `ResLog` 无法串联同一业务链路的 `requestId`；<br>2) `main.ts:59` 仅在 `isDev` 时挂载 `LoggingInterceptor`，生产环境完全没有 HTTP 访问/耗时日志；<br>3) `LoggerService.warn`（`shared/logger/logger.service.ts:100-104`）调用 `this.winstonLogger.log(LogLevel.WARN, message)` 丢掉了 `context`（这也是 `res-log.ts:9` 注释中不得不手动拼接 `src=` 的原因）；<br>4) `TicketCommandService`（`ticket-command.service.ts:71,386`）仍使用原生 `Logger` 非结构化文本，未使用 `ResLog`。 | **影响**：线上跨进程（API -> Redis/Bull -> Worker -> Mock/Cloud）排障无法按 `requestId/traceId` 快速定位全链路；生产环境缺失结构化 HTTP 访问与错误率日志。<br>**根因**：上游日志设施为演示脚手架设计，未面向分布式可观测改造。 | **P1** | 1) 在自有模块新增 Fastify 请求追踪钩子/中间件或拦截器（从入站 `x-request-id` 读取或生成 UUIDv4，写入 `ClsService` 与响应头 `x-request-id`，仅保留安全字符并限制长度）；<br>2) 生产环境启用低开销结构化 HTTP 请求日志（输出方法、路由模板、状态码、耗时、`requestId`、不记录请求体/Authorization/Cookie 等敏感字段）；<br>3) 将 `TicketCommandService` 等自有服务统一迁移至 `ResLog` 并支持 `requestId` 白名单字段。 | 发送带与不带 `x-request-id` 的请求，确认响应头回传 `x-request-id`、日志行包含统一 `requestId` 且无敏感字段泄露。 |
| **OBS-03** | `frontend/src/utils/performanceMonitor.ts:186-191`<br>`frontend/src/main.ts` | 上游 `frontend/src/utils/performanceMonitor.ts:186-191` 硬编码了 `reportUrl: 'http://localhost:10300/performanceMonitor'`，且使用已废弃的 `window.performance.timing` API（第 54 行）。 | **影响**：若被引用会在浏览器端向不存在的 `localhost:10300` 发无效上报；当前前端缺少真实可用的性能/错误可观测性说明。<br>**根因**：上游模板遗留死代码。 | **P2** | 审计确认其未被业务页面引用后，在文档或自建前端入口规范中明确禁用该遗留上报器（或在前端单测/构建检查中禁止引入 `localhost:10300`）。 | `rg` 确认生产构建产物不含 `localhost:10300` 或 `nest-admin-api.pages.dev`。 |
| **OBS-04** | 全仓库检索（无压测/基准脚本） | 架构说明第 1、15 节明确注明“未做吞吐与容量测试”，仓库内没有任何可复现的 API / Worker 基准测试（Benchmark）脚本与基线指标（如 k6 / autocannon / 内置 Node bench）。 | **影响**：无法量化单副本 API QPS/P95 延迟、并发审批冲突率、Worker 开通吞吐及内存随并发增长趋势，上线容量规划缺乏数据支撑。<br>**根因**：前期按 MVP 口径排除了性能测试。 | **P2** | 新增轻量可复现基准测试脚本（如 `scripts/perf/bench.mjs` 或基于 Node `autocannon`/原生并发压测脚本），覆盖只读接口（`/api/healthz`、`/api/readyz`、`/api/res/tickets/meta`、`/api/res/tickets`）与写入路径（提交+审批），输出 RPS、P50/P95/P99、错误率及压测前后 `/metrics` 内存增量，并在隔离环境产出基线报告。 | 在隔离环境可一键执行基准脚本并生成可复现指标摘要（含零 5xx 与可控内存增长验证）。 |

---

### 2.5 优雅关闭与恢复能力差距

| 编号 | 文件与行号 | 现状与问题 | 影响与根因 | 优先级 | 修复方案 | 验收方法 |
| --- | --- | --- | --- | --- | --- | --- |
| **GRACE-01** | `backend/src/main.ts:35,57`<br>`backend/src/common/adapters/fastify.adapter.ts:9`<br>`docker-compose.yml:107,108-121` | 1) `backend/src/main.ts:57` 为 `!isDev && app.enableShutdownHooks()`，而在 `docker-compose.yml:107` 中 `api` 容器固定以 `NODE_ENV=development` 启动，导致 `api` 的 `SIGTERM` 关闭钩子（包括 `sse.controller.ts:33` 清理在线连接、`TypeORM` 连接池关闭、`Redis` / `Bull` 客户端关闭）**在开发/集成 Compose 栈中完全不生效**；<br>2) `docker-compose.yml` 中仅 `worker` 配置了 `stop_grace_period: 30s`（第 138 行），`api`（第 96-120 行）和 `web`（第 149-163 行）均未设置 `stop_grace_period`（默认仅 10s）；<br>3) `main.ts:35` 与 `fastify.adapter.ts:9` 注释了 `forceCloseConnections: true`，存在长连接（如 SSE `/api/sse/:uid` 或 HTTP keep-alive）拖慢 Fastify `app.close()` 直到被 Docker `SIGKILL` 强杀的风险。 | **影响**：滚动发布或重启 `api` 容器时，在途 HTTP 请求/审批事务可能被中途强杀或返回连接重置，SSE 客户端未收到关闭通知，DB/Redis 连接未正常释放。<br>**根因**：`main.ts:57` 将 `enableShutdownHooks()` 绑定到了 `!isDev`，且 Compose 与适配器未配合配置宽限期与连接排空。 | **P1** | 1) 生产编排 `docker-compose.prod.yml` 强制 `NODE_ENV=production` 并显式配置 `api` 与 `worker` 的 `stop_grace_period: 30s`；<br>2) 评估在自有/授权改造范围内为 `api` 启用 `app.enableShutdownHooks()`（即使非 prod 也能响应 `SIGTERM` 排空，或至少在 `docker-compose.prod.yml` 与验收中验证 `SIGTERM` 退出码 `0`/`143`）；<br>3) 补充 `api` 侧 `SIGTERM` 验证用例（发请求期间触发 `docker kill -s TERM` / `stop`，验证在途请求正常完成、SSE 关闭、`exitCode` 正常）。 | 执行 `api` SIGTERM 测试：在途请求完整返回 200 后进程于 `stop_grace_period` 内优雅退出（无 `137` 强杀）。 |
| **GRACE-02** | `backend/src/worker.ts:26`<br>`backend/src/modules/resource-ticket/worker/provision-reconciler.service.ts:140-160`<br>`backend/src/modules/resource-ticket/worker/worker-heartbeat.service.ts:102-108` | **Worker 侧已有较完善实现**（`worker.ts:26` 启用 `enableShutdownHooks()`、`ProvisionReconcilerService.beforeApplicationShutdown` 停定时器并最多等 10s 完成当前扫描、`WorkerHeartbeatService.onApplicationShutdown` 删除心跳文件与 Redis 在线键、`docker-compose.yml:138` 设 `stop_grace_period: 30s`）。<br>但仍有一处细节缺口：`ProvisionReconcilerService` 写 `reconcile_failures >= 5` 后工单进入“暂停对账”状态（`reconcile_failures >= reconcileFailureLimit`），目前仅在 `/api/res/ops/summary` 中展示列表，**缺少运维人工复核与清零恢复的操作脚本/Runbook**（原属 U15 内容）。 | **影响**：一旦出现异常轮次被暂停对账，工单对申请人长期停留在 `PROVISIONING`，值班人员缺少标准诊断与安全清零 SQL/工具。<br>**根因**：U15 未交付导致运维恢复操作缺少脚本化与文档化闭环。 | **P1** | 在 `docs/operations/pre-launch-checklist.md` 及运维 Runbook 中固化“暂停对账轮次巡检、根因定位与安全复位”的标准步骤（或提供只读诊断+安全复位脚本，带工单状态/事件校验）。 | Runbook 步骤在隔离环境中经模拟暂停轮次实测走通，清零后对账器在下一周期自动恢复推进。 |

---

## 3. 后续 Phase 3 环境隔离具体改造设计

为保证并行交付（当前集成工作区 `.spec-first/workspace/integration`、未来特性分支或评审环境）与**主仓库运行栈 `qiyegd-*`、只读审计栈 `audit-qiyegd-20261129-*`、以及 GitHub Actions CI（`.github/workflows/ci.yml`）**完全兼容且互不干扰，Phase 3 设计遵循“**默认零破坏 + 显式命名空间 + 端口动态解耦 + 工作目录硬护栏**”原则：

### 3.1 变量契约（环境变量与默认值）

| 变量名 | 默认值（兼容主栈/CI） | 隔离环境示例 | 作用域与语义 |
| --- | --- | --- | --- |
| `QY_ENV_NAME` | `default`（主仓库默认）/ 隔离区必须显式指定非 `default` 值（如 `delivery`、`dev2`、`perf`） | `delivery` | **环境身份标识符**，由 `scripts/devenv.sh` 与 `pre-commit` 校验；传入容器内 `ENV_NAME` 便于日志与探针识别 |
| `QY_COMPOSE_PROJECT` | 若 `QY_ENV_NAME=default`（或未设且位于主仓库根）则为 `qiyegd`；否则默认派生为 `qiyegd-${QY_ENV_NAME}` | `qiyegd-delivery` | 驱动 `docker-compose.yml` 顶层 `name: ${QY_COMPOSE_PROJECT:-qiyegd}`，自动隔离所有容器名、默认网络、11 个命名卷（`<proj>_mysql_data` 等） |
| `QY_MYSQL_PORT` | `13307` | `13308`（或动态分配空闲端口） | `mysql` 宿主机绑定端口 `127.0.0.1:${QY_MYSQL_PORT:-13307}:3306` |
| `QY_REDIS_PORT` | `16379` | `16380`（或动态分配空闲端口） | `redis` 宿主机绑定端口 `127.0.0.1:${QY_REDIS_PORT:-16379}:6379` |
| `QY_API_PORT` | `7001` | `7002`（或动态分配空闲端口） | `api` 宿主机绑定端口 `127.0.0.1:${QY_API_PORT:-7001}:7001` |
| `QY_WEB_PORT` | `8088` | `8089`（或动态分配空闲端口） | `web` 宿主机绑定端口 `127.0.0.1:${QY_WEB_PORT:-8088}:8088` |
| `QY_DYNAMIC_PORTS` | `0`（关闭，保持默认端口） | `1`（开启自动探测） | 当 `QY_DYNAMIC_PORTS=1` 且某端口未显式指定时，自动从可用端口段探活分配并持久化到工作区未跟踪文件 `.devenv.env`（被 `.gitignore` 忽略），保证同环境多次 `devenv.sh` 调用端口一致 |
| `QY_DB_DATABASE` | `qiyegd` | `qiyegd`（因独立 MySQL 容器已隔离，保持同库名降低差异，仍支持按需覆盖） | 透传至 `mysql` 与 `dev` 容器，`devenv/bootstrap.sh` 同步读取 `${QY_DB_DATABASE:-qiyegd}` |

### 3.2 Compose 与脚本改造点

1. **`docker-compose.yml`**：
   - 第 8 行：`name: ${QY_COMPOSE_PROJECT:-qiyegd}`。
   - 第 56/70/109/160 行：`127.0.0.1:${QY_<SVC>_PORT:-<default>}:<container_port>`。
   - 保持容器内部服务间通信端口不变（`mysql:3306`、`redis:6379`、`api:7001`、`web:8088`），确保容器内 `api` 健康检查（`127.0.0.1:7001/api/readyz`）、`e2e` 容器、`backend/test/support/test-db.ts` 与 CI（`.github/workflows/ci.yml:47-53,66`）**零改动直接兼容**。
   - `dev.environment` 增加 `QY_DB_DATABASE: ${QY_DB_DATABASE:-qiyegd}` 与 `QY_ENV_NAME: ${QY_ENV_NAME:-default}`；`e2e.environment.E2E_EVIDENCE_DIR` 在隔离环境下由 `scripts/devenv.sh` 默认覆盖为 `/workspace/e2e/test-results/evidence-${QY_ENV_NAME}`。

2. **`scripts/devenv.sh`（统一入口与 `QY_ENV_NAME` 护栏）**：
   - **工作树识别与防误操作护栏（`guard_isolation`）**：
     1. 检查 `$ROOT` 是否为 git worktree（`[ -f "$ROOT/.git" ]`）或非主工作区路径：若是，**严禁 `QY_COMPOSE_PROJECT=qiyegd` 或 `QY_ENV_NAME=default`**——未显式提供隔离环境变量或本地 `.devenv.env` 时立即 `die` 并提示用法，彻底杜绝从 worktree 误触主仓库 `qiyegd-*` 栈；
     2. 启动或执行操作前，查询目标 `${QY_COMPOSE_PROJECT}` 已有容器标签 `com.docker.compose.project.working_dir`：若已有容器存在且其 `working_dir != "$ROOT"`，立即 `die`，防止同名项目在不同目录间互相覆盖挂载卷；
     3. 保护保留环境名：禁止脚本自动删除/修改非当前 `QY_COMPOSE_PROJECT` 的容器（如 `qiyegd`、`audit-*`）。
   - **动态端口分配与冲突检测（`resolve_ports`）**：
     - 若工作区存在 `.devenv.env`（已记录本工作区分配好的 `QY_ENV_NAME`、`QY_COMPOSE_PROJECT` 与四个端口），自动加载；
     - 在 `up` / `setup` 阶段，先检查当前目标端口是否已被 Colima VM 内的其他项目或宿主机占用（通过 `docker ps` 已发布端口或本地 TCP connect 探测，排除本项目自身已启动的容器）：
       - 若 `QY_DYNAMIC_PORTS=1`，自动从非冲突段（如 API `17001-17099`、WEB `18088-18188`、MySQL `23307-23399`、Redis `26379-26479`）挑选空闲端口写入 `.devenv.env`；
       - 若未开启动态端口且端口被占用，明确报错指出占用端口与冲突容器名并拒绝启动。
   - **动态化探针与提示**：
     - `COMPOSE=(docker compose -p "$QY_COMPOSE_PROJECT" -f "$ROOT/docker-compose.yml")`；
     - `readyz_probe()`（原第 467 行）改为请求 `http://127.0.0.1:${QY_API_PORT}/api/readyz`；
     - `setup` 结束输出（原第 791 行）改为打印实际分配的 `${QY_WEB_PORT}` 与 `${QY_API_PORT}`。

3. **`devenv/git-hooks/pre-commit` 同步隔离**：
   - 与 `scripts/devenv.sh` 共用 `.devenv.env` / `QY_ENV_NAME` / `QY_COMPOSE_PROJECT` 解析逻辑：若 `$ROOT` 存在 `.devenv.env` 或环境变量定义了 `QY_COMPOSE_PROJECT`，使用 `docker compose -p "$QY_COMPOSE_PROJECT" -f "$COMPOSE_FILE_PATH"`；
   - 若 `$ROOT` 为 worktree 且未配置隔离项目名，拒绝回落到默认 `qiyegd`（防止容器内 `HEAD`/暂存区比对误连主仓库容器）。

4. **`.gitignore` 保护**：
   - 增加 `.devenv.env` 与 `.env.prod`（防止各环境动态端口记录文件与生产密钥文件被误提交）。

### 3.3 Phase 3 隔离验收清单

1. **主栈零干扰**：整个 Phase 3 改造与验证期间，主仓库 `qiyegd-mysql-1`、`qiyegd-redis-1`、`qiyegd-api-1`、`qiyegd-web-1`、`qiyegd-worker-10`、`qiyegd-dev-1` 与 `audit-qiyegd-20261129-*` 容器 ID、运行时间及端口绑定保持完全不变。
2. **护栏拒绝测试**：在 `.spec-first/workspace/integration` 未设置 `QY_ENV_NAME` / `QY_COMPOSE_PROJECT` 时执行 `scripts/devenv.sh ps` 或 `up`，必须被护栏拦截并提示明确错误。
3. **双栈并行实测**：在集成工作区配置 `QY_ENV_NAME=delivery` + `QY_DYNAMIC_PORTS=1` 执行 `scripts/devenv.sh setup`，新栈与主栈同时处于 `healthy` 状态，双方宿主机端口互不冲突，分别执行后端单测/集成测试与 `/api/readyz` 探活均通过。
4. **CI 契约兼容**：不设置任何 `QY_*` 变量执行 `docker compose config`，输出项目名仍为 `qiyegd`、端口仍为 `13307/16379/7001/8088`，确保 `.github/workflows/ci.yml` 无需被迫重写。

---

## 4. 后续实施边界与建议路线

1. **严格守住原有文件契约与授权边界**：
   - `docker-compose.yml`、`scripts/devenv.sh`、`devenv/bootstrap.sh`、`devenv/git-hooks/pre-commit`、`.gitignore` 属于基础设施与隔离脚本，在 Phase 3 统一改造；
   - 生产多阶段 Dockerfile、Nginx 配置、`docker-compose.prod.yml`、备份恢复脚本、可观测指标模块、`docs/operations/pre-launch-checklist.md`、基准压测脚本等以**项目自有新增目录/独立交付文件**为主，避免破坏既有 API 契约与上游历史兼容性；若涉及 `main.ts`（如 `enableShutdownHooks` 或请求追踪中间件挂接），需在 Phase 2 明确授权范围。
2. **建议实施优先级**：
   - **Phase 3（最先落地）**：`ISO-01 ~ ISO-05`（环境隔离 + 护栏），为后续所有并行构建、生产验证、压测和备份恢复演练提供零冲突沙箱。
   - **Phase 4A（交付基座）**：`PROD-01 ~ PROD-05`、`GRACE-01 ~ GRACE-02`（生产 Dockerfile、Nginx、`docker-compose.prod.yml`、备份恢复与迁移回滚脚本、API 优雅关闭验证）。
   - **Phase 4B（可观测与基准）**：`OBS-01 ~ OBS-04`（`x-request-id` 链路追踪、低基数 `/metrics` 端点、基准测试脚本与基线报告）。
   - **Phase 4C / 收尾**：`DOC-01`（完成计划 003 遗留 U15 `docs/operations/pre-launch-checklist.md` 与文档同步）及 `PROD-07`（本地门禁与生产构建验证）。
