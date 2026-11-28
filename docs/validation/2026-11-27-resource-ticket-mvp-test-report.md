# 资源工单 MVP 测试报告（2026-11-27）

本报告只记录实际运行过的命令和实际结果。未通过项、偏差和收尾阶段发现的问题单独列出，没有把它们改写成通过。所有耗时都是单次观测值，不构成性能结论。

## 1. 运行对象与环境

- **被测版本**：分支 `feat/resource-ticket-mvp`，提交 `6c484dc`（`6c484dcb9b4e114f0f37817320890f3b25d8afdc`）。证据轮运行编号为 `sw-20261127-evidence2`。本报告、日志与截图在其后的文档提交中入库，不改动代码。
- **底座**：`buqiyuan/nest-admin@5b549e5`、`buqiyuan/vue3-antdv-admin@6a112f4`（上游导入提交 `2d1d4b6`）。
- **隔离环境**：colima profile `qiyegd`（通过 `DOCKER_CONTEXT=colima-qiyegd` 调用，不切换宿主机全局 Docker 上下文）。使用的镜像如下：
  - `mysql:8.4.13`
  - `redis:7.4.12-alpine`
  - `qiyegd/devenv:node22.22.2-pnpm10.34.9`（dev、api、worker、web）
  - `mcr.microsoft.com/playwright:v1.65.1-noble`（E2E）

  容器时区为 Asia/Shanghai。下文表格中的时间取自宿主机本地时间（UTC−08:00）。宿主机只执行 git 与 `scripts/devenv.sh`，后者经 docker compose 进入容器；没有在宿主机安装或运行 Node、pnpm、MySQL、Redis。
- **证据性质**：所有命令都由执行者在隔离环境中实际运行，结果由执行者转录（transcribed），并绑定上述提交（source-bound）。没有外部提供方的执行回执。
- **原始输出**：位于 [`docs/validation/2026-11-27-logs/`](2026-11-27-logs/)，已去除终端颜色码。经检查，输出中没有需要脱敏的密钥类内容。演示口令 `Qy123456` 是公开的本地演示口令。
- **截图证据**：位于 [`docs/validation/2026-11-27-e2e/`](2026-11-27-e2e/)，由本证据轮重新生成。

## 2. 干净复现（从空卷按 README 启动）

在提交 `756708e` 上执行：
1. 停止并删除全部容器。
2. 删除数据卷（MySQL、Redis）和全部依赖卷（后端、前端、前端子包、E2E 的 `node_modules`）。
3. 删除生成的 `backend/.env.development`、`frontend/.env.development.local` 和各个 `dist` 目录。
4. 执行 README 中的 `scripts/devenv.sh setup`。

pnpm 下载缓存卷和 spec-first 运行时卷保留未删。下载缓存只缩短下载时间，不改变“从空依赖目录安装”这一验证。

**结果**：退出码 0，用时 60 秒（镜像与下载缓存处于热状态）。`setup` 依次完成以下步骤：
- 安装依赖；
- 生成两个 env 文件（随机 JWT 密钥与模拟云令牌）；
- 构建后端；
- 执行 4 个迁移，其中 2 个为本次新增；
- 写入演示部门与账号；
- 设置 git 钩子；
- 启动 api、worker、web。

日志见 [`clean-reproduction.log`](2026-11-27-logs/clean-reproduction.log)（省略了迁移执行时逐条回显的上游初始化 SQL）。

其后的提交只改动后端队列投递、测试与文档，不涉及安装、构建或启动流程。

**观察**：安装后端依赖时，可选原生模块 `msgpackr-extract` 编译失败（node-gyp 报错）。pnpm 把它当作可选依赖继续安装，运行时回退为纯 JS 实现。后续全部检查中没有发现它对功能的影响。

## 3. 检查结果（证据轮 `sw-20261127-evidence2`，按执行顺序）

