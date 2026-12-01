# 简历亮点与技术表达提炼（`resume_shine`）

> 严格口径声明：以下内容基于本仓库真实源码提交与实测证据提炼，不将 NestJS/TypeORM/Bull/Ant Design Vue 等框架原生能力包装成个人原创；所有量化指标均关联本次实测样本及提交号，未实测部分明确标出边界或归入“未来目标”。

---

## 一、项目状态三分类台账

### 1. 已实现且有实测证据（Verified & Evidenced）
- **并发与事务一致性核心**（`feat/resource-ticket-mvp` ~ `9789ac5`）：
  - `(applicant_id, client_request_id)` 唯一键 + 载荷 SHA-256 幂等提交与重放；单条带 `version` 条件更新与 `execution -> ticket` 统一锁序 + `withDeadlockRetry`（实测 30 并发同键请求 100% 单工单创建，c=10 P50 41.22ms / P95 56.89ms）。
  - CAS 数据库时间租约 + 固定 `jobId` + 工单级幂等键 `ticket-<id>`；`ProvisionReconcilerService` 逐行行锁隔离与 3s Redis 超时熔断（经 `crash-test`、`redis-fault-test`、`multi-worker-test` 2 副本 3 轮 `kill -9`、`sigterm-test` 优雅退出 `143` / `1s` 强杀 `137` 全通过）。
- **外部 HTTP Provider 安全与 IO 取消防线**（`53425b0`、`a87aea8`、`9789ac5`）：
  - AES-256-GCM 信封凭据加解密与多 `kid` 密钥轮换（`credential-vault.ts`）；协议/端口/禁重定向（`maxRedirects: 0`）/自定义 `lookup` 全量 IP 校验与永久封禁云元数据 `169.254.0.0/16` 防护（`ssrf-guard.ts`）；墙钟级 `AbortController` 拦截 Slowloris 慢响应并归类 `PROVIDER_TIMEOUT`，64KB 上限与严格结构校验（经真实 `http.createServer` 单测验证）。
- **服务端 RBAC、路由越权矩阵与前端竞态防护**（`740190f`、`257b1ef`）：
  - 全路由登记表与元数据自动对账（102 用例路由权限矩阵测试，含分页回归共 103 例 100% 通过）；`useLatestListRequest` + 组件卸载 `AbortController` 守卫（53 个 Vitest 单测 + Chromium 14 个 Playwright E2E 通过）。
- **可观测性、多阶段生产容器化与备份恢复闭环**（`fbfc232`、`phase7-prod-recovery.md`）：
  - 单行白名单 `ResLog`、低基数 `/api/res/ops/metrics`（与 `/ops/summary`）、匿名探针 `/api/healthz` & `/api/readyz`；多阶段非 root 容器镜像（`backend` 728MB、`web` 87.9MB）、Nginx `/api` 代理、多环境参数化隔离与 A/B 实测无串扰；`scripts/deploy.sh` 实现干净启动 28s、SHA-256 校验备份 1s / 无损恢复 2s。
- **全层自动化门禁**（`0f69f6a`、`7855379`）：
  - 后端 23 套件 272 单测、12 套件 157 集成、7 套件 115 验收、前端 7 文件 53 单测、自有目录 lint 0 错 0 警、`gitleaks` 0 泄漏、`actionlint` 0 错误。

### 2. 已实现但存在受限前提（Implemented with Known Scope Limits）
- **多副本水平扩展**：当前在单台 4C/6GiB VM 上验证了 2 个 Worker 副本并发与 `kill -9` 收敛；3+ 副本与跨宿主机网络分区尚未实测。
- **性能与内存观测**：并发 `1 / 5 / 10`（每档 30 请求）下全流程零失败/零 429，异步开通 `p50=332.17ms`，API 进程 RSS 增量 `+31.13 MiB`；属于小样本单机 VM 基线，不可直接外推为长时稳态容量 SLA。
- **真实云厂商对接**：已实现生产态 AES-GCM + SSRF 保护的 `HttpCloudProviderClient` 并在生产容器内对接本地受控 HTTP 桩完成 `p50=54ms` 开通实测；因无公有云付费账户授权，未在真实 AWS/阿里云 API 上运行。

