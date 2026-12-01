# Phase 1 QA 基线与盲区审查报告（T1-QA）

- **状态**：DONE（只读核查完成，未修改业务实现代码，未启动/修改容器或运行写库测试）
- **基线 SHA**：`95a8e4e752321e993395ba4c22b7e4b60fe2f119`（分支 `feat/engineering-delivery`，基于 `feat/production-readiness`）
- **工作目录**：`/Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration`
- **实际修改文件**：仅 `docs/governance/reports/phase1-qa.md`

---

## 1. 已有测试分层盘点与计划 003 遗留未完成项

### 1.1 测试分层盘点（基于源码与配置文件实盘统计）

| 层级 | 配置 / 入口脚本 | 文件数 | 用例数（代码统计 / 基线报告） | 覆盖范围与定位 |
| --- | --- | --- | --- | --- |
| 后端单元测试 | `backend/package.json` (`jest`, `testRegex: .*\\.spec\\.ts$`) / `scripts/devenv.sh test` | 19 个文件（`resource-ticket/` 下 14 个，上游/其他模块 5 个） | 113 个 `it` 声明（含 `it.each` 展开，基线报告共 214 个用例） | 领域纯函数（状态机、允许操作、scope、hash、重试策略、CSV 转义）、配置校验、结构化日志 `ResLog`、事务死锁重试、`withRedisTimeout`、探针并发合并、心跳服务、worker 启动超时、`CloudProviderClient` 错误分类（4 个测试块） |
| 后端集成测试 | `backend/test/jest-integration.json` (`--runInBand`, `globalSetup`) / `scripts/devenv.sh test:int` | 11 个 `.int-spec.ts` | 141 个 `it` 声明（基线报告 11 套件 148 用例，因 `ops-summary`/`probe` 展开或基线统计） | 连接真实 MySQL (`qiyegd_test`) 与 Redis (`DB 5`, prefix `res:provision:test`)：迁移往返、MockCloud、工单命令与并发/死锁、查询范围与审批排序、CSV 导出、队列入队/超限、执行服务与租约、对账器逐行隔离/补投上限/关闭钩子、探针中间件、运维概览、路由元数据完整性 |
| API 验收测试 | `backend/test/jest-acceptance.json` (`maxWorkers: 1`) / `scripts/devenv.sh acceptance` | 7 个 `.acc-spec.ts` | 15 个静态 `it` 声明（其中 `authz-matrix` 动态生成 98 用例；基线报告 7 套件 110 用例） | 对运行中的 `api` + `worker` + `mysql` + `redis(DB 0)` 走真实 HTTP + 登录验证码流程：全链路、幂等并发、越权与审计只读、路由×角色越权矩阵、重复投递、失败重试/配置类错误/轮次重置、运维概览 |
| 故障注入与多副本实验 | `scripts/devenv.sh` (`crash-test`, `redis-fault-test`, `sigterm-test`, `multi-worker-test`) | 4 个编排子命令 + 4 个 `*-phases.ts` | 4 类运行栈编排实验 | worker `kill -9` 崩溃恢复与投递丢失；Redis `stop`/`pause`/`acl`/`health` 故障与注销令牌拦截；worker `SIGTERM` 优雅退出(143) vs `stop -t 1` 强杀(137)；2 副本 worker 竞争与 kill 实验 |
| 前端 Vitest 单测 | `scripts/checks/fe-check.sh` (`pnpm exec vp test run`) | 6 个 `.test.ts`（工单专属 2 个，通用 4 个） | 46 个 `it` 声明（基线报告 6 文件 46 用例） | 工单状态/轮询间隔/失败文案/到期计算/等待时长/事件时间线/导出响应解析/业务码反应；`useTicketMeta`、`useMetaRecovery`、`approvalEmptyText`；通用表单/弹窗/路由/操作图标回归 |
| 浏览器 Playwright E2E | `e2e/playwright.config.ts` (`workers: 1`, `retries: 0`) / `scripts/devenv.sh e2e` / `e2e:cross` | 3 个 `.spec.ts`（主流程 14 用例 + crash 观察 1 + README 截图 1） | 14 + 1 + 1 用例 | 默认仅跑 Chromium；跨浏览器 (`e2e:cross`) 串行跑 Chromium/Firefox/WebKit；覆盖全链路、刷新一致性、CSV 导出、跨部门越权、失败重试、轮次用尽复制与重置、到期提示、审批排队排序、双击提交幂等、元数据失败恢复与焦点播报、详情页并发刷新 |
| 静态门禁与 CI | `.github/workflows/ci.yml` + `scripts/checks/*.sh` | 1 workflow + 4 check scripts | 3 个 CI Job (`backend`, `frontend`, `security`) | 类型检查、自有目录零容忍 lint、全量 lint 基线比较（backend 12 文件 / frontend 37 文件子集）、prod 依赖审计基线比对（backend 95 high + 7 critical / frontend 4 high）、gitleaks 密钥扫描 |

