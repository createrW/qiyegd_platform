<h1 align="center">企业资源申请与工单中台</h1>

<p align="center">
  员工申请开发用云主机 → 部门主管审批 → 后台异步开通 → 结果可查 → 审计可追溯<br/>
  本地可运行的 MVP，重点在<b>事务一致性、服务端权限与异步任务可靠性</b>（NestJS + Vue 3 全栈）
</p>

<p align="center">
  <img alt="NestJS 11" src="https://img.shields.io/badge/NestJS-11-E0234E?logo=nestjs&logoColor=white">
  <img alt="Fastify" src="https://img.shields.io/badge/Fastify-000000?logo=fastify&logoColor=white">
  <img alt="TypeORM 0.3" src="https://img.shields.io/badge/TypeORM-0.3-FE0803?logo=typeorm&logoColor=white">
  <img alt="MySQL 8.4" src="https://img.shields.io/badge/MySQL-8.4-4479A1?logo=mysql&logoColor=white">
  <img alt="Redis 7.4" src="https://img.shields.io/badge/Redis-7.4-FF4438?logo=redis&logoColor=white">
  <img alt="Bull 4.16" src="https://img.shields.io/badge/Bull-4.16-D22128">
  <br/>
  <img alt="Vue 3.5" src="https://img.shields.io/badge/Vue-3.5-4FC08D?logo=vuedotjs&logoColor=white">
  <img alt="Ant Design Vue 4.2" src="https://img.shields.io/badge/Ant%20Design%20Vue-4.2-0170FE?logo=antdesign&logoColor=white">
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white">
  <img alt="Playwright 1.65" src="https://img.shields.io/badge/Playwright-1.65-2EAD33?logo=playwright&logoColor=white">
</p>

<p align="center">
  <a href="#工程要点">工程要点</a> ·
  <a href="#界面">界面</a> ·
  <a href="#架构">架构</a> ·
  <a href="#状态机">状态机</a> ·
  <a href="#开通执行与恢复">开通执行与恢复</a> ·
  <a href="#测试与证据">测试与证据</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#边界与已知限制">边界与已知限制</a>
</p>

<p align="center">
  <img src="docs/assets/readme/detail-provisioned.png" alt="工单详情：状态、申请信息、实例信息、审批记录、执行轮次与尝试" width="94%">
</p>

## 项目概览

一张工单要经过提交、审批、异步开通三个阶段，每个阶段都可能被重复触发、并发操作或中途打断。这个项目关心的是：在这些情况下，**一张工单最多只开通一次，状态始终可解释，出了问题能定位、能恢复**。其中“最多只开通一次”的前提是开通接口支持幂等键，本仓库用模拟云实现并验证了这一点。

```mermaid
flowchart LR
  A(["员工提交申请"]) --> B{"部门主管审批"}
  B -. "申请人撤回" .-> W(["已撤回"])
  B -- "驳回" --> R(["已驳回"])
  B -- "同意" --> Q[["开通任务入队"]]
  Q --> X["worker 调用开通接口"]
  X -- "成功" --> P(["已开通：实例 ID 与内网 IP"])
  X -- "失败：每轮最多尝试 3 次" --> F(["开通失败：原因可查"])
  F -- "手动重试：总轮次上限 3" --> Q
  P & F & R & W --> T[("审计事件时间线")]
```

> **范围**：只做一种资源（开发测试云主机）与一级审批，不接真实云资源，没有生产部署配置。
>
> **术语**：**开通接口**指 worker 调用的“创建实例”接口，本仓库由进程内的**模拟云**模块实现；**worker** 是独立的执行进程，界面上显示为“执行器”。

## 工程要点