### 3. 未来目标（Future Roadmap — 不在当前成果中冒充已实现）
- 对接真实公有云异步创建 API，并补齐租约心跳续租与单调递增围栏令牌（Fencing Token）。
- 上游基础依赖大版本升级清零历史漏洞基线（如 `fastify`、`@fastify/middie`、`engine.io`、`xlsx`），将 `/api/auth/register` 与单次 MD5 口令迁移至管理员配号 + `scrypt`/`argon2`。
- 资源到期自动销毁回收、Webhook/邮件通知及外部 Prometheus + Alertmanager 告警集成。

---

## 二、分岗位英文简历 Bullets（关联实测证据与真实提交）

### A. Backend Software Engineer（后端研发工程师）
- **Architected an idempotent, lease-guarded provisioning state machine** in NestJS + TypeORM + MySQL 8.4 + Redis/Bull using unique `(applicant_id, client_request_id)` + SHA-256 payload hashing, optimistic versioned `UPDATE`s, consistent `execution -> ticket` lock ordering with deadlock retries, and DB-clock CAS leases; sustained **100% single-ticket idempotency** (`1` created / `29` replayed across 30 concurrent submits at `c=10`, P50 `41.22 ms`, P95 `56.89 ms`) and zero duplicate instance creation across `kill -9`, Redis `stop`/`pause`/ACL faults, and 2-worker crash chaos tests (`9789ac5`, `phase5-gate.md`).
- **Built a self-healing reconciler and bounded fault-isolation pipeline** (`ProvisionReconcilerService`) with per-row locking, 3s bounded Redis timeouts, retry-limit quarantine (`reconcile_failures >= 5`), and non-retryable config-error short-circuiting (`job.discard()` + capped `round_credit`), verified by **272 unit tests**, **157 integration tests**, and **115 API acceptance tests** including a 102-case route-level RBAC/scope authorization matrix (103 cases incl. pagination) (`a87aea8`, `7855379`).
- **Hardened external cloud webhook integration (`HttpCloudProviderClient`)** with AES-256-GCM multi-key (`kid`) credential rotation (`CredentialVault`), DNS-rebinding & cloud-metadata (`169.254.0.0/16`) SSRF blocking (`SsrfGuard`), `maxRedirects: 0`, 64 KB payload caps, and wall-clock `AbortController` timeouts to terminate Slowloris streams cleanly (`53425b0`, `9789ac5`).

### B. Full-Stack Engineer（全栈工程师）
- **Delivered a complete internal cloud-host request & approval platform** (NestJS 11 + Vue 3.5 / Ant Design Vue 4.2 + Playwright) covering idempotent submission, department-scoped wait-time-ordered approval queues, execution timelines, CSV export with formula-injection neutralization (`csv.ts` + `nosniff`), and round-exhausted re-submission/admin reset (`53425b0`, `257b1ef`).
- **Eliminated frontend async race conditions and stale UI state** across ticket lists, metadata recovery, and polling components via a shared monotonic request-sequence + `AbortController` composable (`useLatestListRequest`) and unmount cleanup guards, validated with **53 Vitest unit tests** and **14 Playwright E2E flows** (`257b1ef`, `fbfc232`).
- **Added a zero-dependency Node 22 CLI client (`examples/ticket-cli.mjs`)** demonstrating strict separation of user login credentials, short-lived bearer session tokens, and encrypted upstream provider secrets with automated secret redaction (`257b1ef`).

### C. AI Infrastructure / Platform Engineer（基础设施与平台工程）
- **Built reproducible multi-stage non-root Docker production artifacts and automated backup/restore tooling** (`deploy/`, `scripts/deploy.sh`) featuring Nginx SPA + `/api` reverse proxying, fail-fast production guards against mock providers (`NODE_ENV=production`), SHA-256-verified MySQL + Redis snapshot backups, and parameterized Compose isolation (`QY_COMPOSE_PROJECT`) — achieving **28s cold startup**, **1s backup**, **2s lossless restore**, and verified zero cross-stack interference across parallel environments (`4f6d047`, `phase3-isolation.md`, `phase7-prod-recovery.md`).
- **Implemented low-cardinality observability and graceful shutdown pipelines** including unauthenticated MySQL/Redis readiness probes (`/api/healthz`, `/api/readyz`), redacted single-line structured logs (`ResLog`), bounded-window percentile metrics (`/api/res/ops/metrics`), and `SIGTERM` in-flight draining (`143` graceful vs `137` forced `SIGKILL` recovery), plus automated `lint`/`pnpm 10 audit`/`gitleaks` CI gates (`0f69f6a`, `phase5-gate.md`).
