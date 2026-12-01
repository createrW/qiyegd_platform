# 工程决策日志（Decision Log）

| 编号 | 阶段 | 决策主题 | 最终裁决 | 依据与备选考量 |
| --- | --- | --- | --- | --- |
| **DEC-01** | Phase 0 | 仓库真实业务边界 | 严格按真实仓库 `qiyegd_platform`（企业资源申请与工单中台）实施；不套用提示词默认 `jev-routing` 示例背景。 | 仓库目录、提交历史与文档全部为工单中台，无任何 LLM 路由代码。 |
| **DEC-02** | Phase 0 | Worktree 位置与环境不破坏原则 | 所有新建 worktree 放置在 `.spec-first/workspace/` 下；不修改主仓库 `main`（`82f59e1`）未跟踪文件，不触碰外部 `codex-ckb-security` 及现有 `qiyegd-*` / `audit-*` 容器。 | Colima virtiofs 仅挂载了 `qiyegd_platform` 目录树；仓库外 worktree 容器无法直接挂载。 |
| **DEC-03** | Phase 2 | 第一阶段主路线选择 | 选定 **路线 B：小而美的独立全栈工单中台（共享领域核心 + 薄 HTTP API / Web UI / CLI 示例）**。 | 最大化复用已有三层状态机、RBAC 范围与 500+ 测试资产，兼顾 1–20 名用户开箱体验与外部脚本集成。 |
| **DEC-04** | Phase 2 | 上游底座文件红线与债务处置 | 保持 `backend/`、`frontend/` 上游既有文件 **0 新增改动**；上游安全/结构债务通过外围防线（Nginx、配置模板、自有新增模块）和 `docs/operations/pre-launch-checklist.md`（U15）闭环记录，不修改前序计划 001/002。 | 守住计划 003 KTD1 约定及 `lint-baseline.sh` 子集约束；避免破坏上游与升级路径。 |
| **DEC-05** | Phase 2 | 外部 HTTP Provider 与凭据安全边界 | 保持 `RES_PROVIDER_DRIVER=mock` 为开发测试默认值，新增 `http` 外部驱动；凭据支持 `RES_PROVIDER_TOKEN_ENC`（AES-256-GCM + 多 `kid` 主密钥轮换 `RES_MASTER_KEYS`）或环境变量 `RES_PROVIDER_TOKEN`，配合 `ssrf-guard`、`AbortController` 墙钟硬超时与 64KB 响应上限。 | 满足 BYOK/独立密钥保管（不存库明文、不进日志）、SSRF/DNS rebinding 防护与底层 IO 真正取消。 |
| **DEC-06** | Phase 2 | 生产前端 `/api` 路径兼容策略 | 不修改上游 `request.ts`，由根级 `deploy/nginx.conf` 配置 `location ^~ /api/api/` 重写或精确代理 `rewrite ^/api/api/(.*)$ /api/$1 break;`（同时兼容 `/api/`）并固定生产构建 `VITE_BASE_API_URL=/api`、`VITE_BASE_URL=/`。 | 完美兼容 `frontend/src/api/resource-ticket/index.ts` 与 `vite.config.ts` 现有开发代理契约，避免生产 404 或改动上游 Axios 封装。 |
| **DEC-07** | Phase 2 | 观测与路由表门禁契约 | 在 `OpsController`（`@Controller('res/ops')`）新增 `GET /api/res/ops/metrics`（`@Perm('res:ticket:track')` + `DataScope.ALL`），并强制同步更新 `backend/test/support/route-table.ts` 与越权矩阵。 | 复用现有权限与路由完整性门禁（`route-table.int-spec.ts`），确保新端点 100% 经过 5 角色越权验证。 |
| **DEC-08** | Phase 2 | 防护范围取舍（保持既有单测不退化） | 保留 `assertMockCloudConfig` 仅识别精确 `production` 的既有测试约定（`resource-ticket.config.spec.ts#L82`），同时在 `deploy/` 生产脚本与 `pre-launch-checklist.md` 中强制要求 `NODE_ENV=production`。 | 避免随意变更既有明确的测试契约。 |