`R` 指 `scripts/devenv.sh`。“后端 exec”和“前端 exec”分别指 `R exec "cd /workspace/backend && …"` 与 `R exec "cd /workspace/frontend && …"`。完整命令和时间见 [`times.tsv`](2026-11-27-logs/times.tsv) 与对应日志。

本轮开始前，开发库与 Redis 中保留着此前各轮留下的工单与 bull 任务。第 5 项迁移往返会重建工单表、让执行轮次 ID 从 1 重新开始，因此本轮同时复现了第 4 节所述的“执行轮次 ID 复用”场景。

| # | 检查 | 命令 | 时间 | 退出码 | 结果 | 关键输出 |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | 后端构建 | 后端 exec `pnpm build` | 05:20:41–05:20:49 | 0 | 通过 | `nest build` 成功；随后重启 api、worker，使其运行本提交的产物 |
| 2 | 后端全量 lint | 后端 exec `pnpm lint` | 05:20:56–05:21:03 | **1** | **未通过（上游基线）** | 17 个错误全部位于 12 个本次未改动的上游文件，见第 7 节 |
| 3 | 后端单元测试 | `R test` | 05:21:03–05:21:07 | 0 | 通过 | 11 个套件、134 个用例，含上游原有 5 个规格 |
| 4 | 后端限定范围 lint | `bash docs/validation/2026-11-27-logs/be-lint-scoped.sh` | 05:21:07–05:21:10 | 0 | 通过 | 本次新增或修改的 87 个后端源文件：0 个错误、0 个警告（`--max-warnings=0`） |
| 5 | 迁移往返与结构比对 | 后端 exec `pnpm migration:revert && pnpm migration:revert && pnpm migration:run && pnpm typeorm schema:log`（期间暂停 api、worker） | 05:21:11–05:21:14 | 0 | 通过 | 种子迁移与建表迁移依次回滚后重新执行成功；`schema:log` 只输出 1 条上游 `sys_dict_item` 外键差异，本次新增的表没有差异 |
| 6 | 演示数据写入 | `R seed` | 05:21:14–05:21:15 | 0 | 通过 | 回滚种子迁移会删除演示账号的角色绑定，此处重新写入 |
| 7 | 后端集成测试 | `R test:int` | 05:21:22–05:21:50 | 0 | 通过 | 8 个套件、90 个用例，运行在真实 MySQL（`qiyegd_test`）与 Redis 独立库上 |
| 8 | API 验收 | `R acceptance` | 05:21:50–05:23:02 | 0 | 通过 | 5 个套件、10 个用例。本轮 api 记录了 21 次“执行轮次 ID 复用，移除已结束旧任务后重新投递”的告警，见[日志](2026-11-27-logs/api-stale-job-warnings.log) |
| 9 | 崩溃恢复 | `R crash-test` | 05:23:02–05:24:16 | 0 | 通过 | AE8：`kill -9` 后恢复耗时 6200ms；AE9：投递丢失后由对账器补投并开通 |
| 10 | 崩溃恢复（带浏览器观察） | `R crash-test --with-browser` | 05:24:16–05:25:37 | 0 | 通过 | AE8 恢复耗时 6316ms；浏览器观察用例 1/1 通过 |
| 11 | 前端类型检查 | 前端 exec `pnpm typecheck` | 05:25:37–05:25:58 | 0 | 通过 | vue-tsc 无错误 |
| 12 | 前端全量 lint | 前端 exec `pnpm lint` | 05:25:58–05:26:01 | **1** | **未通过（上游基线）** | 62 个错误、26 个警告，全部位于本次未改动的上游文件，见第 7 节 |
| 13 | 前端限定范围 lint | 前端 exec `pnpm exec vp lint src/api/resource-ticket src/views/resource-ticket src/permission/permCode.ts tests/resource-ticket.test.ts tests/resource-ticket-meta.test.ts` | 05:26:01–05:26:02 | 0 | 通过 | 0 个警告、0 个错误 |
| 14 | 前端单元测试 | 前端 exec `pnpm exec vp test run` | 05:26:02–05:26:06 | 0 | 通过 | 6 个文件、27 个用例，含上游原有 4 个测试文件 |
| 15 | 前端生产构建 | 前端 exec `pnpm build` | 05:26:06–05:26:12 | 0 | 通过 | 构建成功 |
| 16 | E2E 类型检查 | `env DOCKER_CONTEXT=colima-qiyegd docker compose --profile e2e run --rm -T e2e npx tsc --noEmit -p tsconfig.json` | 05:26:12–05:26:15 | 0 | 通过 | 无错误 |
| 17 | 浏览器 E2E | `R e2e` | 05:26:15–05:28:06 | 0 | 通过 | Chromium 8/8，总耗时 1.8 分钟 |
| 18 | 演示流程 | `R demo --reset` | 05:28:06–05:28:21 | 0 | 通过 | 清空工单数据后，经真实 API 生成 5 张演示工单，分别处于待审批、已撤回、已驳回、已开通、开通失败状态 |

