# 企业资源申请与工单中台（MVP）

员工申请开发用云主机 → 本部门主管审批或驳回 → 后台任务调用**模拟云接口**开通 → 员工查看结果 → 审计员全程追踪。

本仓库基于两个开源项目（以 `git subtree --squash` 导入并固定版本，均为 MIT 许可）：

| 目录 | 上游 | 固定版本 |
| --- | --- | --- |
| `backend/` | [buqiyuan/nest-admin](https://github.com/buqiyuan/nest-admin) | `5b549e540d52d04f08d26ded192a455a8e4c058d` |
| `frontend/` | [buqiyuan/vue3-antdv-admin](https://github.com/buqiyuan/vue3-antdv-admin) | `6a112f4a47f8992192c1a4214519b525dae38e9a` |

技术栈沿用上游：NestJS 11 + Fastify + TypeORM + MySQL 8.4 + Redis 7.4 + bull 队列；Vue 3 + ant-design-vue 4 + Vite+。

> **范围说明**：只模拟一种资源（开发测试云主机）、一级审批、一个模拟开通接口；**不接真实云资源、不发布公网**。账号口令与密钥只用于本机开发。

## 能力概览

- **三级数据范围（服务端实施）**：员工看本人、主管看本部门、审计员与管理员看全部；覆盖列表、详情、修改类操作与 CSV 导出。越权一律返回 `2001 工单不存在或无权访问`，不泄露存在性。
- **状态分表持久化**：工单、审批记录、执行轮次、执行尝试、审计事件各自成表；所有状态迁移走“带 version 的条件更新 + 唯一约束”。
- **不重复开通**：提交按 `clientRequestId` 幂等；并发审批只有一次生效；开通任务以固定 jobId 去重，执行时抢占带唯一令牌的租约；模拟云接口按工单幂等键 `ticket-<id>` 只创建一台实例。
- **有限重试与可定位失败**：每轮自动尝试 3 次（指数退避 3s / 9s），失败原因（错误码 + 信息）落库并在时间线展示；开通失败后可手动重试，最多 3 轮。
- **Worker 重启恢复**：独立 worker 进程；崩溃中断的尝试被标记为“中断”，任务由 bull stalled 回收或对账器补投后继续；页面显示执行器在线状态。
- **前端四个页面**：我的申请（含申请表单弹窗）、审批队列、工单追踪（含导出与导出记录）、工单详情（执行轮次、尝试、事件时间线、自动刷新）。

架构与设计见 [`docs/architecture/resource-ticket-architecture.md`](docs/architecture/resource-ticket-architecture.md)，实际测试结果见 [`docs/validation/2026-11-27-resource-ticket-mvp-test-report.md`](docs/validation/2026-11-27-resource-ticket-mvp-test-report.md)。

## 环境准备

所有安装、构建、测试与服务运行都在**专用的 colima profile `qiyegd`**（独立 VM 与 Docker daemon，只挂载本项目目录）中进行；宿主机只需要：

- macOS + [colima](https://github.com/abiosoft/colima)（`brew install colima docker docker-compose`）
- Docker CLI 与 Compose 插件
- git、bash

**宿主机不需要安装 Node、pnpm、MySQL 或 Redis。** `scripts/devenv.sh` 通过 `DOCKER_CONTEXT=colima-qiyegd` 调用 compose，不执行 `docker context use`，不改动宿主机全局 Docker 上下文；所有端口只绑定 `127.0.0.1`。

## 一键启动

```bash
scripts/devenv.sh setup
```

`setup` 依次执行：启动 colima profile 与 mysql/redis/dev 容器 → 在容器内安装前后端依赖 → 生成被 gitignore 的 `backend/.env.development`（随机 JWT 密钥与模拟云令牌）和 `frontend/.env.development.local` → 构建后端 → 执行迁移并写入演示部门与账号 → 设置 git 钩子 → 启动 api、worker、web。首次运行需要下载镜像与依赖，耗时取决于网络。

完成后访问：

| 地址 | 说明 |
| --- | --- |
| http://127.0.0.1:8088 | 前端（vite dev server） |
| http://127.0.0.1:7001/api | 后端 API |
| http://127.0.0.1:7001/api-docs | Swagger |

生成一组状态各异的演示工单（待审批、已撤回、已驳回、已开通、开通失败）：

```bash
scripts/devenv.sh demo --reset   # --reset 先清空工单数据，只允许 development / test
```

## 演示账号

演示账号由 `pnpm seed:demo` 写入（不进迁移链；只在 `NODE_ENV` 为 development 或 test 时执行，其他取值一律拒绝），密码均为 **`Qy123456`**：

| 账号 | 姓名 | 部门 | 角色 | 可见菜单 |
| --- | --- | --- | --- | --- |
| `a_emp1` | 张三 | 研发一部（A） | 员工 | 我的申请、工单详情 |
| `a_emp2` | 李四 | 研发一部（A） | 员工 | 我的申请、工单详情 |
| `a_mgr` | 王经理 | 研发一部（A） | 员工 + 部门主管 | 另有审批队列、工单追踪（本部门） |
| `b_emp1` | 赵六 | 研发二部（B） | 员工 | 我的申请、工单详情 |
| `b_mgr` | 钱经理 | 研发二部（B） | 员工 + 部门主管 | 另有审批队列、工单追踪（本部门） |
| `auditor` | 孙审计 | 资源中台演示 | 审计员 | 工单追踪（全部）、导出记录、工单详情 |

上游管理员账号 `admin / a123456` 仍可用：数据范围为“全部”，可以重试开通失败的工单，但不能提交或审批工单（不属于员工或部门主管角色）。

### 切换模拟云模式

以 `admin` 登录 →“系统管理 → 参数配置”，修改键 `res_mock_cloud_mode` 的值（复用上游参数配置功能）：

| 值 | 行为 |
| --- | --- |
| `success` | 立即创建实例（默认） |
| `fail` | 返回 HTTP 503，用于演示失败、自动重试与手动重试 |
| `timeout` | 6.5 秒后才创建实例，而调用方 5 秒超时；下一次尝试以同一幂等键拿到同一实例 |
| `flaky` | 同一个工单的前 2 次请求失败，第 3 次成功 |

同一工单的实例一旦创建，后续请求无论模式如何都直接返回该实例。

## 常用命令

| 命令 | 说明 |
| --- | --- |
| `scripts/devenv.sh up` / `down` / `ps` / `logs [服务]` | 启停与查看服务 |
| `scripts/devenv.sh exec "<命令>"` | 在 dev 容器内执行命令（工作目录 `/workspace`） |
| `scripts/devenv.sh build` | 构建后端并重启正在运行的 api 与 worker |
| `scripts/devenv.sh migrate` | 执行迁移并写入演示部门与账号 |
| `scripts/devenv.sh demo [--reset]` | 用真实 API 生成演示工单 |
| `scripts/devenv.sh help` | 全部子命令 |

## 测试

| 命令 | 内容 | 依赖 |
| --- | --- | --- |
| `scripts/devenv.sh test` | 后端单元测试（领域规则纯函数等） | dev 容器 |
| `scripts/devenv.sh test:int` | 后端集成测试：真实 MySQL（库 `qiyegd_test`）与 Redis 独立库，覆盖并发、幂等、租约、对账、模拟云 | mysql、redis |
| `scripts/devenv.sh acceptance` | API 验收：对运行中的 api + worker + 模拟云发真实 HTTP（越权矩阵、幂等与并发、失败重试、重复投递、全链路） | 完整栈 |
| `scripts/devenv.sh crash-test [--with-browser]` | 对 worker 执行 `kill -9` 的崩溃恢复（AE8）与投递丢失（AE9）编排；`--with-browser` 同时运行浏览器观察用例 | 完整栈 |
| `scripts/devenv.sh redis-fault-test [stop\|pause\|acl\|all\|reset]` | Redis 停机、挂起、撤销脚本权限三种故障注入（默认 `all`），断言最终收敛且每张工单只有一台实例，退出前自动复位；`reset` 用于脚本被强杀后的手动复位。会影响同一 Redis 上的集成测试，须与 `test:int`、`acceptance`、`crash-test` 串行 | 完整栈 |
| `scripts/devenv.sh e2e [参数]` | Playwright 浏览器 E2E（官方镜像 `mcr.microsoft.com/playwright:v1.65.1-noble`），参数透传给 `playwright test`。不带 `--project` 时只跑 Chromium，截图保存到 `docs/validation/2026-11-27-e2e/`；`--project=firefox` 或 `--project=webkit` 时截图改写到未入库的 `e2e/test-results/evidence-<引擎>/` | 完整栈 |
| `scripts/devenv.sh e2e:cross` | 依次在 Chromium、Firefox、WebKit 上串行运行同一组 E2E，任一引擎失败即整体失败。三个引擎共享模拟云模式等全局状态，不能并行 | 完整栈 |
| `scripts/devenv.sh fe:check` | 前端类型检查 + 本次改动文件 lint + 单测 + 构建 | dev 容器 |

验收、崩溃恢复与 E2E 会在开发库中新建工单，演示前可执行 `scripts/devenv.sh demo --reset` 清理。模拟云模式是全局状态，这三类测试只能串行运行。

## 主要配置项

在 `backend/.env.development` 中覆盖（缺省值见括号）：

| 变量 | 说明 |
| --- | --- |
| `RES_TICKET_MAX_ROUNDS`（3） | 每张工单最多执行轮次（首轮 + 手动重试） |
| `RES_PROVISION_ATTEMPTS`（3）/ `RES_PROVISION_BACKOFF_MS`（3000） | 每轮自动尝试次数与指数退避基数 |
| `RES_PROVIDER_TIMEOUT_MS`（5000）/ `RES_PROVISION_LEASE_MS`（7000） | 调用模拟云的超时、执行租约时长 |
| `RES_QUEUE_LOCK_MS`（15000）/ `RES_QUEUE_STALLED_INTERVAL_MS`（5000） | bull 锁时长与 stalled 检查间隔 |
| `RES_RECONCILE_INTERVAL_MS`（15000）/ `RES_RECONCILE_MIN_AGE_MS`（20000） | 对账扫描间隔与最小年龄 |
| `RES_REDIS_OP_TIMEOUT_MS`（3000） | 入队与对账补投等待 Redis 的上限：超时即放弃等待（入队按失败处理并由对账补投，对账结束本次扫描并回滚），底层命令不被取消；必须小于执行租约，否则拒绝启动 |
| `RES_EXPORT_MAX_ROWS`（5000） | 单次导出行数上限（超出返回 2009） |
| `MOCK_CLOUD_ENABLED`（false）/ `MOCK_CLOUD_TOKEN` / `MOCK_CLOUD_BASE_URL` | 模拟云开关、内部令牌（开启时至少 32 位，否则拒绝启动）、worker 调用地址。`NODE_ENV=production`（去空白、不分大小写）时开启模拟云，api 与 worker 都拒绝启动，且没有覆盖开关。这只是误配保护：本 MVP 不支持生产运行，worker 只有调用模拟云的实现，关闭开关也没有可用的生产开通配置。`NODE_ENV` 未设置或取 `prod`、`staging` 等别名时不受保护 |
| `THROTTLE_LIMIT`（20）/ `THROTTLE_TTL_MS`（60000） | 全局限流阈值（隔离环境设为 600）。工单接口单独放宽为 `max(300, THROTTLE_LIMIT)` 次 / 60 秒（按 IP 计，含前端轮询），模拟云接口跳过限流 |

api 与 worker 启动时校验时间参数不变量（调用超时 < 租约 < lockDuration/2；对账最小年龄 > lockDuration 等），不满足时拒绝启动。

## 已知限制与常见问题

- **只是本地 MVP**：没有真实云资源、没有生产部署配置；演示账号口令公开，环境密钥只适用于本机。
- **未做性能与容量测试**：测试报告中的耗时只是单次功能测试的观测值，不代表吞吐或容量。
- **新增前端页面后需重启 web**：在 colima virtiofs 挂载下，新建目录不会触发 vite 文件监听，`import.meta.glob` 结果不会更新；执行 `DOCKER_CONTEXT=colima-qiyegd docker compose restart web` 即可。
- **上游前端 lint 基线不为零**：`pnpm lint` 在未改动的上游文件上报告 62 个错误、26 个警告；本次新增与修改的前端文件 lint 为 0（`fe:check` 只检查这些文件）。
- **上游数据库差异**：上游实体与初始化 SQL 存在一处既有差异（`sys_dict_item` 外键），`schema:log` 可见；本项目未为其补迁移，新增表与实体完全一致。
- 前端单测运行时，上游 tinymce 资源插件会在终端输出 `EEXIST`/`ENOENT` 噪声，不影响测试结果与退出码。