下面每一条都有对应的自动化测试或实验脚本，结果见[测试与证据](#测试与证据)。

| 关注的问题 | 做法 | 如何验证 |
| --- | --- | --- |
| **越权访问** | 数据范围（本人 / 本部门 / 全部）由服务端从数据库解析角色与部门：列表与导出在 SQL 层按范围过滤，详情与各项写操作先取工单再按同一规则判定。范围外与不存在统一返回 `2001`，不泄露存在性；判定顺序是范围、身份、状态、轮次 | API 验收的越权矩阵：A 部门主管对 B 部门工单的读、审批、重试、导出；E2E 直接访问他部门工单详情 |
| **重复提交** | `(申请人, clientRequestId)` 唯一键，加规范化载荷的 SHA-256：同键同内容返回首单，同键不同内容返回 `2007` | 集成测试：并发 20 次提交只生成 1 张工单与 1 条提交事件；API 验收经真实 HTTP 复验同一场景 |
| **并发审批** | 所有状态迁移都是带条件的单条 `UPDATE`，影响 0 行即按当前状态解释冲突：用户操作以状态加 `version` 为条件（重试以当前轮次为条件），worker 与对账器的回写以“仍处于本轮开通中”为条件。审批记录按工单唯一 | 集成测试：两名主管并发 10 次同意夹杂 2 次驳回，恰好 1 次生效；API 验收经真实 HTTP 复验 |
| **重复消息与重复开通** | 三道防线：固定 jobId 去重；执行前以数据库时间抢占带唯一令牌的租约；开通接口按工单幂等键只创建一台实例 | API 验收：对已开通的轮次重复投递（同 jobId 与不同 jobId），不新增尝试与实例。集成测试：两个执行服务并发处理同一轮次，只有一个抢到租约并调用开通接口；同一幂等键只创建一台实例 |
| **失败可定位、可重试** | 每次尝试落库错误码与摘要；每轮最多自动尝试 3 次，两次重试之间指数退避 3 秒、9 秒；失败后可手动重试，总轮次（首轮加手动重试）上限为 3 | API 验收与 E2E：失败原因展示 → 把模拟云切回 `success` → 手动重试 → 已开通 |
| **worker 崩溃** | 数据库是状态权威，队列只是投递机制：租约过期、bull stalled 回收与对账器补投三者兜底，被打断的尝试标记为“中断” | `crash-test`：对 worker 执行 `kill -9`，重启后工单收敛到已开通，实例数为 1 |
| **Redis 故障** | 入队与对账补投都有等待上限（默认 3 秒）；入队失败不回滚业务，写事件后由对账器补投 | `redis-fault-test`：停机、挂起、撤销脚本权限三种注入。对账器持有行锁的情况：修复前，采样窗口结束时锁仍未释放，已持续 23 秒以上；修复后每次约 3.4 至 3.9 秒后回滚，即等待上限加事务开销（单环境两轮观测） |
| **时钟不一致** | 租约与下次自动尝试的时间都由数据库时间写入和比较 | 集成测试把应用时钟拨快 10 分钟，下次尝试时间仍按数据库时间落库 |
| **配置误用** | 启动时校验时序不变量（调用超时 &lt; 租约 &lt; 队列锁时长的一半，等等），不满足即拒绝启动；生产环境开启模拟云同样拒绝启动 | 配置单测；关键用例做过变异检查（去掉保护后用例失败） |
| **前端一致性与可访问性** | 详情页按请求序号丢弃先发后到的旧响应；页面元数据加载失败可页内恢复，重试后键盘焦点落到约定位置，并通过 `aria-live` 区域播报结果 | E2E 含详情页并发刷新与元数据恢复两组用例，前端单测覆盖移焦与播报逻辑；全部 11 个 E2E 用例在 Chromium、Firefox、WebKit 上通过 |

## 界面

<table>
  <tr>
    <td colspan="2">
      <img src="docs/assets/readme/track-audit.png" width="100%" alt="工单追踪：审计员视角下的全部工单"><br/>
      <sub><b>工单追踪（审计员视角）</b>：按数据范围查看工单，可按申请人、部门、状态与提交时间筛选；列表展示状态、当前轮次与最近错误，右上角显示执行器是否在线；可导出 CSV 并留下导出记录。</sub>
    </td>
  </tr>
  <tr>
    <td colspan="2">
      <img src="docs/assets/readme/detail-failed-retry.png" width="100%" alt="开通失败的工单详情：失败原因、重试入口与三次失败尝试"><br/>
      <sub><b>失败可定位、可重试</b>：失败原因带错误码；每次尝试的耗时、错误与执行者都留痕；申请人可发起下一轮重试。</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/assets/readme/detail-timeline.png" width="100%" alt="事件时间线：用户与执行器的每一步操作"><br/>
      <sub><b>审计时间线</b>：用户操作与执行器动作按时间排列，下次自动尝试的预计时间（退避 3 秒、9 秒）也记录在案。</sub>
    </td>
    <td width="50%" valign="top">
      <img src="docs/assets/readme/ticket-form.png" width="100%" alt="新建申请表单"><br/>
      <sub><b>申请表单</b>：规格、镜像、使用天数与用途说明；重复点击“提交”只生成一张工单。</sub>
    </td>
  </tr>
</table>

## 架构

```mermaid
flowchart TB
  browser["浏览器"] --> web["web<br/>Vue 3 + Ant Design Vue"]
  web -- "/api" --> api["api：NestJS + Fastify<br/>工单命令与查询"]
  worker["worker：独立进程<br/>执行服务 · 对账器 · 心跳"]
  api -- "事务写入" --> mysql[("MySQL 8.4<br/>状态权威")]
  api -- "提交后入队" --> redis[("Redis 7.4<br/>bull 队列 · 执行器心跳")]
  worker -- "回写结果" --> mysql
  worker -- "消费任务" --> redis
  worker -- "HTTP + 幂等键" --> mock["开通接口（模拟云）<br/>运行在 api 进程内"]
```

- **api 只投递任务，不消费**；**worker 是独立进程**，只装载配置、数据库、Redis、定时调度与开通模块，不带起上游的系统定时任务等副作用。
- **数据库是权威，队列只是投递机制**。命令事务只写数据库，提交之后才入队；入队失败、任务丢失、worker 崩溃，都由对账器按数据库状态补投。
- 工单、审批记录、执行轮次、执行尝试、审计事件**分表持久化**。状态变更与对应的审计事件在同一事务内写入（入队失败事件在事务提交后单独写入）。

<details>
<summary><b>数据模型：8 张新增表</b></summary>

| 表 | 作用 | 关键约束 |
| --- | --- | --- |
| `res_ticket` | 工单：申请内容、申请人与部门快照、状态、`version`、当前轮次、实例信息、最近错误 | `(applicant_id, client_request_id)` 唯一 |
| `res_ticket_approval` | 审批记录：审批人快照、结论、意见 | 每张工单至多一条 |
| `res_ticket_execution` | 执行轮次：触发方式、状态、失败次数、租约、下次尝试时间 | `(ticket_id, round_no)` 唯一 |
| `res_ticket_attempt` | 每一次实际调用开通接口的尝试：执行者、耗时、错误码与摘要 | `(execution_id, attempt_no)` 唯一 |
| `res_ticket_event` | 审计事件：操作者类型、前后状态、JSON 明细 | 只追加，由应用层保证 |
| `res_export_log` | 导出日志：导出人、范围、筛选条件、行数 | — |
| `mock_cloud_instance` | 模拟云侧的实例 | 幂等键唯一 |
| `mock_cloud_request` | 模拟云请求日志：模式、结果、耗时 | — |

</details>

## 状态机

```mermaid
stateDiagram-v2
  [*] --> PENDING_APPROVAL: 提交
  PENDING_APPROVAL --> PENDING_APPROVAL: 修改（version+1）
  PENDING_APPROVAL --> WITHDRAWN: 撤回
  PENDING_APPROVAL --> REJECTED: 驳回
  PENDING_APPROVAL --> PROVISIONING: 同意（建第 1 轮）
  PROVISIONING --> PROVISIONED: 尝试成功
  PROVISIONING --> PROVISION_FAILED: 自动尝试用尽或反复中断
  PROVISION_FAILED --> PROVISIONING: 手动重试（总轮次上限 3）
  PROVISIONED --> [*]
  REJECTED --> [*]
  WITHDRAWN --> [*]
```

- 执行轮次：`QUEUED → RUNNING → (RETRY_WAIT → RUNNING)* → SUCCEEDED | FAILED`。对账器可以把未完成的轮次直接置为 `FAILED`。
- 执行尝试：`RUNNING → SUCCEEDED | FAILED | INTERRUPTED`。worker 崩溃或被接管时，尝试被标记为“中断”，不计入本轮的失败次数；中断累计达到 3 次时，对账器不再补投，直接把轮次与工单置为失败。

## 开通执行与恢复

```mermaid
sequenceDiagram
  participant Q as bull 队列
  participant W as worker 执行服务
  participant DB as MySQL
  participant M as 开通接口（模拟云）
  Q->>W: 任务（jobId 为 exec-执行轮次 id）
  W->>DB: 锁定轮次，校验工单仍在本轮开通中
  W->>DB: 以数据库时间抢占租约（唯一令牌），插入新尝试
  W->>M: 创建实例（幂等键为 ticket-工单 id，超时 5 秒）
  alt 成功
    W->>DB: 按令牌释放租约，轮次成功，工单已开通，写审计事件
  else 失败（超时、不可用、被拒绝）
    W->>DB: 按令牌释放租约，尝试失败，未到上限则等待下次尝试，否则轮次与工单失败
    W-->>Q: 抛出错误，由队列按指数退避再次投递
  end
```

对账器在 worker 内每 15 秒扫描一次“仍在进行、超过最小年龄、租约为空或已过期”的轮次，逐行在行锁内复核：

1. 工单已不在本轮开通中：只关闭这个轮次。
2. 本轮中断达到 3 次，或自动尝试次数已用尽：轮次与工单置失败。
3. 队列中的任务仍在等待、执行或延迟：视为健康。
4. 任务缺失或已结束：按剩余次数补投，并写一条“系统对账补投”事件。

对账访问 Redis 有等待上限，超时即回滚当前行、结束本次扫描，下一周期再试，不会长时间占住行锁。

## 测试与证据

各层测试都通过 `scripts/devenv.sh <子命令>` 运行。

| 层次 | 覆盖内容 | 规模 | 子命令 |
| --- | --- | --- | --- |
| 后端单元测试 | 状态机、数据范围、动作资格、重试判定、CSV 转义、配置校验等纯函数 | 13 个套件、156 个用例（含上游原有 5 个套件） | `test` |
| 后端集成测试 | 真实 MySQL 与 Redis：并发、幂等、租约、对账、队列、模拟云 | 8 个套件、96 个用例 | `test:int` |
| API 验收 | 对运行中的 api 与 worker 发真实 HTTP：越权矩阵、幂等与并发、失败重试、重复投递、全链路 | 5 个套件、10 个用例 | `acceptance` |
| 崩溃恢复 | 对 worker 执行 `kill -9`，以及任务投递丢失 | 2 个场景，可附带浏览器观察 | `crash-test` |
| Redis 故障注入 | 停机、挂起、撤销脚本权限 | 3 种故障 | `redis-fault-test` |
| 前端单元测试 | 业务码映射、轮询策略、元数据恢复与焦点 | 6 个文件、37 个用例（含上游原有用例） | `fe:check` |
| 浏览器 E2E | 全链路、刷新一致性、导出、越权、失败重试、重复点击、元数据恢复、并发刷新 | 11 个用例 × Chromium、Firefox、WebKit | `e2e:cross` |

- 上表的数字来自实际运行记录，命令、提交号与输出摘录见[加固测试报告](docs/validation/2026-11-27-resource-ticket-hardening-test-report.md)与 [MVP 测试报告](docs/validation/2026-11-27-resource-ticket-mvp-test-report.md)。
- 报告把“已验证”“已验证但有缺陷”“仍未验证”分开写。文中的恢复时长、持锁时长都是**单次观测**，不是性能结论。
- 登录验证码由测试从 Redis 读取答案，产品代码里没有任何绕过开关。
- 上游代码的全量 lint 本身有错误（后端 17 个、前端 62 个，都在未改动的上游文件里）；本项目新增与修改的文件 lint 为 0。

## 快速开始

所有安装、构建、测试与服务都运行在一个**专用的 colima 虚拟机**里，宿主机不需要安装 Node、MySQL 或 Redis，端口只绑定 `127.0.0.1`。

**前置**：已在 macOS（Apple 芯片）与 [colima](https://github.com/abiosoft/colima) 0.10 上验证，需要 colima、Docker CLI 与 Compose 插件（例如 `brew install colima docker docker-compose`）。

首次 `setup` 会创建一个名为 `qiyegd` 的 colima 虚拟机（4 核、6GiB 内存、40GiB 磁盘），不切换宿主机当前的 docker context，随后拉取镜像、安装依赖并构建。在一台全新的虚拟机上从干净克隆实测约 7 分钟，这是单次观测，实际耗时取决于网络与机器负载。

```bash
scripts/devenv.sh setup          # 启动环境、安装依赖、构建、执行迁移、写入演示账号并启动全部服务
scripts/devenv.sh demo --reset   # 生成 5 张状态各异的演示工单
```

| 地址 | 说明 |
| --- | --- |
| `http://127.0.0.1:8088` | 前端 |
| `http://127.0.0.1:7001/api-docs` | 后端 Swagger 文档 |

<details>
<summary><b>演示账号</b>（密码均为 <code>Qy123456</code>）</summary>

| 账号 | 部门 | 角色 | 可以做什么 |
| --- | --- | --- | --- |
| `a_emp1`、`a_emp2` | 研发一部（A） | 员工 | 提交、修改、撤回、查看本人工单 |
| `a_mgr` | 研发一部（A） | 员工 + 部门主管 | 另可审批本部门他人的申请、追踪本部门工单 |
| `b_emp1` | 研发二部（B） | 员工 | 同上，属于另一个部门 |
| `b_mgr` | 研发二部（B） | 员工 + 部门主管 | 同上，属于另一个部门 |
| `auditor` | 资源中台演示 | 审计员 | 只读追踪全部工单、导出与查看导出记录 |

上游的管理员账号 `admin / a123456` 仍可用：数据范围为“全部”，可以重试开通失败的工单，但不能提交或审批。演示账号只在 `NODE_ENV` 为 development 或 test 时写入。

</details>

<details>
<summary><b>切换模拟云的故障模式</b></summary>

以 `admin` 登录，在“系统管理 → 参数配置”里修改 `res_mock_cloud_mode`：

| 值 | 行为 |
| --- | --- |
| `success` | 立即创建实例（默认） |
| `fail` | 返回 HTTP 503，用来演示失败、自动尝试与手动重试 |
| `timeout` | 6.5 秒后才创建实例，而调用方 5 秒超时；下一次尝试以同一幂等键拿到同一台实例 |
| `flaky` | 同一张工单的前 2 次请求失败，第 3 次成功 |

同一张工单的实例一旦创建，后续请求无论处于哪种模式，都直接返回这台实例。

</details>

<details>
<summary><b>常用命令</b></summary>

| 命令 | 说明 |
| --- | --- |
| `scripts/devenv.sh up` / `down` / `ps` / `logs [服务]` | 启停与查看服务 |
| `scripts/devenv.sh exec "<命令>"` | 在 dev 容器内执行命令 |
| `scripts/devenv.sh build` | 构建后端并重启 api 与 worker |
| `scripts/devenv.sh migrate` | 执行迁移并写入演示部门与账号 |
| `scripts/devenv.sh e2e [参数]` | 浏览器 E2E，默认只跑 Chromium；`--project=firefox`、`--project=webkit` 指定引擎 |
| `scripts/devenv.sh help` | 全部子命令与可选的环境变量 |
| `colima stop --profile qiyegd` | 关闭虚拟机；下次 `scripts/devenv.sh up` 会重新启动它 |
| `colima delete --profile qiyegd --data` | 彻底移除虚拟机及其中的数据（已在 colima 0.10 上验证；较旧的版本没有 `--data` 选项） |

虚拟机的规格只在首次创建时生效，可以用环境变量 `QY_VM_CPU`、`QY_VM_MEMORY`、`QY_VM_DISK` 调整，profile 名可以用 `QY_COLIMA_PROFILE` 更换。

验收、崩溃恢复、故障注入与 E2E 共享模拟云模式等全局状态，只能串行运行；它们会在开发库中新建工单，演示前可以用 `scripts/devenv.sh demo --reset` 清理。

</details>

<details>
<summary><b>主要配置项</b></summary>

括号内是代码里的缺省值。`setup` 生成的 `backend/.env.development` 会覆盖其中几项，例如把 `THROTTLE_LIMIT` 设为 600。

| 变量 | 说明 |
| --- | --- |
| `RES_TICKET_MAX_ROUNDS`（3） | 每张工单的总轮次上限（首轮加手动重试） |
| `RES_PROVISION_ATTEMPTS`（3）、`RES_PROVISION_BACKOFF_MS`（3000） | 每轮自动尝试次数与指数退避基数 |
| `RES_PROVIDER_TIMEOUT_MS`（5000）、`RES_PROVISION_LEASE_MS`（7000） | 调用开通接口的超时、执行租约时长 |
| `RES_QUEUE_LOCK_MS`（15000）、`RES_QUEUE_STALLED_INTERVAL_MS`（5000） | bull 锁时长与 stalled 检查间隔 |
| `RES_RECONCILE_INTERVAL_MS`（15000）、`RES_RECONCILE_MIN_AGE_MS`（20000） | 对账扫描间隔与最小年龄 |
| `RES_REDIS_OP_TIMEOUT_MS`（3000） | 入队与对账补投等待 Redis 的上限，必须小于执行租约 |
| `RES_EXPORT_MAX_ROWS`（5000） | 单次导出行数上限 |
| `MOCK_CLOUD_ENABLED`（false）、`MOCK_CLOUD_TOKEN`、`MOCK_CLOUD_BASE_URL`（`http://api:7001`） | 模拟云开关、内部令牌（至少 32 位）、worker 调用地址；`NODE_ENV=production` 时开启即拒绝启动 |
| `MOCK_CLOUD_TIMEOUT_DELAY_MS`（6500） | `timeout` 模式下模拟云的响应延迟，必须介于调用超时与“调用超时加退避基数”之间 |
| `THROTTLE_LIMIT`（20）、`THROTTLE_TTL_MS`（60000） | 全局限流阈值；工单接口单独放宽为 `max(300, THROTTLE_LIMIT)` 次 / 60 秒 |

</details>

## 仓库结构

```text
backend/                          NestJS 后端：上游 nest-admin 加本项目模块
  src/modules/resource-ticket/    领域规则、实体、命令 / 查询 / 导出服务、开通队列、worker 执行服务与对账器
  src/modules/mock-cloud/         模拟云：开通接口的本地实现，带幂等与四种故障模式
  src/worker.ts                   worker 进程入口
  src/migrations/                 建表迁移与结构性种子迁移
  test/                           集成测试、API 验收、崩溃恢复与故障注入的阶段脚本
frontend/                         Vue 3 前端：上游 vue3-antdv-admin 加本项目页面
  src/views/resource-ticket/      我的申请、审批队列、工单追踪、工单详情
  src/api/resource-ticket/        类型化的接口封装
e2e/                              Playwright 用例与辅助
devenv/  docker-compose.yml       隔离的开发环境
scripts/devenv.sh                 环境、构建与测试的统一入口
docs/                             架构说明、实现计划、测试报告与证据
```

## 与上游的关系

本仓库以 `git subtree --squash` 导入两个 MIT 许可的开源项目并固定版本，在其上新增工单域的全部能力：

| 目录 | 上游 | 固定版本 |
| --- | --- | --- |
| `backend/` | [buqiyuan/nest-admin](https://github.com/buqiyuan/nest-admin) | `5b549e5` |
| `frontend/` | [buqiyuan/vue3-antdv-admin](https://github.com/buqiyuan/vue3-antdv-admin) | `6a112f4` |

| 类别 | 内容 |
| --- | --- |
| 原样复用 | 登录与图形验证码、RBAC 守卫、用户 / 部门 / 角色 / 菜单管理、参数配置、数据库与 Redis 模块、bull 基础设施、响应包装与分页；前端的请求封装、表格、表单、动态路由与布局 |
| 对上游文件的修改 | 5 个文件，新增 43 行、删除 10 行（注册模块、追加业务码、限流阈值改为可配置、追加脚本与权限码类型）；另删除 `frontend/docs` 这个悬空的子模块指针 |
| 新增：后端业务 | 工单模块 42 个源文件、3345 行，另有 8 个单测文件、476 行；模拟云 9 个文件、381 行；worker 入口与迁移 4 个文件、193 行；演示脚本 2 个文件、224 行 |
| 新增：后端测试 | 集成测试、API 验收与实验脚本共 25 个文件、3860 行 |
| 新增：前端与 E2E | 页面与接口封装 19 个文件、2152 行；前端单测 2 个文件、336 行；E2E 9 个文件、809 行 |
| 新增：环境 | 隔离环境与编排 6 个文件、815 行 |

统计口径：`git diff 2d1d4b6 c0dcae7` 的新增行，不含锁文件与截图。逐项清单见[架构说明第 14 节](docs/architecture/resource-ticket-architecture.md)。

## 边界与已知限制

- **本地 MVP**：没有真实云厂商，也没有生产部署配置；演示账号口令公开，环境密钥只适用于本机。
- **没有做吞吐、容量与性能测试**。
- **“最多开通一次”依赖开通接口的幂等能力**。对接真实云时，需要厂商支持幂等键，否则要先实现租约续期或围栏令牌。
- **Redis 整库故障**时，请求会先卡在上游的鉴权层（每个请求都读 Redis）；等待上限只覆盖鉴权之后的入队与对账补投。
- **审计事件的只追加约束在应用层保证**，数据库层没有触发器或账号权限分离。
- **多个 worker 副本并存**的行为尚未验证。
- 浏览器验证针对的是 vite 开发服务器与桌面视口，没有覆盖生产构建、移动视口与真实设备。

每一条的结论、证据与重新评估的触发条件，见[架构说明第 15 节](docs/architecture/resource-ticket-architecture.md)。

## 文档

| 文档 | 内容 |
| --- | --- |
| [架构说明](docs/architecture/resource-ticket-architecture.md) | 运行拓扑、数据模型、状态机、权限、并发控制、执行生命周期、对账器、接口清单、已知限制 |
| [MVP 实现计划](docs/plans/2026-11-27-001-feat-resource-ticket-mvp-plan.md) | 需求、关键技术决策、实现单元与验证契约 |
| [加固计划](docs/plans/2026-11-27-002-feat-resource-ticket-hardening-plan.md) | 残留风险的收口：Redis 有界等待、故障注入、跨浏览器验证等 |
| [MVP 测试报告](docs/validation/2026-11-27-resource-ticket-mvp-test-report.md) | 各层测试的实际结果、验收条目对照、偏差与盲区 |
| [加固测试报告](docs/validation/2026-11-27-resource-ticket-hardening-test-report.md) | 故障注入修复前后对比、跨浏览器运行记录与失败归因 |

## 致谢

后端底座 [nest-admin](https://github.com/buqiyuan/nest-admin) 与前端底座 [vue3-antdv-admin](https://github.com/buqiyuan/vue3-antdv-admin) 均由 buqiyuan 以 MIT 许可发布，许可文件保留在 `backend/LICENSE` 与 `frontend/LICENSE`。