各套件明细：

- **后端单元测试**：本次新增 6 个规格：
  - `allowed-actions.spec.ts`
  - `ticket-state-machine.spec.ts`
  - `ticket-scope.spec.ts`
  - `retry-policy.spec.ts`
  - `csv.spec.ts`
  - `request-hash.spec.ts`

  上游原有 5 个规格：
  - `task.util.spec.ts`
  - `env.spec.ts`
  - `demo-admin.util.spec.ts`
  - `security.config.spec.ts`
  - `user.service.spec.ts`

  修改 `app.module.ts`、`shared.module.ts` 和错误码之后，上游规格仍全部通过。
- **后端集成测试**：
  - `ticket-scope`
  - `ticket-command`
  - `ticket-export`
  - `provision-queue`（含执行轮次 ID 复用、存活任务去重两个新用例）
  - `mock-cloud`
  - `provision-processor`
  - `provision-reconciler`
  - `migrations`
- **API 验收**：
  - `cross-dept`
  - `idempotency`
  - `failure-retry`
  - `duplicate-delivery`
  - `full-flow`
- **浏览器 E2E**（`ticket-flow.spec.ts`）：
  - AE13 全链路
  - AE8 刷新一致性
  - 主管导出 CSV
  - AE1 越权页面
  - AE6 失败与重试
  - 重复点击提交
  - 页面元数据加载失败后可重试
  - 详情页并发刷新不回显旧状态

  另有 `worker-restart.spec.ts` 1 个观察用例，在第 10 项中运行。

## 4. 收尾阶段发现并修复的问题：执行轮次 ID 复用

**经过**：
1. **第一轮证据运行**（`sw-20261127-evidence`，提交 `a7733ab`）：结果与第 3 节一致，除两项全量 lint 外全部通过。当时迁移往返发生在任何工单创建之前，Redis 中没有旧任务。
2. **第一次收尾复核**（`sw-20261127-final`，提交 `48929b3`）：API 验收 **5/10 失败**。失败的用例是 AE1、AE4、AE6、AE7 与全链路，新工单长时间停在“开通中”，超过用例的等待时间（30–45 秒）。该次复核在验收失败后中止，日志见 [`closeout-attempt-1/`](2026-11-27-logs/closeout-attempt-1/)。

**根因**（已用数据取证）：
- 迁移往返重建了工单表，执行轮次自增 ID 从 1 重新开始。
- Redis 仍保留着前一轮留下、jobId 相同（`exec-<执行轮次 id>`）的已结束任务（保留策略：已完成 200 个、已失败 500 个）。
- bull 对已存在的 jobId 直接返回旧任务，不再投递，新轮次只能等对账器在 20 秒最小年龄后补投。
- 数据库中的补投事件显示，该次复核新建的每个执行轮次都由对账器补投，补投时记录的旧任务状态为 `completed` 或 `failed`。
- 系统最终收敛，没有重复开通，也没有丢单，但每个轮次多等 20–60 秒。