> **关键覆盖结构缺口（单测缺失清单）**：
> 后端 `services/`（`TicketActorService`, `TicketCommandService`, `TicketEventService`, `TicketExportService`, `TicketQueryService`, `WorkerStatusService`）、`ops/ops-summary.service.ts`、`ticket.controller.ts`、`worker/provision-executor.service.ts`、`worker/provision-reconciler.service.ts`、`worker/provision.processor.ts` 均无独立单测，主要依赖集成测试间接覆盖；集成测试虽覆盖主路径，但部分外部失败边界（如 HTTP 流式慢响应/取消、非预期 malformed 响应体、并发限额）未设计反例。

### 1.2 计划 003 遗留未完成项与历史盲区

1. **U15（上线前置清单与文档最终同步）未完成**：
   - 检查工作区提交历史（截至 `95a8e4e`）与目录确认：`docs/operations/pre-launch-checklist.md` **不存在**；`docs/validation/2026-11-28-production-readiness-test-report.md` 仅覆盖 U1–U14 与 U16，无 U15 章节。
   - 计划 003 中 U15 要求的上线前置清单（含 `fastify` 5.2.2、`@fastify/middie`、`handlebars` 等 prod 高危/严重依赖漏洞升级、Redis 故障期间上游异常过滤器泄露 `ioredis` 错误原文等）、文档命令/锚点核对及受影响 README 截图重跑均尚未执行。
2. **AE12（GitHub Actions CI 真实运行）标记为 `deferred`**：
   - `docs/validation/2026-11-28-production-readiness-test-report.md` 第 613–618 行明确记录：仅在本地全新 `dev` 容器内模拟执行了各 Job 的 `run` 步骤，**尚未推送分支至 GitHub 触发真实工作流（3 个 Job 变绿及故意失败使 `backend` 变红均未执行）**，负责人为用户，解除条件为推送授权。
3. **跨环境与历史遗留盲区（计划 002 报告延续至今）**：
   - `fe-check.sh` 的 `pnpm build` 仅校验编译打包通过，**从未运行过前端生产构建产物与生产模式后端的 E2E/联调**（详见 2.4 节）。
   - E2E 跨浏览器（`e2e:cross`）在计划 003 报告中未见重新执行记录（计划 003 各单元仅运行了默认 `chromium` 全量）。

---

## 2. 重点盲区深度分析（源码级证据）

### 2.1 前端异步请求竞态与卸载清理盲区

经逐行核查 `frontend/src/views/resource-ticket/**` 与底层 `DynamicTable`，已有防竞态措施仅局部存在于详情页，以下模块存在明确缺陷：

1. **详情页已有局部防御但仍缺网络取消与彻底清理**（`frontend/src/views/resource-ticket/detail/index.vue` L179, L231–265, L288–291）：
   - 已有 `requestSeq` 与 `disposed` 标记，可防止先发后到旧响应覆盖 `detail.value`，也是目前唯一被 E2E（`ticket-flow.spec.ts` L536–577）验证过的竞态点。
   - **盲区**：`ticketDetail(id)` 未传入 `AbortController.signal`，组件卸载或快速切换 `?id=` 时旧 HTTP 请求仍继续消耗连接与超时等待；且 `finally`（L263）仅判断 `seq === requestSeq` 未判断 `!disposed`，在组件卸载后仍执行 `loading.value = false`。
2. **`useTicketMeta.ts` 无卸载保护、无重入取消**（`frontend/src/views/resource-ticket/components/useTicketMeta.ts` L9–33）：
   - 组件在 `onMounted(loadMeta)` 发出请求后，若在接口返回（或超时 10s）前路由跳转卸载，**无 `onBeforeUnmount` / `disposed` 守卫**：Promise 完成后仍会写入 `meta.value`、`metaError.value`、`metaLoading.value`。
   - `metaLoading` 仅通过 `if (metaLoading.value) return false` 拦截重入，无 `AbortSignal` 取消。
