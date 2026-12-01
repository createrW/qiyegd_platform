# 冻结契约、不变量与 Definition of Done（Phase 2）

- **状态**：FROZEN（未经主控在 Decision Log 显式变更，各子代理不得擅自改写）
- **基线 SHA**：`95a8e4e752321e993395ba4c22b7e4b60fe2f119`

---

## 1. 业务与兼容不变量（Mandatory）

1. **状态机与既有接口 100% 向后兼容**：`TicketStatus`、`ExecutionStatus`、`AttemptStatus`、`ErrorEnum` 业务码（2001–2009、1101–1102）、既有接口字段与语义只增不改。
2. **身份与数据范围边界**：所有工单读取、审批、修改、撤回、重试、导出与运维接口均以服务端数据库 `sys_user` / `sys_dept` / `sys_role` 为准（`SELF`/`DEPT`/`ALL`），绝不信任前端传入用户/部门参数。
3. **最多开通一次与锁序**：保留 `ticket-<ticketId>` 幂等键、CAS 数据库时间租约、`execution -> ticket` 统一行锁顺序与 `withDeadlockRetry`。
4. **不改动上游文件**：`git diff ab27242..HEAD` 与 `95a8e4e..HEAD` 对上游 `nest-admin`/`vue3-antdv-admin` 文件不产生任何新增修改。
5. **前序计划不可修改**：`docs/plans/2026-11-27-001-feat-resource-ticket-mvp-plan.md` 与 `docs/plans/2026-11-27-002-feat-resource-ticket-hardening-plan.md` 一字不改。

---

## 2. 新增工程契约与边界（Mandatory）

### 2.1 环境隔离契约（Phase 3）
- `docker-compose.yml` 顶层使用 `name: ${QY_COMPOSE_PROJECT:-qiyegd}`，四个宿主机端口绑定参数化：
  - `${QY_MYSQL_PORT:-13307}:3306`
  - `${QY_REDIS_PORT:-16379}:6379`
  - `${QY_API_PORT:-7001}:7001`
  - `${QY_WEB_PORT:-8088}:8088`
- 容器间内部网络服务名与端口（`mysql:3306`、`redis:6379`、`api:7001`、`web:8088`）保持不变，确保 `.github/workflows/ci.yml` 零改动兼容。
- `scripts/devenv.sh` 与 `devenv/git-hooks/pre-commit`：
  - 支持 `QY_ENV_NAME`（主仓库默认 `default`）与 `QY_COMPOSE_PROJECT`、`.devenv.env`（被 `.gitignore` 忽略）；
  - 处于 Git worktree（`[ -f "$ROOT/.git" ]`）时，禁止使用默认项目名 `qiyegd`（未设置隔离变量或 `.devenv.env` 时直接拒绝）；
  - 操作前检查已有容器 `com.docker.compose.project.working_dir == $ROOT`；
  - `QY_ENV_NAME=production` 时拒绝运行 `demo`、`crash-test`、`redis-fault-test`、`sigterm-test`、`multi-worker-test`；
  - 非默认环境下 `E2E_EVIDENCE_DIR` 默认落至 `/workspace/e2e/test-results/evidence-${QY_ENV_NAME}`，不污染已跟踪截图目录。

### 2.2 外部 HTTP Provider 与安全防线契约（Phase 4）
1. **AES-256-GCM 凭据保管（`backend/src/modules/resource-ticket/security/credential-vault.ts`）**：
   - 密文格式：`enc:v1:<kid>:<iv_b64>:<tag_b64>:<cipher_b64>`（12 字节随机 IV + 16 字节 AuthTag）。
   - 主密钥来源：独立环境变量 `RES_MASTER_KEYS`（支持逗号/JSON 多密钥映射 `<kid>:<base64_32B>` 与当前加密密钥 ID `RES_MASTER_KEY_ACTIVE`），**与数据库彻底分离**，支持新旧 `kid` 平滑轮换及撤销旧 `kid` 后解密立即失败。
   - 错误消息与日志严禁回显明文 token 或主密钥原文。