生产中，数据库被重建或恢复到较早时间点、而 Redis 保留历史任务时，会出现同样的情况。

**修复**：
- `a16074a`：`ProvisionQueueService.enqueue` 在投递前检查同 jobId 的任务。若它已结束（`completed`/`failed`），先移除再投递，并记告警日志；等待、执行或延迟中的任务仍按固定 jobId 去重。集成测试复现了 `completed` 与 `failed` 两种旧任务，变异验证中去掉移除逻辑后用例失败。
- `6c484dc`：补充存活任务（`active`、`delayed`）在重复投递时保持原样的回归用例，变异验证中把它们误列为已结束状态后用例失败。

**复审**：对首次评审之后的全部增量做了一次 `spec-code-review`（运行编号 `cr-20261127-a16074a`）。10 个评审者全部完成，0 条可执行发现，结论 Ready to merge。补充上述回归用例的建议即来自这次复审。

**现场验证**：本证据轮在保留旧任务的 Redis 上重做迁移往返，第 8 项验收期间 api 记录了 21 次复用告警，10 个验收用例全部通过。

## 5. 用户验收条目对照

| 验收条目 | 结果 | 证据 |
| --- | --- | --- |
| A 部门主管无法通过界面或接口操作 B 部门工单 | 满足 | 接口：验收 `cross-dept`（AE1：A 主管对 B 工单的 8 个入口全部被拒或不含；同样请求由 B 主管发出则成功）。服务：集成 `ticket-command`（5 个命令全部返回 2001，携带过期版本号或轮次时也只返回 2001）与 `ticket-scope`（列表、详情、导出、审批队列均按范围收敛；无部门的主管失败关闭）。界面：E2E AE1（审批队列与追踪页看不到 B 工单，直接访问详情显示“工单不存在或无权访问”），截图 `ae1-01` |
| 重复提交或重复审批只产生一次有效执行 | 满足 | 验收 AE2：同一幂等键并发提交 20 次，只生成 1 张工单、1 条提交事件。AE3：并发同意 10 次、夹杂 2 次驳回，只有 1 次生效，执行轮次与 job 至多 1 个，最终只开通 1 台。AE5：重复投递（同 jobId 与不同 jobId）不新增尝试与实例。AE7：并发重试 5 次只产生 1 个新轮次。集成：编辑与同意并发时只有一方生效；存活任务的重复投递保持去重。E2E：表单重复快速点击“提交”只生成 1 张工单 |
| 失败后能定位原因、重试并看到结果 | 满足 | 验收 AE6：第 1 轮 3 次尝试均失败，原因可见；切换为 success 后申请人重试，第 2 轮成功，时间线展示两轮。AE7：第 3 轮失败后重试入口消失，接口返回 2006。E2E AE6：详情页显示失败原因与“重试开通”，重试后“已开通”，截图 `ae6-01`、`ae6-02` |
| worker 重启、浏览器刷新后状态正确 | 满足 | 崩溃恢复 AE8：开通进行中 `kill -9` worker，重启后原尝试记为“中断”，新尝试成功，模拟云只有 1 台实例，恢复耗时 6200ms 与 6316ms（两次单次观测）。AE9：删除 bull 任务模拟投递丢失后，对账器补投并开通。浏览器观察：执行器徽标先离线后在线，刷新后与接口一致，截图 `ae8-03` 至 `ae8-05`。E2E AE8：开通进行中及终态后刷新详情页，状态与时间线都与接口一致，截图 `ae8-01`、`ae8-02` |
| 全链路可运行 | 满足 | 验收 `full-flow`：员工提交 → 主管同意 → worker 开通 → 员工看到实例 → 审计员追踪。E2E AE13，截图 `ae13-01` 至 `ae13-03`。演示流程生成 5 种状态的工单。第 2 节从空卷一键启动成功 |