3. **`useMetaRecovery.ts` 卸载后仍执行 DOM 移焦与状态写入**（`frontend/src/views/resource-ticket/components/useMetaRecovery.ts` L46–61）：
   - 用户点击重试后若在 `options.loadMeta()` 返回前离开页面，异步恢复后仍修改 `retrying.value`、`announcement.value`，并调用 `await nextTick()` 与 `focusFirst(...)`。
4. **`WorkerStatusBadge.vue` 卸载后仍写状态与触发 `emit`**（`frontend/src/views/resource-ticket/components/WorkerStatusBadge.vue` L44–66）：
   - `onBeforeUnmount` 仅执行 `clearInterval(timer)`，未记录 `disposed` 也未中止在途 `ticketMeta()`。当 `/api/res/tickets/meta` 响应慢于用户页面停留时间时，卸载后仍会执行 `worker.value = meta.worker` 与 `emit('update', meta.worker)`。
   - 此外在 `track/index.vue` 中，父组件 `useTicketMeta()` 与子组件 `WorkerStatusBadge` 会各自独立请求一次 `/meta`。
5. **列表页（`my` / `approval` / `track`）筛选与分页并发竞态完全裸奔**（`frontend/src/views/resource-ticket/{my,approval,track}/index.vue` 与 `frontend/src/components/core/dynamic-table/src/hooks/useTableMethods.ts` L74–146）：
   - 三个列表页的 `loadTableData` / `loadTickets` 直接透传 `ticketMine(params)`、`ticketApprovals(params)`、`ticketTrack(params)`，未加任何请求序号或 `AbortSignal`。
   - `useTableMethods.ts` 的 `fetchData` 仅使用 `debounce`，**无 `requestSeq` 也无 `AbortController`**：若第 1 次筛选（如全量查询耗时 2s）与第 2 次筛选（如特定状态查询耗时 0.2s）先后发出，第 1 次的旧响应后返回时会直接覆写 `tableData.value = resultItems` 与分页 `total`，导致界面展示数据与当前筛选条件/页码完全错位！
   - 连带影响：`track/index.vue` L109 在请求发出前同步更新 `lastFilters.value = pick(params, FILTER_KEYS)`，一旦列表请求失败或发生旧响应覆盖，导出 CSV 使用的 `lastFilters` 与页面实际显示数据脱节。
6. **`useTicketActions.tsx` 与 `track/index.vue#exportCsv` 无卸载保护**：
   - `useTicketActions.tsx`（L63–97, L226–243）在异步操作完成前若用户导航离开，仍会执行 `hooks.onChanged()`、`message.success` 与 `pendingIds` 状态更新；弹窗表单捕获开窗时刻的 `ticket.version` 快照（虽有后端 `2003` 兜底，但并发轮询刷新后不会同步更新弹窗内版本号）。
   - `track/index.vue`（L115–130）导出耗时最长可达 60s（`axios` `timeout: 60_000`），期间卸载页面后仍触发 `saveAs`、toast 提示及 `exportLogTableInstance?.reload()`。

### 2.2 后端并发提交、限额防御与边界输入盲区

1. **缺乏业务配额与并发刷单限额防御**（`TicketCommandService.submit`, `ticket-command.service.ts` L81–123；`TicketController`, `ticket.controller.ts` L60–67）：
   - 当前仅存在 `(applicant_id, client_request_id)` 唯一索引的**幂等去重**，**没有任何业务配额限制**：无单用户最大 `PENDING_APPROVAL` 工单数限制、无单部门/全局在途申请上限、无冷却窗口。
   - 接口层 `TicketController` 统一配置 `@Throttle({ default: { limit: ticketThrottleLimit, ttl: 60_000 } })`，其中 `ticketThrottleLimit()` 取 `Math.max(300, envNumber('THROTTLE_LIMIT', 20))`（开发引导配置 `THROTTLE_LIMIT = 600`）。写接口 `POST /api/res/tickets` 与只读轮询接口共用不低于 **300 次/分钟** 的高阈值，同一用户使用不同 UUID 在 1 分钟内可合法并发灌入数百张待审批工单，挤占审批队列与数据库空间。