2. **SSRF 与跨主机泄漏防护（`backend/src/modules/resource-ticket/security/ssrf-guard.ts`）**：
   - URL 校验：禁止 `username:password@`、仅允许合法端口（1–65535）；`NODE_ENV=production` 时默认仅允许 `https:`（除非显式设置 `RES_PROVIDER_ALLOW_HTTP=true` 供受控沙箱）。
   - 禁止重定向：HTTP 请求配置 `maxRedirects: 0`（遇到 3xx 明确拒绝，杜绝跨主机认证头泄漏或重定向至内网）。
   - DNS 与 IPv4/IPv6 校验：通过自定义 HTTP/HTTPS Agent `lookup` 钩子，在建连前对解析出的**全部** IP 地址执行检查，默认拦截：
     - IPv4 环回 `127.0.0.0/8`、私网 `10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`、链路本地/云元数据 `169.254.0.0/16`、CGNAT `100.64.0.0/10`、未指定 `0.0.0.0/8`；
     - IPv6 环回 `::1`、未指定 `::`、ULA `fc00::/7`、链路本地 `fe80::/10`、IPv4 映射地址 `::ffff:<ipv4>`（还原为 IPv4 再校验）。
   - 显式受控放行：`RES_PROVIDER_ALLOW_PRIVATE_CIDRS` 支持部署者显式配置的私网 CIDR（用于本地/内网自部署服务），但 **云元数据 `169.254.169.254` / `fd00:ec2::254` 永远不可放行**。
3. **底层 IO 取消、边界校验与错误脱敏（`cloud-provider.client.ts` & `http-cloud-provider.client.ts`）**：
   - `RES_PROVIDER_DRIVER=mock|http`（默认 `mock`）。
   - 请求使用墙钟级 `AbortController` 绑定 `providerTimeoutMs` 与停机取消信号（`BeforeApplicationShutdown`），确保慢速分块流响应也在墙钟截止时真正中止底层 socket，并将 `ERR_CANCELED`/超时准确归类为 `PROVIDER_TIMEOUT`。
   - 限制响应体上限（`maxContentLength: 65536`、`maxBodyLength: 65536`）；2xx 响应体必须为非数组纯对象，且 `instanceId`（非空白字符串，1–64 字符）与 `privateIp`（合法 IPv4/IPv6 或非空白字符串 <= 64 字符）合法，否则归类为 `PROVIDER_REJECTED`。
   - 对非 2xx 响应安全提取摘要（不输出 `[object Object]`、剥离长堆栈与认证片段，截断安全长度）。
4. **并发预算与限额防御**：
   - `RES_WORKER_CONCURRENCY`：Bull `@Process({ concurrency })` 有界并发度，默认 `2`（正整数校验，不打破既有测试）；
   - `RES_MAX_PENDING_PER_USER`：单用户待审批（`PENDING_APPROVAL`）工单上限，默认 `50`（正整数校验，超过返回明确业务错误码，不入库）；
   - `RES_MAX_CONFIG_ERROR_CREDITS`：`PROVIDER_CONFIG` 自动返还 `round_credit` 累计上限，默认 `3`（正整数校验，防无限重试循环）。
5. **CSV 导出强化（`domain/csv.ts` & `ticket.controller.ts`）**：
   - 拦截前导空白/控制符后的公式前缀字符（`/^[ \t\r\n\v\f]*[=+\-@\t\r]/` 等）；导出响应附加 `X-Content-Type-Options: nosniff`。

### 2.3 可观测性与低基数指标契约（Trace & Metrics）
- 在 `backend/src/modules/resource-ticket/observability/res-metrics.service.ts` 维护严格低基数指标（绝不以 `ticketId`、`userId` 为标签）：
  - 开通尝试计数（按 `outcome` 与 `errorCode` 聚合）、开通延迟汇总（样本数、平均值、p50/p95/p99 环形窗口、最大值）、配置/SSRF 拦截计数、对账扫描与隔离计数、进程 `rss`/`heapUsed`/`uptimeSeconds`。