## 6. 证明意图对照（计划 Verification Contract 中的 AE1–AE13）

| 验收示例 | 证据（本证据轮实际运行） | 结果 |
| --- | --- | --- |
| AE1 跨部门越权 | 集成 `ticket-command`、`ticket-scope`、`ticket-export`；验收 `cross-dept`；E2E AE1 | 通过 |
| AE2 重复提交 | 集成 `ticket-command`；验收 `idempotency` | 通过 |
| AE3 并发审批 | 集成 `ticket-command`；验收 `idempotency` | 通过 |
| AE4 过期版本 | 集成 `ticket-command`（同意、撤回、编辑）；验收 `idempotency` | 通过 |
| AE5 重复消息 | 集成 `provision-processor`、`provision-queue`；验收 `duplicate-delivery` | 通过 |
| AE6 失败与重试 | 集成 `provision-processor`；验收 `failure-retry`；E2E AE6 | 通过 |
| AE7 重试并发与上限 | 集成 `ticket-command`；验收 `failure-retry` | 通过 |
| AE8 worker 崩溃恢复 | `crash-test`（含 `/meta` 离线与恢复断言）；`crash-test --with-browser`；E2E AE8 刷新 | 通过 |
| AE9 投递丢失 | 集成 `provision-reconciler`；`crash-test` AE9 | 通过 |
| AE10 超时即结果未知 | 集成 `mock-cloud`（客户端 5 秒放弃，6.5 秒后实例存在，同键立即返回同一实例）；集成 `provision-processor`（第 1 次记 PROVIDER_TIMEOUT，第 2 次拿到同一实例） | 通过 |
| AE11 禁止自审 | 集成 `ticket-scope`、`ticket-command`；验收 `idempotency` | 通过 |
| AE12 审计只读 | 集成 `ticket-command`、`ticket-export`；验收 `cross-dept` | 通过 |
| AE13 全链路 | 验收 `full-flow`；E2E AE13 | 通过 |

13 条 required 证明意图都有本证据轮实际运行的通过结果，没有缺失或未运行的条目。

## 7. 未通过项与偏差（如实记录）

- **后端全量 lint（`pnpm lint`）退出码 1**。17 个错误全部位于以下 12 个上游文件。用 `git diff 2d1d4b6 HEAD` 核对，本次没有改动其中任何一个：
  - `scripts/resetScheduler.ts`
  - `src/common/decorators/http.decorator.ts`
  - `src/common/model/response.model.ts`
  - `src/modules/system/log/services/login-log.service.ts`
  - `src/modules/system/task/task.dto.ts`
  - `src/shared/database/typeorm-logger.ts`
  - `src/shared/helper/helper.module.ts`
  - `src/shared/mailer/mailer.module.ts`
  - `src/shared/mailer/mailer.service.ts`
  - `src/shared/redis/subpub.service.ts`
  - `src/utils/ip.util.ts`
  - `src/utils/tool.util.ts`

  错误类型为缩进、分号、导入排序等格式规则。计划对这条命令期望的证据是“新增文件无 ESLint 错误”，已由第 4 项（87 个文件，0 错误、0 警告）满足。
- **前端全量 lint（`pnpm lint`）退出码 1**。共 62 个错误、26 个警告，全部位于未改动的上游文件，例如 `types/global.d.ts`、`src/utils/Export2Excel.ts`、`src/store/modules/tabsView.ts`。本次新增或修改的 `resource-ticket` 与 `permCode` 文件出现次数为 0。计划对前端这一组命令期望“退出码 0”，**这一条未达到**：原因是上游基线，本次没有修复上游文件。限定范围的 lint（第 13 项）为 0。
- 因此，计划 Definition of Done 中“Verification Contract 中所有命令运行通过”这句话，就字面而言**未满足**两条全量 lint 命令；其余命令都实际运行并通过。
- 第一次收尾复核中，API 验收失败 5 个用例。根因、修复与复测见第 4 节。
- **非致命噪声**：
  - 安装时 `msgpackr-extract` 编译失败（见第 2 节）。
  - 前端单测运行时，上游 tinymce 资源插件在复制文件时打印 ENOENT。
  - 上游 `table-action-icons.test.ts` 在 happy-dom 中打印 `iconfont.js` 加载与 AbortError 信息。

  以上都没有影响退出码与用例结果。