2. **DTO 类型转换与边界输入防御弱点**：
   - **布尔/数组隐式转为整数**（`CreateTicketDto` L19–22、`TicketFilterDto` L34–37、`RetryTicketDto` L8–10）：使用 `@Type(() => Number)` 时，JSON 传入 `durationDays: true` 或 `durationDays: [1]` 会被 `Number()` 静默转换为 `1` 通过 `@IsInt() @Min(1) @Max(90)` 校验，而非作为非法类型拒绝；同理 `expectedRound: true` 会通过 `@Min(1)` 校验。
   - **分页参数截断解析**（`backend/src/common/dto/pager.dto.ts` L16–29）：`Number.parseInt(val)` 会将 `"10abc"` 解析为 `10`、`"1e5"` 解析为 `1` 并通过校验，而不是拒绝畸形输入；此外 `page=0`/`pageSize=0` 因三元表达式 `val ? ... : 1` 静默回退为 `1` 和 `10`（已有验收测试固定该上游行为，需区分"允许回退"与"非法字符串截断"）。
   - **日期筛选边界与格式兼容性**（`TicketFilterDto` L22–30、`TicketQueryService.applyFilters` L37–39, L159–162）：仅校验 `@IsDateString()`，**未校验 `submittedFrom <= submittedTo`**（反转区间静默返回空集）；未校验带时区后缀的 ISO 字符串（如 `2026-11-28T00:00:00.000Z` 或 `+08:00`）直接拼接为 MySQL `DATETIME(3)` 参数时在 `STRICT_TRANS_TABLES` 下是否触发 `ER_TRUNCATED_WRONG_VALUE`（HTTP 500）。
   - **幂等键与长度/格式边界**：`@IsUUID()` 未限制为 v4（允许 v1/v3/v5）；`TicketCommandService.submit` catch 块（L116–118）在事务外读取 `existing`，若极端情况下未查到将重新抛出原始 `ER_DUP_ENTRY` 导致 HTTP 500。
   - **多端/单用户并发审批与状态冲突**：`approve`/`reject`/`edit`/`withdraw`/`retry`/`resetRounds` 在进入 `withDeadlockRetry` 事务前先执行无锁 `findVisible`（`ticket-command.service.ts` L126, L144, L160, L194, L220, L254），虽在事务内有条件更新兜底，但 DTO/并发边界测试尚未覆盖"提交不同类型畸形负载 + 并发抢占"与"跨角色并发组合"。

### 2.3 HTTP Provider 超时取消与 Malformed 响应反例盲区

核查 `backend/src/modules/resource-ticket/worker/cloud-provider.client.ts`（L56–107）与 `cloud-provider.client.spec.ts`（L1–66）：

1. **现有单测严重不足**：`cloud-provider.client.spec.ts` 仅 4 个测试块（66 行），且全部通过 `jest.spyOn(axios, 'create').mockReturnValue({ post })` 伪造返回值，**从未启动真实 HTTP Server 测试网络层超时、流中断、畸形响应、响应头异常**。
2. **超时与取消（Abort / Slow Response）盲区**：
   - **不支持/未识别取消信号**：`createInstance` 不接收 `AbortSignal`，也未传入 `AbortSignal.timeout(config.providerTimeoutMs)`。一旦底层或未来通过 `AbortController` 取消请求，Axios 1.8.4 抛出 `CanceledError`（`code: 'ERR_CANCELED'`）；而 `catch` 块（L86）仅判断 `error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT'`，导致取消/信号超时被错误归类为 `PROVIDER_UNAVAILABLE`（`开通接口连接失败：ERR_CANCELED`）而非 `PROVIDER_TIMEOUT`。
   - **Socket 空闲超时 vs 整体耗时上限**（计划 002 报告 2.2 节已从 `axios/lib/adapters/http.js` 源码证实）：Axios 的 `timeout` 在 Node 适配器下为 socket inactivity timeout。若上游 Provider 先返回 HTTP 200 头或每隔 1 秒吐出 1 字节分块响应（Slowloris / 慢速分块挂起），单次尝试可无限期超过 `providerTimeoutMs`（5s）乃至超过执行租约（7s）与 `stop_grace_period`（30s），导致租约漂移或优雅停机超时被强杀。
