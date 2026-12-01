# Phase 1 架构与源码调研报告（T1-ARCH）

- **状态**：已完成只读源码调研
- **基线 SHA**：`95a8e4e752321e993395ba4c22b7e4b60fe2f119`
- **工作目录与分支**：`/Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration`（分支 `feat/engineering-delivery`）
- **核对说明**：源码中不存在任何 `jev-routing` 相关模块或功能，以下所有结论严格基于 `qiyegd_platform` 真实源码与文档。

## 1. 真实入口、请求生命周期、状态机、队列与对账器梳理

1. **双进程架构**：
   - `backend/src/main.ts` -> `AppModule`（Fastify 全局前缀 `/api`，只投递 `res-provision` 队列，不注册消费处理器）。
   - `backend/src/worker.ts` -> `WorkerModule`（无 HTTP 服务，仅加载 `TicketWorkerModule`、独立 `enableShutdownHooks()` 与启动超时兜底，避开上游 `TasksModule`/`ScheduleModule` 副作用）。
   - `frontend/`：Vue 3.5 + Ant Design Vue 4.2，通过 `src/api/resource-ticket/index.ts`（`BASE = '/api/res/tickets'`）交互，开发态经 `vite.config.ts#L98-L103` 剥离一层 `/api`。
2. **核心接口与权限边界**：
   - 18 条核心路由登记于 `backend/test/support/route-table.ts`：匿名探针中间件 `/api/healthz`、`/api/readyz`，只读运维概览 `GET /api/res/ops/summary`，以及工单 `meta/mine/approvals/track/export/export-logs/:id` 和命令 `submit/edit/withdraw/approve/reject/retry/reset-rounds`，加条件加载的模拟云 `POST /api/mock-cloud/v1/instances`。
3. **三层状态机与可靠性机制**：
   - 工单 `TicketStatus`、轮次 `ExecutionStatus`、尝试 `AttemptStatus` 三表分离；
   - `TicketCommandService` 经带范围读取、`version` 乐观锁更新、`withDeadlockRetry` 驱动写事务，事务提交后入队（3s Redis 等待上限，失败写 `ENQUEUE_FAILED` 交对账器补投）；
   - `ProvisionExecutorService` 先 CAS 抢占数据库时间租约，在事务外以工单级幂等键 `ticket-<id>` 调用 `CloudProvider`，写结果按 `execution -> ticket` 统一锁序并遇死锁整笔重试；配置类错误（400/401/403/422 -> `PROVIDER_CONFIG`）直接失败并 `round_credit + 1`，由 `job.discard()` 阻止 Bull 重试；
   - `ProvisionReconcilerService` 每 15s 扫描过期/空租约轮次，逐行行锁隔离非基础设施故障（满 5 次暂停对账进入 `quarantined`），补投上限 5 次（`RECONCILE_REQUEUE_LIMIT`）。

## 2. 路线 A vs 路线 B 对比与推荐主路线

- **路线 A（轻量可插拔 SDK / Headless 组件）**：利用率低，需丢弃已验证的 4 个 Vue3 页面与完整全栈测试/E2E 防线，不契合 1–20 人开箱即用诉求，重构风险高。
- **路线 B（小而美的独立全栈工单中台产品 + 薄 REST API/CLI 接入能力）**：直接继承全栈领域核心、RBAC 范围隔离与 500+ 测试资产，同时补齐外部 HTTP Provider 适配器、生产容器部署、低基数指标、备份恢复与零依赖 CLI/SDK 示例，以最小增量实现生产可用与面试展示闭环。
- **裁决**：选定 **路线 B** 作为第一阶段主路线。

## 3. 关键发现与初始评分

- **P0 阻断**：缺少根目录生产多阶段 Dockerfile 与 `docker-compose.prod.yml`（且前端 `.env.production` 指向外网 demo + 双 `/api` 代理契约未对接）；缺少非模拟云的外部 `CloudProvider` 实现。
- **P1 重要**：`NODE_ENV=development` 下上游关闭 JWT 过期校验、API 关闭钩子并泄露异常原文；上游底座安全债务（开放注册、MD5、宽泛 CORS、prod 高危/严重依赖）；`quarantined` 轮次缺少前端/运维恢复闭环；`docs/operations/pre-launch-checklist.md`（计划 003 U15）缺失。
- **P2 改进**：`README.md` 与现状漂移；Redis 故障阻断 `JwtAuthGuard`；`PROVIDER_CONFIG` 返还 `roundCredit` 无累计上限；`WorkerStatusBadge` 高频请求 `/meta` 且终态详情页持续轮询。
- **初始评分（高置信度）**：初始完成度 **82/100**、工程成熟度 **78/100**、部署就绪度 **48/100**。
- **M1/M2/M3 估算**：乐观 42h / 基准 66h / 保守 102h（单人全职口径，详细换算与人工/环境等待单列见 ADR-001）。