## 8. 观测值（单次观测，不代表典型值或上限）

- **崩溃恢复耗时**：口径是从 worker 容器启动到观察到“已开通”，轮询间隔 500ms。
  - 本证据轮：6200ms（第 9 项）与 6316ms（第 10 项）。
  - 第一轮证据运行：5907ms 与 5931ms。
- **投递丢失补投**：worker 启动后，在验证阶段开始的 534ms（第 9 项）与 537ms（第 10 项）内观察到已开通。
- **耗时**：从空卷执行 `setup` 用时 60 秒（缓存为热状态）；API 验收 72 秒；浏览器 E2E 1.8 分钟。

## 9. 本轮之前的评审与修复

- **首次代码评审**（`cr-20261127-c2a3b23`，14 个评审角色加 4 个独立验证者）：确认 3 条、驳回 1 条。修复在 `756708e` 中，并附带测试：
  - 编辑路径的冲突与并发用例；
  - 页面元数据加载失败后可重试；
  - 详情页并发刷新竞态。变异验证表明，去掉保护后 E2E 回显“待审批”。

  被驳回的一条是“只绑定主管角色的账号缺少提交与重试权限”：经核实，计划设计主管同时绑定员工角色，已记入已知限制。
- **计划复核**（4.5，spec-doc-review，只读）：
  - 第 1 轮：1 条 P1（命令流程未写明范围与资格判定先于条件更新）与 3 条 P2。实现本身已按正确顺序执行。
  - 计划文字按已实现行为对齐，并补充测试，见 `a7733ab`：范围外请求携带过期版本号仍返回 2001；无部门的主管失败关闭，变异验证中去掉本人过滤后用例失败。
  - 第 2 轮：没有 P0/P1；1 条 P2（权限矩阵注脚的错误码措辞）留给计划所有者修订。准确的判定顺序已写入架构说明第 6 节。
- **增量复审**（`cr-20261127-a16074a`）：见第 4 节。

## 10. 盲区与已知限制

- **单元测试**证明不了数据库并发、唯一约束与事务回滚。**集成测试**证明不了 HTTP 守卫链、限流与真实进程崩溃。**API 验收**证明不了页面按钮与浏览器状态。上述盲区由更高层的测试部分覆盖。
- **崩溃恢复**只验证单副本 worker，多副本下的竞争与时延没有验证。
- 没有做 Redis 故障注入：Redis 停机或挂起时的入队失败路径、对账器持锁时长、`/meta` 行为都没有实测。
- **浏览器 E2E** 只覆盖 Chromium 桌面视口。
- 没有任何吞吐、并发容量或性能结论。
- **模拟云**运行在 api 进程内，与真实云厂商的网络和失败形态不同。
- 计划、实现与评审由同一模型族完成，存在共因性局限。主要依靠实际运行的测试作为证据。

其中多副本、Redis 故障注入与非 Chromium 浏览器三项，后续已在加固计划中实测，结果见 [加固测试报告](2026-11-27-resource-ticket-hardening-test-report.md)。

## 11. 收尾复核说明

提交本报告后，收尾阶段会在包含本报告的最终提交上，把同一组检查再运行一次。这一轮的截图写到被忽略的运行目录，以保持工作区不变。其结果记录在 spec-first 运行记录中（`.spec-first/workflows/spec-work/`，不入库），并在交付说明中报告。本文件只记录上面的证据轮与第 4 节的问题处理过程。