3. **Malformed 响应反例盲区**：
   - **`errorMessageOf(data)` 类型假设脆弱**（L56–62）：若非 2xx 响应体中 `data.error.message` 或 `data.message` 是数组（如 NestJS ValidationPipe 默认返回的 `string[]`）或嵌套对象 `{}`，模板插值会生成 `[object Object]` 或逗号拼接原始结构；若 `data` 为字符串（如反代 502 HTML 页面），`errorMessageOf` 返回空串。
   - **2xx 畸形字段绕过校验**（L102–105）：仅检查 `typeof body.instanceId !== 'string' || !body.instanceId || typeof body.privateIp !== 'string' || !body.privateIp`。
     - 传入 `{ instanceId: '   ', privateIp: '   ' }`（纯空白字符）或非法 IP 格式（`"not-an-ip"`）或超长字符串（> 64 字符，超出 `TicketEntity` `varchar(64)` 列宽！）**会通过校验并在落库时触发 `ER_DATA_TOO_LONG` 异常**！
     - 传入 JSON 数组 `[{ instanceId: '...', privateIp: '...' }]`、`{ instanceId: '1', privateIp: '2', existing: 'false' }` 均未被严格校验结构。
   - **无响应体大小上限**：`axios.create` 未设置 `maxContentLength` / `maxBodyLength`，恶意或故障 Provider 返回超大响应体或超长错误消息会导致 Worker 内存飙升。
   - **响应截断 / 非法 JSON**：`Content-Type: application/json` 但响应体为损坏 JSON（如 `{"instanceId":`）时 Axios 默认不抛错而透传原始字符串到 `response.data`，走 L104 报 `PROVIDER_REJECTED`；但未有任何集成/单测覆盖该行为。

### 2.4 生产构建运行验证盲区

经核查 `frontend/.env.production`、`frontend/vite.config.ts`、`docker-compose.yml` 与 `scripts/checks/fe-check.sh`：

1. **生产环境变量存在上游外网硬编码陷阱**（`frontend/.env.production` L6–11）：
   - `VITE_BASE_API_URL = 'https://nest-admin-api.pages.dev'`
   - `VITE_BASE_URL = /vue3-antdv-admin/`
   - 直接运行 `scripts/checks/fe-check.sh` 中的 `pnpm build`（`NODE_ENV=production vp build`）产出的 `frontend/dist/` 会把静态资源基础路径打成 `/vue3-antdv-admin/`，并把全部 API 请求发往外网演示地址 `https://nest-admin-api.pages.dev`！
2. **从未验证过前端生产构建产物 + 反向代理运行态**：
   - `docker-compose.yml` 中 `web` 容器始终运行 `pnpm dev`（Vite 开发服务器），`fe-check.sh` 只验证 `pnpm build` 退出码为 0。
   - 生产构建下 `request.ts` 的 `baseApiUrl` 与 Nginx/静态服务器 `/api` 代理路径重写（开发代理剥离一层 `/api`，`vite.config.ts` L102）、`VITE_BASE_URL = /`、TinyMCE 静态资源（`fe-check` 日志已知存在 tinymce 插件 ENOENT 提示）、`VITE_DROP_CONSOLE = true` 与懒加载 chunk 均未在真实浏览器/E2E 中验证过。
3. **后端从未以 `NODE_ENV=production` 真实启动跑通闭环**：
   - `docker-compose.yml` 中 `api`（L107）与 `worker`（L134）均固定设置 `NODE_ENV: development`。
   - 仅 `resource-ticket.config.spec.ts` 单测验证了 `NODE_ENV=production` + `MOCK_CLOUD_ENABLED=true` 拒绝启动的校验函数；真实生产态配置（关闭 `MOCK_CLOUD_ENABLED`、Swagger 关闭、默认全局 `THROTTLE_LIMIT=20` vs `TicketController` 300 覆盖、静态资源/日志策略）下启动 API + Worker 的行为未在运行栈上实测。

### 2.5 环境 A/B 隔离与基线脚本在隔离环境下的运行前提

经对 `docker-compose.yml`、`scripts/devenv.sh`、`devenv/bootstrap.sh`、`backend/test/support/*` 源码核查及对 `colima-qiyegd` 的只读探测：

1. **当前 `colima-qiyegd` 实测现状（只读命令观测）**：
   - VM `qiyegd` 正在运行（4 核 / 6GiB / 40GiB），内部已运行两套栈：
     - 默认栈（环境 A）：`qiyegd-mysql-1` (`127.0.0.1:13307->3306`)、`qiyegd-redis-1` (`127.0.0.1:16379->6379`)、`qiyegd-api-1` (`127.0.0.1:7001->7001`)、`qiyegd-web-1` (`127.0.0.1:8088->8088`)、`qiyegd-worker-10`、`qiyegd-dev-1`，挂载卷 `qiyegd_*`。
     - 独立审计栈：`audit-qiyegd-20261129-{mysql,redis,dev}-1`（未映射宿主机端口），挂载卷 `audit-qiyegd-20261129_*`。
