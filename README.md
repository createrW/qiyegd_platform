<h1 align="center">企业资源申请与工单中台</h1>

<p align="center">
  员工申请开发用云主机 → 部门主管审批 → 后台异步开通 → 结果可查 → 审计可追溯<br/>
  聚焦<b>事务一致性、服务端权限、异步任务可靠性与可生产交付</b>（NestJS + Vue 3 全栈）
</p>

<p align="center">
  <img alt="NestJS 11" src="https://img.shields.io/badge/NestJS-11-E0234E?logo=nestjs&logoColor=white">&nbsp;
  <img alt="Fastify" src="https://img.shields.io/badge/Fastify-000000?logo=fastify&logoColor=white">&nbsp;
  <img alt="TypeORM 0.3" src="https://img.shields.io/badge/TypeORM-0.3-FE0803?logo=typeorm&logoColor=white">&nbsp;
  <img alt="MySQL 8.4" src="https://img.shields.io/badge/MySQL-8.4-4479A1?logo=mysql&logoColor=white">&nbsp;
  <img alt="Redis 7.4" src="https://img.shields.io/badge/Redis-7.4-FF4438?logo=redis&logoColor=white">&nbsp;
  <img alt="Bull 4.16" src="https://img.shields.io/badge/Bull-4.16-D22128">
  <br/>
  <img alt="Vue 3.5" src="https://img.shields.io/badge/Vue-3.5-4FC08D?logo=vuedotjs&logoColor=white">&nbsp;
  <img alt="Ant Design Vue 4.2" src="https://img.shields.io/badge/Ant%20Design%20Vue-4.2-0170FE?logo=antdesign&logoColor=white">&nbsp;
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white">&nbsp;
  <img alt="Playwright 1.65" src="https://img.shields.io/badge/Playwright-1.65-2EAD33?logo=playwright&logoColor=white">&nbsp;
  <img alt="Node.js 22" src="https://img.shields.io/badge/Node.js-22-5FA04E?logo=nodedotjs&logoColor=white">&nbsp;
  <img alt="许可证 MIT" src="https://img.shields.io/badge/许可证-MIT-blue">
</p>

<p align="center">
  <a href="#安装">安装</a> ·
  <a href="#使用">使用</a> ·
  <a href="#工程要点">工程要点</a> ·
  <a href="#架构设计">架构设计</a> ·
  <a href="#测试">测试</a> ·
  <a href="#贡献">贡献</a> ·
  <a href="#许可证">许可证</a>
</p>

<p align="center">
  <img src="docs/assets/readme/detail-provisioned.png" alt="工单详情：状态、申请信息、实例信息、审批记录、执行轮次与尝试" width="94%">
</p>

## 简介

**它做什么。** 企业资源申请与工单中台把“申请一台开发测试云主机”做成一条完整的线上流程：员工提交申请，部门主管审批，后台 worker 异步调用开通接口，申请人随时能看到进度与结果，审计员能查到每一步由谁在什么时候完成。

**为什么做它。** 这类流程靠聊天、邮件和表格流转时，常见的问题是同一个申请被重复处理、审批结论与实际开通对不上、失败了没人知道、事后查不清经过。这些问题最终都落在后端的三件事上：

- 重复提交与并发审批下的**数据一致性**；
- 由服务端判定的**数据权限**；
- 异步任务在进程崩溃与依赖故障下的**可靠性**。