- 暴露 `GET /api/res/ops/metrics`（`OpsController`）：复用 `@Perm('res:ticket:track')` 与 `DataScope.ALL` 校验（仅管理员/审计员可访问，主管 2004，员工 1102，匿名 401），同步登记至 `backend/test/support/route-table.ts`。

### 2.4 前端竞态修复与薄 CLI 示例契约
- 前端修复 `useTicketMeta.ts`、`useMetaRecovery.ts`、`WorkerStatusBadge.vue`、`detail/index.vue`、`my/approval/track` 的并发请求序号/取消与卸载清理（`disposed` 守卫、清除定时器、`AbortController` 取消在途请求，确保旧响应不覆盖新筛选/卸载后不更新状态）。
- 新增零第三方依赖的 Node 22 原生脚本 `examples/ticket-cli.mjs` + `examples/README.md`，演示管理员/员工登录拿会话访问令牌、幂等提交工单、查询详情与运维指标诊断。

### 2.5 生产部署与恢复契约（Deploy）
- 新增 `deploy/Dockerfile.backend`（Node `22.22.2-bookworm-slim`，多阶段构建，非 root `node` 用户运行，无 `src/`/`test/`/`.env*`）、`deploy/Dockerfile.web`（构建 `VITE_BASE_API_URL=/api`、`VITE_BASE_URL=/` 并由 Nginx 托管）、`deploy/nginx.conf`（SPA `try_files` + `/api/` & `/api/api/` 兼容反代至 `api:7001` + 安全响应头）、`deploy/docker-compose.prod.yml`、`deploy/.env.prod.example`。
- 新增 `scripts/deploy.sh`：必须传入 `--project <name> --env <demo|prod>`（拒绝 `qiyegd` 默认开发栈），提供 `up`、`down`、`migrate`、`rollback`（带确认）、`backup`（MySQL `mysqldump`+SHA-256 与 Redis `BGSAVE`/快照）、`restore`（校验 SHA-256 并恢复校验）。

---

## 3. DoD 分类矩阵（Mandatory / 可延期 / 外部依赖）

| 类别 | 条目 | 完成标准 |
| --- | --- | --- |
| **Mandatory（必须全绿）** | 环境隔离 A/B 实测 | A 栈故障/重置/销毁不影响 B 栈及原有默认栈 |
| **Mandatory** | 安全与并发加固 | `ssrf-guard`、`credential-vault`、`HttpCloudProviderClient`、`AbortController`、配额与返还上限、CSV 加固、前端竞态修复均有反例单测/集成通过 |
| **Mandatory** | 既有 + 新增全门禁 | `lint`、`audit`、`gitleaks`、`test`、`test:int`、`fe:check`、`acceptance`（含新路由越权矩阵）、`crash-test`、`redis-fault-test`、`multi-worker-test`、`sigterm-test`、`e2e` 全部通过 |
| **Mandatory** | 生产制品与备份恢复 | `deploy/` 生产镜像构建启动健康；`MOCK_CLOUD_ENABLED=true` 在生产态拒绝启动；`http` 驱动对接受控外部桩闭环通过；`backup` -> 破坏 -> `restore` 数据一致 |
| **Mandatory** | 四要素与交付物 | 实测 Metrics 报告（并发 1/5/10）、2026-12-01 免费云调研、架构/时序/故障 Mermaid 图、合成 Demo 截图/录像与讲稿、`resume_shine`、计划 003 U15 清单与文档同步 |
| **外部依赖（Explicit Deferred）** | GitHub Actions 线上真实运行（AE12） | 未授权 `git push` 至远端；以本机等效容器运行 + `actionlint` 校验为交付依据，线上触发标为外部依赖 |
| **外部依赖（Explicit Deferred）** | 真实付费公有云实例部署与真实云厂商 API | 无付费云账号/AKSK 授权；以本地 Docker 生产全栈 + 受控沙箱 HTTP Provider 替代实测，云上按官方条款评估 |