2. **当前工作区基线脚本的隔离前提与碰撞风险**：
   - **项目名与卷碰撞**：`docker-compose.yml` 第 8 行硬编码 `name: qiyegd`，`scripts/devenv.sh` 第 14 行 `COMPOSE=(docker compose -f "$ROOT/docker-compose.yml")` 无 `-p` 参数。在集成工作区直接执行 `scripts/devenv.sh up` 会直接操作/覆盖环境 A 的 `qiyegd-*` 容器与 `qiyegd_*` 命名卷，违反禁止触碰原有默认栈的约束。
   - **宿主机端口冲突**：`docker-compose.yml` 硬编码映射 `127.0.0.1:13307/16379/7001/8088`，`scripts/devenv.sh` L467 `readyz_probe()` 硬编码请求 `http://127.0.0.1:7001/api/readyz`。即使更换 Colima profile，宿主机同端口也无法同时绑定两套栈；而在同一 `colima-qiyegd` 内跑环境 B 则必须使用独立 project name、独立卷且移除或参数化宿主机端口映射（类似 `audit-qiyegd-20261129`）。
   - **工作区初始化前提**：当前 `.spec-first/workspace/integration` 为干净 worktree，缺少被 gitignore 的 `backend/.env.development`、`frontend/.env.development.local`、`backend/dist/`、`frontend/dist/`。`devenv.sh` 的 `test:int` 需先有可用 `mysql`/`redis` 与 `backend/dist`（`global-setup.ts` 依赖 `dist/config/database.config.js`）；`acceptance`/`crash-test`/`redis-fault-test`/`sigterm-test`/`multi-worker-test` 均强依赖 `app_built()` 与已启动的 `api`/`worker`；`audit` 与 `install` 依赖联网访问 `https://registry.npmjs.org/`。
   - **前端 Vite 热更新缓存陷阱**：`scripts/devenv.sh` L112–116 记录 Colima virtiofs/9p 挂载下容器内 Vite 收不到宿主机文件变更通知，因此非 E2E 场景修改前端代码后若不重启 `web` 也会读到旧缓存。

---

## 3. Phase 3 与 Phase 5 失败反例清单与验证方法

### 3.1 Phase 3（环境隔离改造验证）失败反例清单

| 编号 | 检验目标 | 失败反例设计（输入 / 操作） | 预期失败或隔离判定标准 | 验证方法与观测命令 |
| --- | --- | --- | --- | --- |
| **P3-N1** | 环境 A 不被接管或污染 | 启动/操作隔离栈（环境 B）前记录环境 A (`qiyegd-*` 与 `audit-qiyegd-20261129-*`) 的容器 ID、启动时间、卷列表与数据库行数；随后在环境 B 执行 `up`/`build`/`test:int`/`acceptance`/`down` | 环境 A 与 `audit-*` 容器 ID、`StartedAt`、`RestartCount`、卷数据完全不变；若环境 B 脚本企图复用 `qiyegd` 项目名或卷名则门禁失败 | 对比操作前后 `DOCKER_CONTEXT=colima-qiyegd docker ps -a --format '{{.ID}} {{.Names}} {{.Status}}'` 与 `docker volume ls` diff |
| **P3-N2** | 宿主机端口不碰撞 | 在环境 A 持续占满 `13307/16379/7001/8088` 时启动环境 B | 若环境 B 未隔离/参数化宿主机端口，启动必报 `Bind for 127.0.0.1:xxxx failed: port is already allocated` 并退出非 0；隔离后环境 B 正常启动且仅在独立端口或容器内部网络暴露 | `DOCKER_CONTEXT=colima-qiyegd docker compose -p <envB> ... up -d`，校验退出码为 0 且环境 A 端口服务不受影响 |
| **P3-N3** | 容器内 `.env` 与 `dist` 隔离 | 未执行环境 B 专属 `bootstrap`/`install`/`build` 时尝试运行 `acceptance` 或 `up` | 脚本明确失败退出（`缺少 dist/main.js` 或环境变量缺失），绝不静默回退读取主仓库的 `dist` 或开发库 | 在干净环境 B worktree 直接触发检查，观察显式非 0 报错 |
| **P3-N4** | 跨栈故障注入不越界 | 在环境 B 执行 `redis-fault-test stop` 与 `crash-test` | 仅停止环境 B 的 Redis/Worker，环境 A 的 `qiyegd-redis-1` 与 `qiyegd-worker-10` 全程 `healthy` 且 `RestartCount` 为 0 | 故障注入期间同时轮询 `docker inspect qiyegd-redis-1 qiyegd-worker-10` 与 `/api/readyz` |

### 3.2 Phase 5（独立功能与韧性验证）失败反例清单