本项目用一个范围很小但流程完整的业务把这三件事做实：一张工单最多只开通一次，状态始终可解释，出了问题能定位、能恢复。具体做法见[工程要点](#工程要点)；每一条都配有可以重复运行的自动化测试或故障实验，结果见[测试](#测试)。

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

图里的“开通接口”“worker”等术语见[核心概念](#核心概念)。

> [!NOTE]
> **范围**：当前定位为适合少量团队（1–20 名用户）的小而美独立系统，同时提供零依赖 CLI 示例。默认以仓库内模拟云演示全流程，也支持切换受控外部 HTTP 开通驱动（含 AES-256-GCM 凭据加密与 SSRF 防护），并配有独立的生产 Docker Compose 部署方案与 1/5/10 并发实测基准。完整的边界见[边界与已知限制](#边界与已知限制)。

## 目录

- [简介](#简介) · [功能特性](#功能特性)
- [安装](#安装)：[环境要求](#环境要求) · [安装步骤](#安装步骤) · [配置](#配置) · [验证安装](#验证安装) · [停止与卸载](#停止与卸载)
- [使用](#使用)：[演示账号](#演示账号) · [走一遍主流程](#走一遍主流程) · [模拟云的故障模式](#模拟云的故障模式) · [命令行](#命令行) · [接口](#接口)
- [工程要点](#工程要点)：[核心概念](#核心概念) · [问题、做法与验证](#问题做法与验证)
- [架构设计](#架构设计)：[运行拓扑](#运行拓扑) · [状态机](#状态机) · [开通执行与恢复](#开通执行与恢复)
- [测试](#测试)
- [仓库结构](#仓库结构) · [与上游的关系](#与上游的关系) · [边界与已知限制](#边界与已知限制) · [文档](#文档)
- [贡献](#贡献) · [许可证](#许可证) · [致谢](#致谢)

## 功能特性

- **申请**：员工提交、修改、撤回申请；已驳回或已撤回的工单可以复制成一张新申请；重复点击“提交”只生成一张工单。
- **审批**：部门主管同意或驳回本部门其他成员的申请，不能审批本人提交的申请；多人同时审批时只有一次生效。
- **异步开通**：审批通过后由独立的 worker 进程开通。失败时每轮最多自动尝试 3 次（指数退避），仍然失败可以手动重试，总轮次上限为 3。
- **进度与结果**：详情页展示状态、实例 ID 与内网 IP，以及每一轮、每一次尝试的耗时、错误码与执行者。
- **审计**：每张工单有一条事件时间线，记录用户操作与系统动作；审计员按数据范围追踪工单，导出 CSV 并留下导出记录。
- **权限**：员工、部门主管、审计员三种角色；数据范围（本人、本部门、全部）由服务端从数据库解析，不信任前端传来的参数。
- **故障恢复**：worker 崩溃、任务丢失、Redis 故障之后工单能自动收敛，同一张工单至多开通一台实例。
- **故障演示**：模拟云支持正常（`success`）加五种故障模式（`fail`、`timeout`、`flaky`、`unauthorized`、`unprocessable`，共六种模式），可以在界面上切换。

## 安装

所有安装、构建、测试与服务都运行在一个**专用的 colima 虚拟机**里，宿主机不安装 Node.js、MySQL 或 Redis，服务端口只绑定 `127.0.0.1`。

### 环境要求

| 依赖 | 用途 | 已验证的版本 |
| --- | --- | --- |
| macOS | 宿主机 | Apple 芯片的 Mac |
| [colima](https://github.com/abiosoft/colima) | 运行隔离的 Linux 虚拟机 | 0.10 |
| Docker CLI 与 Compose 插件 | 编排容器 | Compose 5.6 |
| Git | 获取代码 | — |

运行时依赖都在虚拟机的容器里，不需要另行安装：Node.js 22、pnpm 10、MySQL 8.4、Redis 7.4，浏览器测试用 Playwright 1.65 的官方镜像。虚拟机默认占用 4 核、6GiB 内存与 40GiB 磁盘。

### 安装步骤

```bash
# 1. 安装宿主机工具（已安装可以跳过）
brew install colima docker docker-compose

# 2. 获取代码
git clone https://github.com/createrW/qiyegd_platform.git
cd qiyegd_platform

# 3. 一键初始化
scripts/devenv.sh setup

# 4. 生成 5 张状态各异的演示工单（可选）
scripts/devenv.sh demo --reset
```

用 Homebrew 安装 `docker-compose` 之后，要按它的安装提示把插件目录写入 `~/.docker/config.json` 的 `cliPluginsExtraDirs`，`docker compose` 才可用。缺少任何一个工具时，`setup` 会在动手之前给出提示。

`setup` 依次完成：创建名为 `qiyegd` 的虚拟机（不切换宿主机当前的 docker context）→ 构建开发镜像并启动 MySQL 与 Redis → 安装前后端依赖 → 生成环境文件 → 构建后端 → 执行数据库迁移并写入演示账号 → 设置 git 钩子 → 启动 api、worker、web。在一台全新的虚拟机上从干净克隆实测约 7 分钟，这是单次观测，实际耗时取决于网络与机器负载。

### 配置

**不做任何配置就能运行。** `setup` 会生成两个环境文件，它们都不进入版本库：

| 文件 | 内容 |
| --- | --- |
| `backend/.env.development` | 随机生成的 JWT 密钥与模拟云内部令牌、数据库与 Redis 连接信息、模拟云开关、限流阈值 |
| `frontend/.env.development.local` | 前端开发服务器把 `/api` 代理到 api 服务的地址 |

需要调整时有三处入口：

- **虚拟机**：规格只在首次创建时生效，用环境变量 `QY_VM_CPU`、`QY_VM_MEMORY`、`QY_VM_DISK` 指定；profile 名用 `QY_COLIMA_PROFILE` 更换。例如 `QY_VM_MEMORY=8 scripts/devenv.sh setup`。
- **数据库与 Redis 口令**：取自环境变量 `QY_DB_PASSWORD`、`QY_REDIS_PASSWORD`，缺省值写在 `docker-compose.yml` 里，只适用于本机。
- **应用行为**：修改 `backend/.env.development` 里的配置项，再执行 `scripts/devenv.sh build` 重新构建并重启 api 与 worker。

<details>
<summary><b>应用的主要配置项</b></summary>

括号内是代码里的缺省值。`setup` 生成的 `backend/.env.development` 会覆盖其中几项，例如把 `THROTTLE_LIMIT` 设为 600。

| 变量 | 说明 |
| --- | --- |
| `RES_TICKET_MAX_ROUNDS`（3） | 每张工单的总轮次上限（首轮加手动重试） |
| `RES_PROVISION_ATTEMPTS`（3）、`RES_PROVISION_BACKOFF_MS`（3000） | 每轮自动尝试次数与指数退避基数 |
| `RES_PROVIDER_TIMEOUT_MS`（5000）、`RES_PROVISION_LEASE_MS`（7000） | 调用开通接口的超时、执行租约时长 |
| `RES_QUEUE_LOCK_MS`（15000）、`RES_QUEUE_STALLED_INTERVAL_MS`（5000） | bull 锁时长与 stalled 检查间隔 |
| `RES_RECONCILE_INTERVAL_MS`（15000）、`RES_RECONCILE_MIN_AGE_MS`（20000） | 对账扫描间隔与最小年龄 |
| `RES_REDIS_OP_TIMEOUT_MS`（3000） | 入队与对账补投等待 Redis 的上限，必须小于执行租约 |
| `RES_RECONCILE_FAILURE_LIMIT`（5）、`RES_REQUEUE_LIMIT`（5） | 同一轮次对账连续失败多少次后暂停对它的对账；同一轮次最多补投几次，超过即按失败收尾 |
| `RES_EXPIRY_WARNING_DAYS`（3） | 已开通资源剩余天数不超过该值时，列表标记“即将到期” |
| `RES_WORKER_STARTUP_TIMEOUT_MS`（60000）、`RES_WORKER_HEARTBEAT_FILE`（`/tmp/res-worker-heartbeat`） | worker 从启动到队列就绪的上限，超时以 1 退出；心跳成功后刷新的文件，worker 容器的健康检查看它 30 秒内是否更新过 |
| `RES_EXPORT_MAX_ROWS`（5000） | 单次导出行数上限 |
| `MOCK_CLOUD_ENABLED`（false）、`MOCK_CLOUD_TOKEN`、`MOCK_CLOUD_BASE_URL`（`http://api:7001`） | 模拟云开关、内部令牌（至少 32 位）、worker 调用地址；`NODE_ENV=production` 时开启即拒绝启动 |
| `MOCK_CLOUD_TIMEOUT_DELAY_MS`（6500） | `timeout` 模式下模拟云的响应延迟，必须介于调用超时与“调用超时加退避基数”之间 |
| `RES_PROVIDER_DRIVER`（`mock`）、`RES_PROVIDER_BASE_URL` | 开通驱动切换：`mock`（开发模拟云）或 `http`（受控外部 HTTP 驱动，配合 `SsrfGuard`） |
| `RES_MASTER_KEYS`、`RES_PROVIDER_TOKEN_ENC`、`RES_PROVIDER_ALLOW_PRIVATE_CIDRS` | 外部 HTTP 驱动的多版本（`kid`）AES-256-GCM 主密钥、密文凭据（`enc:v1:...`）与受限内网 CIDR 放行名单（始终禁止云元数据 `169.254.0.0/16`） |
| `RES_WORKER_CONCURRENCY`（4） | 单个 worker 进程内 Bull 队列并发消费槽位数 |
| `RES_MAX_PENDING_PER_USER`（50）、`RES_MAX_CONFIG_ERROR_CREDITS`（3） | 单用户待审批（`PENDING_APPROVAL`）工单配额上限（超限返回 `2010`）与配置错误返还轮次额度的累计上限 |
| `THROTTLE_LIMIT`（20）、`THROTTLE_TTL_MS`（60000） | 全局限流阈值；工单接口单独放宽为 `max(300, THROTTLE_LIMIT)` 次 / 60 秒 |

时序相关的配置之间有约束（调用超时 &lt; 租约 &lt; 队列锁时长的一半，等等），不满足时 api 与 worker 拒绝启动并指出违反的是哪一条。

</details>

### 验证安装

```bash
scripts/devenv.sh ps    # mysql、redis、dev、api、worker、web 都应在运行
```

| 地址 | 说明 |
| --- | --- |
| `http://127.0.0.1:8088` | 前端。用 `a_emp1` / `Qy123456` 登录，登录页需要输入图形验证码 |
| `http://127.0.0.1:7001/api-docs` | 后端 Swagger 文档 |
| `http://127.0.0.1:7001/api/healthz` | 存活探针：进程能处理请求即返回 200，不检查依赖 |
| `http://127.0.0.1:7001/api/readyz` | 就绪探针：MySQL 与 Redis 都可用返回 200，否则 503；`ps` 里 api 的 healthy 状态由它判定 |

### 停止与卸载

```bash
scripts/devenv.sh down                   # 停止并移除容器，保留数据卷
colima stop --profile qiyegd             # 关闭虚拟机；下次执行 scripts/devenv.sh up 会重新启动它
colima delete --profile qiyegd --data    # 彻底移除虚拟机及其中的数据
```

`--data` 选项已在 colima 0.10 上验证，较旧的版本没有这个选项。

## 使用

### 演示账号

演示账号的密码都是 `Qy123456`。

> [!WARNING]
> 演示账号的口令是公开的，只用于本机环境。它们只在 `NODE_ENV` 为 development 或 test 时写入数据库。

| 账号 | 部门 | 角色 | 可以做什么 |
| --- | --- | --- | --- |
| `a_emp1`、`a_emp2` | 研发一部（A） | 员工 | 提交、修改、撤回、查看本人工单 |
| `a_mgr` | 研发一部（A） | 员工 + 部门主管 | 另可审批本部门他人的申请、追踪本部门工单 |
| `b_emp1` | 研发二部（B） | 员工 | 同上，属于另一个部门 |
| `b_mgr` | 研发二部（B） | 员工 + 部门主管 | 同上，属于另一个部门 |
| `auditor` | 资源中台演示 | 审计员 | 只读追踪全部工单、导出与查看导出记录 |

上游的管理员账号 `admin` / `a123456` 仍可用：数据范围为“全部”，可以重试开通失败的工单；轮次用尽后还可以填写原因“重置轮次”，但不能提交或审批。

### 走一遍主流程

下面的截图取自 `scripts/devenv.sh demo --reset` 生成的演示数据。

**1. 员工提交申请。** 用 `a_emp1` 登录，进入“资源工单 → 我的申请”，点击“新建申请”，选择规格、操作系统镜像与使用天数，填写用途说明后提交。

![我的申请：新建入口与本人工单的状态][shot-my]

<p align="center">
  <img src="docs/assets/readme/ticket-form.png" alt="新建申请表单" width="520">
</p>

**2. 主管审批。** 用同部门的 `a_mgr` 登录，进入“审批队列”。这里只列出本部门其他成员提交、等待审批的申请，等得最久的排在最前，并显示每张已等待多久；可以“同意”或“驳回”，驳回必须填写意见。

![审批队列：部门主管看到本部门待审批的申请][shot-approval]

**3. 查看开通结果。** 同意之后工单进入“开通中”，worker 开通完成后变为“已开通”。详情页会自动刷新，展示实例 ID、内网 IP 与每一次尝试（见页首的截图），事件时间线记录了从提交到开通完成的每一步。

![事件时间线：从提交、审批到开通完成][shot-timeline-ok]

**4. 模拟失败并重试。** 用 `admin` 登录，在“系统管理 → 参数配置”里把 `res_mock_cloud_mode` 改成 `fail`，再提交并审批一张工单。自动尝试 3 次之后工单进入“开通失败”，详情页给出错误码与每次尝试的记录。把模式改回 `success`，申请人（或本部门主管、管理员）点击“重试开通”即可发起第 2 轮。每张工单默认最多 3 轮；3 轮都失败后重试入口消失，申请人可以“复制再申请”，以原内容预填一张新申请；管理员可以填写原因“重置轮次”，重新获得 3 轮，随后由申请人、本部门主管或管理员重试。云平台返回 401、403 等配置类错误时，本轮第 1 次尝试即失败，且不计入轮次上限。

![开通失败的工单：失败原因、重试入口与三次失败尝试][shot-failed]

<details>
<summary>展开失败工单的事件时间线：每次尝试的错误与下一次自动尝试的预计时间（退避 3 秒、9 秒）都有记录</summary>

![失败工单的事件时间线][shot-timeline-failed]

</details>

**5. 审计追踪与导出。** 用 `auditor` 登录，进入“工单追踪”。可以按申请人、部门、状态与提交时间筛选；列表展示状态、当前轮次与最近错误，已开通的工单另显示剩余天数（剩余不超过 3 天标“即将到期”、过期标“已到期”，悬停可看具体到期时间），右上角显示执行器是否在线；“导出 CSV”会留下导出记录。

![工单追踪：审计员视角下的全部工单][shot-track]

### 模拟云的故障模式

用 `admin` 登录，在“系统管理 → 参数配置”里修改 `res_mock_cloud_mode`：

| 值 | 行为 |
| --- | --- |
| `success` | 立即创建实例（默认） |
| `fail` | 返回 HTTP 503，用来演示失败、自动尝试与手动重试 |
| `timeout` | 6.5 秒后才创建实例，而调用方 5 秒超时；下一次尝试以同一幂等键拿到同一台实例 |
| `flaky` | 同一张工单的前 2 次请求失败，第 3 次成功 |
| `unauthorized` | 返回 HTTP 401，模拟云平台凭据失效：本轮第 1 次尝试即判为失败，不再自动尝试，也不计入申请人的重试次数 |
| `unprocessable` | 返回 HTTP 422，模拟请求参数被云平台拒绝，处理方式同 `unauthorized` |

同一张工单的实例一旦创建，后续请求无论处于哪种模式，都直接返回这台实例。

### 命令行

环境、构建、测试与演示都通过一个入口完成：`scripts/devenv.sh <子命令> [参数]`。

| 子命令 | 说明 |
| --- | --- |
| `setup` | 一键初始化（见[安装步骤](#安装步骤)） |
| `up`、`down`、`ps` | 启动服务（虚拟机未运行时先启动它）、停止并移除容器、查看状态 |
| `logs [服务]` | 跟随日志，不带参数时输出全部服务 |
| `exec "<命令>"` | 在 dev 容器里执行任意命令，工作目录是仓库根目录 |
| `build` | 构建后端并重启 api 与 worker |
| `migrate`、`seed` | 执行迁移并写入演示部门与账号、只写入演示部门与账号 |
| `demo [--reset]` | 用真实接口生成 5 张演示工单；`--reset` 先清空工单数据 |
| `test`、`test:int`、`acceptance` | 后端单元测试、集成测试、API 验收 |
| `fe:check` | 前端类型检查、项目自有目录的 lint（0 错误 0 警告）、单测与构建 |
| `lint` | 后端项目自有目录的 lint（0 错误 0 警告），以及前后端全量 lint 与基线比较：上游已有的问题不拦，只对基线之外新出现问题的文件失败 |
| `audit` | 前后端依赖漏洞检查：只拦截高危与严重，与 `scripts/checks/baselines/` 中的基线比较；需要联网 |
| `e2e [参数]`、`e2e:cross` | 浏览器 E2E：默认只跑 Chromium，参数透传给 Playwright；`e2e:cross` 依次跑三个引擎。非 Chromium 引擎的截图写到不入库的 `e2e/test-results/evidence-<引擎>/` |
| `crash-test [--with-browser]` | worker 崩溃恢复与任务丢失两个场景 |
| `redis-fault-test [stop\|pause\|acl\|all\|health\|reset]` | Redis 故障注入，默认 `all`；`stop` 与 `pause` 另检查故障期间已注销的令牌拿不到成功响应；`health` 挂起 Redis 60 秒，观察 `/api/readyz` 与 api、worker 的容器健康状态及恢复；`reset` 用于脚本被强杀后的复位 |
| `sigterm-test [graceful\|forced\|all\|reset]` | 开通进行中停止 worker：`graceful` 发送 SIGTERM，宽限期内完成关闭；`forced` 用 `docker stop -t 1` 强杀后重新拉起，靠租约过期与对账收敛；`reset` 用于脚本被强杀后的收尾 |
| `multi-worker-test [轮数\|reset]` | 两个 worker 副本并存时的验证：对照组加 kill 组（默认 3 轮）；`reset` 用于脚本被强杀后的收尾 |
| `help` | 全部子命令与可选的环境变量 |

`fe:check`、`lint`、`audit` 与 CI（`.github/workflows/ci.yml`）调用的是 `scripts/checks/` 里的同一套脚本。

几个例子：

```bash
scripts/devenv.sh logs worker                    # 跟随 worker 的日志
scripts/devenv.sh e2e --project=firefox          # 只在 Firefox 上跑 E2E
scripts/devenv.sh redis-fault-test pause         # 只注入“Redis 挂起”这一种故障
scripts/devenv.sh exec "cd backend && pnpm exec jest resource-ticket.config"   # 只跑配置校验的单测
```

> [!IMPORTANT]
> 验收、崩溃恢复、故障注入、多副本验证与 E2E 共享模拟云模式等全局状态，只能串行运行。它们会在开发库中新建工单，演示前可以用 `scripts/devenv.sh demo --reset` 清理。

### 接口

完整的接口定义见 Swagger（`http://127.0.0.1:7001/api-docs`）。工单接口的前缀是 `/api/res/tickets`，都需要登录；业务错误沿用上游的约定，返回 HTTP 200 加业务码。

| 方法与路径 | 说明 |
| --- | --- |
| `GET /meta` | 当前用户的提交资格、数据范围、轮次上限、到期提醒天数与执行器状态 |
| `GET /mine`、`GET /approvals`、`GET /` | 我的申请、审批队列、工单追踪 |
| `GET /:id` | 详情：工单、审批、执行轮次与尝试、事件 |
| `POST /` | 提交，按 `clientRequestId` 幂等 |
| `PUT /:id`、`POST /:id/withdraw` | 修改、撤回，都要携带 `version` |
| `POST /:id/approve`、`POST /:id/reject` | 同意、驳回，都要携带 `version` |
| `POST /:id/retry` | 手动重试，携带 `expectedRound` |
| `POST /:id/reset-rounds` | 重置轮次（仅管理员，轮次用尽时可用），携带 `version` 与原因 |
| `GET /export`、`GET /export-logs` | 导出 CSV、导出记录 |
| `GET /api/res/ops/summary` | 运维概览（仅管理员与审计员）：各状态工单数、最久待审批时长、各活动状态最久的轮次、近 15 分钟失败的轮次、被暂停对账的轮次、即将到期与已到期数、在线 worker 与队列深度；只含计数、时长与编号 |
| `GET /api/res/ops/metrics` | 运行指标快照（仅管理员与审计员）：工单提交/开通结果计数、worker 最近一次对账统计及 API 进程 `rssBytes` / `heapUsedBytes` |

提交申请的请求体示例：

```json
{
  "spec": "medium",
  "osImage": "ubuntu-24.04",
  "durationDays": 14,
  "purpose": "订单服务联调环境：验证库存扣减与支付回调",
  "clientRequestId": "0b6f5f0e-3f3c-4b0e-9d67-2f0c1a7e5a11"
}
```

`spec` 可取 `small`（2 核 4G）、`medium`（4 核 8G）、`large`（8 核 16G）；`osImage` 可取 `ubuntu-24.04`、`debian-12`、`rocky-9`。`clientRequestId` 是打开表单时生成的 UUID：用同一个值再次提交相同内容，返回的是第一次创建的那张工单；内容不同则返回业务码 `2007`。

<details>
<summary><b>业务码</b></summary>

| 业务码 | 含义 |
| --- | --- |
| `2001` | 工单不存在或无权访问（两种情况不区分，避免泄露工单是否存在） |
| `2002` | 工单状态已变化 |
| `2003` | 内容已被更新（版本或轮次过期） |
| `2004` | 无权执行该操作 |
| `2005` | 不能审批本人提交的申请 |
| `2006` | 重试次数已达上限 |
| `2007` | 同一个提交编号被用于不同的内容 |
| `2008` | 申请人没有所属部门 |
| `2009` | 导出行数超过上限 |
| `2010` | 当前用户待审批（`PENDING_APPROVAL`）工单数量达到配额上限 |

</details>

## 工程要点

### 核心概念

| 概念 | 含义 |
| --- | --- |
| 工单 | 一次资源申请，从提交到开通完成或终止 |
| 执行轮次 | 审批通过后开始第 1 轮开通，每次手动重试再开一轮；一张工单最多 3 轮 |
| 尝试 | 一轮之内对开通接口的一次实际调用；每轮最多自动尝试 3 次 |
| 租约 | worker 调用开通接口之前在数据库里抢占的独占标记，带到期时间与唯一令牌，保证同一轮次同一时刻只有一个执行者 |
| 对账器 | worker 里的定时任务，按数据库状态找出停滞的轮次，补投任务或把它置为失败 |
| 开通接口与模拟云 | 开通接口指 worker 调用的“创建实例”接口；本仓库由 api 进程内的模拟云模块实现，支持幂等键与六种模式（含五种故障模式）；生产也可切换 `http` 外部驱动 |
| worker | 独立的执行进程，界面上显示为“执行器” |

### 问题、做法与验证

下面每一条都有对应的自动化测试或实验脚本，结果见[测试](#测试)。

| 关注的问题 | 做法 | 如何验证 |
| --- | --- | --- |
| **越权访问** | 数据范围（本人 / 本部门 / 全部）由服务端从数据库解析角色与部门：列表与导出在 SQL 层按范围过滤，详情与各项写操作先取工单再按同一规则判定。范围外与不存在统一返回 `2001`，不泄露存在性；判定顺序是范围、身份、状态、轮次 | 按路由的越权表（`backend/test/support/route-table.ts`）：集成测试核对控制器上的每条路由与访问方式都在表里；API 验收对运行中的 api 按 19 条路由逐角色（匿名、员工、主管、审计员、管理员与跨部门主管）请求（102 个权限用例，含分页回归共 103 条）；E2E 直接访问他部门工单详情 |
| **重复提交** | `(申请人, clientRequestId)` 唯一键，加规范化载荷的 SHA-256：同键同内容返回首单，同键不同内容返回 `2007` | 集成测试：并发 20 次提交只生成 1 张工单与 1 条提交事件；API 验收经真实 HTTP 复验同一场景 |
| **并发审批** | 所有状态迁移都是带条件的单条 `UPDATE`，影响 0 行即按当前状态解释冲突：用户操作以状态加 `version` 为条件（重试以当前轮次为条件），worker 与对账器的回写以“仍处于本轮开通中”为条件。审批记录按工单唯一 | 集成测试：两名主管并发 10 次同意夹杂 2 次驳回，恰好 1 次生效；API 验收经真实 HTTP 复验 |
| **重复消息与重复开通** | 三道防线：固定 jobId 去重；执行前以数据库时间抢占带唯一令牌的租约；开通接口按工单幂等键只创建一台实例 | API 验收：对已开通的轮次重复投递（同 jobId 与不同 jobId），不新增尝试与实例。集成测试：两个执行服务并发处理同一轮次，只有一个抢到租约并调用开通接口；同一幂等键只创建一台实例 |
| **失败可定位、可重试** | 每次尝试落库错误码与摘要；每轮最多自动尝试 3 次，两次重试之间指数退避 3 秒、9 秒；失败后可手动重试，总轮次（首轮加手动重试）上限为 3 | API 验收与 E2E：失败原因展示 → 把模拟云切回 `success` → 手动重试 → 已开通 |
| **worker 崩溃** | 数据库是状态权威，队列只是投递机制：租约过期、bull stalled 回收与对账器补投三者兜底，被打断的尝试标记为“中断” | `crash-test`：对 worker 执行 `kill -9`，重启后工单收敛到已开通，实例数为 1 |
| **多副本并存** | worker 可以运行多个副本：租约保证同一轮次同一时刻只有一个副本调用开通接口；对账器在行锁内复核，多个副本不会重复补投 | `multi-worker-test`：两个副本下，任务丢失的轮次各被补投恰好一次，抢同一轮次的重复任务被租约挡住（含跨副本），并发审批无重复；三轮 `kill -9` 其中一个副本，全部工单收敛到已开通且各一台实例。集成测试让两个对账器实例拿到同一批候选并发处理，每个候选只补投一次 |
| **Redis 故障** | 入队与对账补投都有等待上限（默认 3 秒）；入队失败不回滚业务，写事件后由对账器补投 | `redis-fault-test`：停机、挂起、撤销脚本权限三种注入。对账器持有行锁的情况：修复前，采样窗口结束时锁仍未释放，已持续 23 秒以上；修复后每次约 3.4 至 3.9 秒后回滚，即等待上限加事务开销（单环境两轮观测） |
| **时钟不一致** | 租约与下次自动尝试的时间都由数据库时间写入和比较 | 集成测试把应用时钟拨快 10 分钟，下次尝试时间仍按数据库时间落库 |
| **配置误用** | 启动时校验时序不变量（调用超时 &lt; 租约 &lt; 队列锁时长的一半，等等），不满足即拒绝启动；生产环境开启模拟云同样拒绝启动 | 配置单测；关键用例做过变异检查（去掉保护后用例失败） |
| **前端一致性与可访问性** | 详情页按请求序号丢弃先发后到的旧响应；页面元数据加载失败可页内恢复，重试后键盘焦点落到约定位置，并通过 `aria-live` 区域播报结果 | E2E 含详情页并发刷新与元数据恢复两组用例，前端单测覆盖移焦与播报逻辑；14 个 E2E 用例在 Chromium 复核通过（计划 002 首批 11 个用例完成 Chromium、Firefox、WebKit 三引擎验证） |

“一张工单最多只开通一次”有一个前提：开通接口支持幂等键。本仓库用模拟云实现并验证了这一点。

## 架构设计

### 运行拓扑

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

### 状态机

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

### 开通执行与恢复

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

## 测试

各层测试都通过 `scripts/devenv.sh <子命令>` 运行。

| 层次 | 覆盖内容 | 规模 | 子命令 |
| --- | --- | --- | --- |
| 后端单元测试 | 状态机、数据范围、动作资格、重试判定、CSV 转义、配置校验、SSRF、AES-GCM 凭据加密、外部 HTTP 驱动与指标服务 | 23 个套件、272 个用例（含上游原有 5 个套件） | `test` |
| 后端集成测试 | 真实 MySQL 与 Redis：并发、幂等、租约、对账、队列、模拟云、限流与二期安全加固 | 12 个套件、157 个用例 | `test:int` |
| API 验收 | 对运行中的 api 与 worker 发真实 HTTP：越权矩阵、幂等与并发、失败重试、重复投递、重置轮次、运维概览与全链路 | 7 个套件、115 个用例 | `acceptance` |
| 崩溃恢复 | 对 worker 执行 `kill -9`，以及任务投递丢失 | 2 个场景，可附带浏览器观察 | `crash-test` |
| Redis 故障注入 | 停机、挂起、撤销脚本权限、健康探针观察 | 4 种场景 | `redis-fault-test` |
| 优雅关闭与强杀 | 开通进行中对 worker 发送 SIGTERM 及 `docker stop -t 1` 强杀后对账恢复 | 2 种场景 | `sigterm-test` |
| 多副本验证 | 两个 worker 副本并存时的验证：任务丢失、租约竞争、并发审批，以及 `kill -9` 其中一个副本 | 对照组 1 轮、kill 组 3 轮 | `multi-worker-test` |
| 前端单元测试 | 业务码映射、轮询策略、元数据恢复与焦点、异步请求竞争与卸载取消 | 7 个文件、53 个用例（含上游原有用例） | `fe:check` |
| 浏览器 E2E | 全链路、刷新一致性、导出、越权、失败重试、重复点击、元数据恢复、并发刷新与运维概览 | 14 个用例（支持 Chromium / Firefox / WebKit） | `e2e` / `e2e:cross` |
| 生产容器与备份恢复 | 独立生产 Compose（Nginx + 非 root API/Worker）、错误配置拒绝启动、外部 HTTP 开通、备份校验与恢复 | 端到端演练 | `scripts/deploy.sh` |
| 小样本并发基准 | 并发 1 / 5 / 10 下幂等提交 P50/P95/RPS 与异步开通耗时、内存增量观测 | `benchmark/run-metrics.mjs` | `node benchmark/run-metrics.mjs` |

- 上表的数字来自实际运行记录，命令、提交号与输出摘录见[加固测试报告][doc-hardening-report]与 [MVP 测试报告][doc-mvp-report]。
- 报告把“已验证”“已验证但有缺陷”“仍未验证”分开写。文中的恢复时长、持锁时长都是**单次观测**，不是性能结论。
- 做过一次从零验证：在全新的虚拟机里从干净克隆执行 `setup`，再跑单元测试、集成测试、API 验收、前端检查、Chromium E2E 与崩溃恢复，全部通过，见加固测试报告第 9 节。
- 登录验证码由测试从 Redis 读取答案，产品代码里没有任何绕过开关。
- 上游代码的全量 lint 本身有错误（后端 17 个、前端 62 个，都在未改动的上游文件里）；本项目新增与修改的文件 lint 为 0。

## 仓库结构

| 路径 | 内容 |
| --- | --- |
| [`backend/`](backend) | NestJS 后端：上游 nest-admin 加本项目模块 |
| [`backend/src/modules/resource-ticket/`](backend/src/modules/resource-ticket) | 工单域：领域规则、实体、命令 / 查询 / 导出服务、开通队列、worker 执行服务与对账器 |
| [`backend/src/modules/mock-cloud/`](backend/src/modules/mock-cloud) | 模拟云：开通接口的本地实现，带幂等与六种模式（含五种故障模式） |
| [`backend/src/worker.ts`](backend/src/worker.ts) | worker 进程入口 |
| [`backend/src/migrations/`](backend/src/migrations) | 建表迁移与结构性种子迁移 |
| [`backend/test/`](backend/test) | 集成测试、API 验收、崩溃恢复与故障注入的阶段脚本 |
| [`frontend/`](frontend) | Vue 3 前端：上游 vue3-antdv-admin 加本项目页面 |
| [`frontend/src/views/resource-ticket/`](frontend/src/views/resource-ticket) | 我的申请、审批队列、工单追踪、工单详情 |
| [`frontend/src/api/resource-ticket/`](frontend/src/api/resource-ticket) | 类型化的接口封装 |
| [`e2e/`](e2e) | Playwright 用例与辅助 |
| [`devenv/`](devenv)、[`docker-compose.yml`](docker-compose.yml) | 隔离的开发环境（支持按 worktree / 端口隔离） |
| [`deploy/`](deploy)、[`scripts/deploy.sh`](scripts/deploy.sh) | 生产容器镜像（Nginx + 非 root API/Worker）、独立编排、迁移、备份与回滚脚本 |
| [`examples/`](examples) | 零依赖 Node 22 工单客户端 CLI 示例（`ticket-cli.mjs`） |
| [`benchmark/`](benchmark) | 并发 1/5/10 基准脚本（`run-metrics.mjs`） |
| [`scripts/devenv.sh`](scripts/devenv.sh) | 环境、构建与测试的统一入口 |
| [`docs/`](docs) | 架构说明、架构图表（Mermaid）、上线检查表、云部署调研、测试报告、演示指引与简历总结 |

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

统计口径：`git diff 2d1d4b6 c0dcae7` 的新增行，不含锁文件与截图。逐项清单见[架构说明][doc-architecture]第 14 节。

## 边界与已知限制

**没有做的事**

- 没有对接公有云真实账号计费环境，只支持一种资源与一级审批；外部 HTTP 开通驱动已在受控桩服务上验证。
- 仅在并发 1/5/10（每次 30 请求）小规模团队假设下做了真实基准测量，未做数百并发压测。
- 多副本只验证了 2 个 worker 副本、同一台虚拟机、每轮 20 张工单；更多副本、跨主机与长时间运行没有验证。
- 已完成生产容器构建与冷启动冒烟（含 Nginx 非 dev server 运行与备份恢复演练），但移动视口兼容与免费云托管（Render/Fly/TiDB/Upstash）实机部署尚未执行。
- 只在 Apple 芯片的 macOS 加 colima 上验证过，Linux 宿主机与 Docker Desktop 没有验证（CI 在 GitHub Linux runner 上验证构建与检查门禁）。

**已知的技术限制**

- “最多开通一次”依赖开通接口的幂等能力。对接真实云时，需要厂商支持幂等键，否则要先实现租约续期或围栏令牌。
- Redis 整库故障时，请求会先卡在上游的鉴权层（每个请求都读 Redis）；等待上限只覆盖鉴权之后的入队与对账补投。
- 审计事件的只追加约束在应用层保证，数据库层没有触发器或账号权限分离。
- 演示账号口令公开，环境密钥只适用于本机。

每一条的结论、证据与重新评估的触发条件，见[架构说明][doc-architecture]第 15 节。

## 文档

| 文档 | 内容 |
| --- | --- |
| [架构说明][doc-architecture] | 运行拓扑、数据模型、状态机、权限、并发控制、执行生命周期、对账器、接口清单、已知限制 |
| [MVP 实现计划][doc-mvp-plan] | 需求、关键技术决策、实现单元与验证契约 |
| [加固计划][doc-hardening-plan] | 残留风险的收口：Redis 有界等待、故障注入、跨浏览器验证等 |
| [MVP 测试报告][doc-mvp-report] | 各层测试的实际结果、验收条目对照、偏差与盲区 |
| [加固测试报告][doc-hardening-report] | 故障注入修复前后对比、跨浏览器运行记录、从零克隆验证、多副本验证 |
| [生产标准补齐报告][doc-prod-report] | 计划 003 生产就绪补齐与 U15 上线前清单验证记录 |
| [工程化基准实测报告][doc-metrics-report] | 并发 1/5/10 幂等提交与异步开通端到端 P50/P95、RPS 与内存实测 |
| [上线前检查表][doc-checklist] | 安全、可观测、备份恢复与免费云适配上线检查项 |
| [公有云与免费层部署调研][doc-cloud-research] | Render / Railway / Fly.io / Koyeb / TiDB / Upstash 条款核查与成本拆解 |
| [演示指南与操作流][doc-demo] | 端到端故障恢复与 CLI 演练步骤及脱敏终端回放 |
| [简历亮点与成果提炼][doc-resume-shine] | 三分类（已验证/受限条件/未来目标）成果台账与技术要点 |

## 贡献

欢迎通过 Issue 与 Pull Request 参与改进。本地开发、各层测试的选择与提交约定写在[贡献指南](CONTRIBUTING.md)里，下面是最常用的三件事。

### 报告问题

在 [Issues](https://github.com/createrW/qiyegd_platform/issues) 新建问题，并附上：

- 复现步骤、期望结果与实际结果；
- 提交号（`git rev-parse --short HEAD`）与运行环境（macOS 与 colima 的版本）；
- 相关日志，例如 `scripts/devenv.sh logs api` 或 `scripts/devenv.sh logs worker` 的输出。贴出之前请去掉口令与令牌。

### 功能建议

同样在 Issues 提出。请说明要解决的场景，以及现在的做法为什么不够。项目的范围见[边界与已知限制](#边界与已知限制)，超出范围的建议不一定会被采纳。

### 提交 Pull Request

1. 从 `main` 拉出分支，分支名用 `feat/…`、`fix/…`、`docs/…` 开头。
2. 改动行为时补上对应层次的测试，并运行与改动相关的那几层（见[测试](#测试)）。
3. 提交信息沿用仓库现有的格式 `类型(范围): 中文摘要`，例如 `fix(devenv): 修复虚拟机未运行时启动脚本直接退出`。
4. 在 PR 说明里写清改了什么、为什么改、怎么验证的；涉及界面的改动请附截图。
## 许可证

本项目以 [MIT 许可证](LICENSE) 发布。

`backend/` 与 `frontend/` 两个目录来自 MIT 许可的上游项目（见[与上游的关系](#与上游的关系)），原有的许可文件与版权声明保留在 `backend/LICENSE` 与 `frontend/LICENSE`。

## 致谢

- [nest-admin](https://github.com/buqiyuan/nest-admin)：后端底座，提供登录、RBAC、系统管理与 bull 基础设施。
- [vue3-antdv-admin](https://github.com/buqiyuan/vue3-antdv-admin)：前端底座，提供布局、动态路由、表格与表单组件。

两个项目均由 buqiyuan 以 MIT 许可发布。

<!-- 引用定义：正文里的截图与文档链接在这里集中定义 -->

[shot-my]: docs/assets/readme/my-tickets.png "我的申请"
[shot-approval]: docs/assets/readme/approval-queue.png "审批队列"
[shot-timeline-ok]: docs/assets/readme/timeline-provisioned.png "开通成功的事件时间线"
[shot-failed]: docs/assets/readme/detail-failed-retry.png "开通失败的工单详情"
[shot-timeline-failed]: docs/assets/readme/detail-timeline.png "开通失败的事件时间线"
[shot-track]: docs/assets/readme/track-audit.png "工单追踪"

[doc-architecture]: docs/architecture/resource-ticket-architecture.md
[doc-mvp-plan]: docs/plans/2026-11-27-001-feat-resource-ticket-mvp-plan.md
[doc-hardening-plan]: docs/plans/2026-11-27-002-feat-resource-ticket-hardening-plan.md
[doc-mvp-report]: docs/validation/2026-11-27-resource-ticket-mvp-test-report.md
[doc-hardening-report]: docs/validation/2026-11-27-resource-ticket-hardening-test-report.md
[doc-prod-report]: docs/validation/2026-11-28-production-readiness-test-report.md
[doc-metrics-report]: docs/validation/2026-12-01-engineering-metrics-report.md
[doc-checklist]: docs/operations/pre-launch-checklist.md
[doc-cloud-research]: docs/operations/cloud-deployment-research.md
[doc-demo]: docs/deliverables/demo-walkthrough.md
[doc-resume-shine]: docs/deliverables/resume-shine.md