| 编号 | 领域 | 失败反例设计（输入 / 场景） | 当前盲区表现 | Phase 5 目标断言与验证方法 |
| --- | --- | --- | --- | --- |
| **P5-FE1** | 前端异步竞态 | 列表页（`my`/`approval`/`track`）第 1 次筛选请求挂起 2s 返回旧结果 A，期间切换筛选条件触发第 2 次请求 0.1s 返回新结果 B，2s 后释放请求 A | `DynamicTable` (`useTableMethods.ts`) 无 `requestSeq`/`AbortController`，旧结果 A 覆盖 B，且 `lastFilters` 与界面错位 | Playwright `page.route` 挂起首次 GET 请求；断言最终表格行与分页总数为 B、`lastFilters` 对应 B 筛选导出 |
| **P5-FE2** | 前端卸载后状态更新 | 挂起 `/api/res/tickets/meta` 与 `/api/res/tickets/:id` 后立即导航卸载页面（`track`/`my`/`approval`/`detail`/`WorkerStatusBadge`），随后释放延迟响应或返回 500 | `useTicketMeta`、`useMetaRecovery`、`WorkerStatusBadge` 卸载后仍写 ref/调 `emit`/调用 `focusFirst` | Vitest (`happy-dom`) 挂载组件 → 悬停 Promise → `app.unmount()` → resolve/reject Promise → 断言无 Vue warn、无 `emit`、无焦点抢占、支持 `AbortSignal.aborted` |
| **P5-FE3** | 前端生产构建运行态 | 使用真实生产构建产物（非 `vite dev`）部署静态服务 + `/api` 反代，执行登录、提交、详情轮询、CSV 导出与 404/权限拦截 | `.env.production` 指向外网且 base 为 `/vue3-antdv-admin/`，E2E 从未在 prod bundle 上跑过 | 启动 prod build 静态站（含正确 `/api` 代理与 base `/`），运行 `ticket-flow.spec.ts` 核心链路，断言零 console error、零请求外网演示站、零 404 静态资源 |
| **P5-BE1** | 后端并发刷单 / 限额防御 | 同一员工使用 50 个不同 `clientRequestId` 并发调用 `POST /api/res/tickets`（且针对写接口高频请求） | 无单人待审批配额/写限流保护，50 张全部创建成功 | 若引入配额/写限流契约：断言超出配额返回明确业务码（不写库、不发事件）或 429，库中待审批数不超过上限；并发后数据一致无部分写入 |
| **P5-BE2** | 后端边界输入畸形负载 | 发送：`durationDays: true` / `[1]` / `1.5`、`pageSize: "10abc"`、`submittedFrom: "2026-12-01"` 与 `submittedTo: "2026-11-01"` 反转、带 `+08:00`/`.000Z` 的日期参数、超长/空白 `purpose` | `true`/`[1]` 被转为 `1` 通过校验；`"10abc"` 被截断为 `10`；反转日期或非法 ISO 偏移可能静默空返或触发 MySQL 错误 | Jest 集成测试 + HTTP 验收测试：针对契约要求明确拒绝 400/422 或规范化，绝不允许返回 HTTP 500 |
| **P5-HP1** | HTTP Provider 超时取消与慢响应 | 本地起可控 HTTP Server：① 仅发 200 头后挂起 body 每 1s 发 1 空格持续 >6s（Slowloris）；② 响应延迟期间外部触发 `AbortController.abort()` | ① Axios socket 空闲 timeout 不触发，阻塞超过 `providerTimeoutMs`；② `ERR_CANCELED` 被误判为 `PROVIDER_UNAVAILABLE` | 使用真实本地 Node `http.createServer` 运行单测/集成反例：断言整体耗时不超过 `providerTimeoutMs + 余量`，且超时/取消准确归类并释放 socket |
| **P5-HP2** | HTTP Provider Malformed 响应 | 本地可控 HTTP Server 返回：① 200 + `<html>login</html>`；② 200 + 截断 JSON `{"instanceId":`；③ 200 + `{ "instanceId": "   ", "privateIp": "invalid" }`；④ 200 + `instanceId` 长度 200 字符；⑤ 422 + `{ "message": ["err1", "err2"] }` 或 `{ "error": { "message": { "nested": 1 } } }`; ⑥ 10MB 超大响应体 | ①③④ 可致空白值入库或 `ER_DATA_TOO_LONG` 500；⑤ 产出 `[object Object]`；⑥ 无内存上限保护 | 真实 HTTP Server 反例测试：断言①②③④均被判为 `PROVIDER_REJECTED`（不写库、不溢列），⑤ 错误文本安全可读不含 `[object Object]`，⑥ 在响应上限处拒绝 |
| **P5-CI1** | 生产模式启动与依赖门禁 | 以 `NODE_ENV=production` 启动 `api` + `worker`（关闭 `MOCK_CLOUD_ENABLED`、真实配置校验）；并对 `scripts/checks/lint-baseline.sh` 与 `audit-baseline.sh` 注入截断 JSON / 新增高危漏洞变异 | `api`/`worker` 仅以 `NODE_ENV=development` 启动验证过 | 在隔离进程/容器下实测 `NODE_ENV=production` 下（开启 mock 必拒退非 0；关闭 mock 正常就绪且 `/api/readyz` 200），并复核基线脚本变异拦截退出码为 1 |

---

## 4. 本阶段实际执行的只读核查命令与观测输出

1. **检查工作区基线 SHA、分支与状态，列举测试与源码目录**
   - 命令：`cd /Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration && git rev-parse HEAD && git branch --show-current && git status --short && find backend/src/modules/resource-ticket backend/test frontend/src/views/resource-ticket frontend/tests e2e/tests docs/validation docs/governance -maxdepth 4 2>/dev/null | sort`
   - 退出码：`0`
   - 观测输出摘要：HEAD 为 `95a8e4e752321e993395ba4c22b7e4b60fe2f119`，分支为 `feat/engineering-delivery`，仅 `?? docs/governance/`。
2. **检索计划 003 遗留未完成项（U15、AE12、deferred）与提交历史**
   - 命令：`cd /Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration && grep -rnE "U15|deferred|AE12" docs/ README.md CONTRIBUTING.md 2>/dev/null | head -n 60`
   - 退出码：`0`
   - 命令：`cd /Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration && git log --oneline -n 20 && ls -la docs/operations/ 2>/dev/null || echo "no docs/operations"`
   - 退出码：`0`
   - 观测输出摘要：最近提交为 `95a8e4e`（U14 补充），`docs/operations/` 不存在（输出 `no docs/operations`），确认 U15 未完成且 AE12 为 `deferred`。
3. **统计各层测试文件与用例数**
   - 命令：`cd /Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration && for f in backend/src/modules/resource-ticket/**/*.spec.ts backend/test/integration/*.int-spec.ts backend/test/acceptance/*.acc-spec.ts frontend/tests/*.test.ts e2e/tests/*.spec.ts; do printf "%4d  %s\n" "$(grep -cE '^\s*(it|test)(\.each)?\(' "$f" || true)" "$f"; done`
   - 退出码：`0`
   - 命令：`cd /Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration && find backend/src -name "*.spec.ts" | sort`
   - 退出码：`0`
   - 观测输出摘要：`resource-ticket` 单测 14 文件（全后端共 19 个 `.spec.ts`）、集成 11 文件、验收 7 文件、前端 6 文件、E2E 3 文件。
4. **验证 Colima/隔离环境当前只读状态与门禁脚本语法**
   - 命令：`cd /Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration && colima list && bash -n scripts/devenv.sh scripts/checks/be-lint.sh scripts/checks/fe-check.sh scripts/checks/lint-baseline.sh scripts/checks/audit-baseline.sh && echo "SYNTAX_OK"`
   - 退出码：`0`
   - 观测输出摘要：`qiyegd` profile 为 `Running`（aarch64, 4 CPUs, 6GiB, 40GiB）；所有检查脚本通过 `bash -n`（`SYNTAX_OK`）。
   - 命令：`DOCKER_CONTEXT=colima-qiyegd docker ps -a --format 'table {{.Names}}\t{{.Image}}\t{{.Status}}\t{{.Ports}}' && echo "---VOLUMES---" && DOCKER_CONTEXT=colima-qiyegd docker volume ls --format '{{.Name}}'`
   - 退出码：`0`
   - 观测输出摘要：观测到 `qiyegd-{mysql,redis,dev,api,worker,web}` 占用了 `13307/16379/7001/8088` 端口与 `qiyegd_*` 卷；`audit-qiyegd-20261129-{mysql,redis,dev}-1` 使用独立项目名且无宿主机端口映射并存运行。
   - 命令：`cd /Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration && ls -ld backend/dist backend/.env* frontend/dist frontend/.env* 2>/dev/null || true`
   - 退出码：`0`
   - 观测输出摘要：集成 worktree 尚无 `backend/dist`、`backend/.env.development`、`frontend/dist`、`frontend/.env.development.local`。
