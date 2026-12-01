# 免费与低成本公有云部署调研报告（2026-12-01 最新条款核实）

> **调研基准日**：`2026-12-01`
> **评估目标架构**：`qiyegd_platform` 完整生产拓扑 = **NestJS API（Fastify + SSE/Socket.IO） + 独立常驻 Bull Worker（每 5s 心跳写 Redis + 每 15s 扫 MySQL 对账） + MySQL 8.4（InnoDB 行锁事务） + Redis 7.4（AOF 持久化 + Lua 脚本 + `BRPOPLPUSH` 阻塞消费） + Nginx 静态前端/反代**。
>
> **核心结论先行**：截至 `2026-12-01`，**不存在**“永久零费用、无需绑卡、且能 24/7 无休眠稳定运行本项目全部 4 类组件（尤其独立常驻 Worker + MySQL 8.4 + 持久化 Redis）”的公有云免费层组合。免费公有云仅适合托管静态前端或无状态演示 API；完整可验证生产闭环请优先采用本地/自托管 Docker 生产路径（[`deploy/docker-compose.prod.yml`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/deploy/docker-compose.prod.yml)）或低成本付费最小组合。

---

## 1. 技术栈对云平台的刚性资源约束

在对照各云厂商条款前，先明确本系统不可省略的运行时特征：

1. **独立常驻 Worker 进程（`dist/worker.js`）**：
   - 使用 Bull 4.16.5（依赖 `ioredis` 长连接与 `BRPOPLPUSH`/`BLMOVE` 阻塞弹出、每 5s `stalledInterval` 检查、`EVALSHA` Lua 脚本）；
   - [`WorkerHeartbeatService`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/modules/resource-ticket/worker/worker-heartbeat.service.ts#L84-L100) 每 5 秒执行一次 `MULTI/EXEC`（写 3 个键 + 读取 `queue.jobCounts()`）并刷新 `/tmp/res-worker-heartbeat`；
   - [`ProvisionReconcilerService`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/modules/resource-ticket/worker/provision-reconciler.service.ts#L104-L108) 每 15 秒轮询 MySQL `res_ticket_execution`。
   - **约束影响**：任何“不支持 Worker 类型”、“空闲自动休眠（Scale-to-Zero）”或“按 Redis 命令数严格超低封顶”的免费层都会直接打断对账与心跳，或数天内耗尽月度额度。
2. **MySQL 8.4 兼容性与行锁语义**：
   - 使用 TypeORM 0.3 `SELECT ... FOR UPDATE` 悲观写锁（`execution -> ticket` 统一锁序）、`NOW(3)` 与 `DATE_ADD(NOW(3), INTERVAL ... DAY/MICROSECOND)`、`ER_DUP_ENTRY`/`1213`/`1205` 错误码识别。
   - 替换成 PostgreSQL 需重写迁移与数据库时钟/锁错误码适配；替换成 MySQL 兼容分布式库（如 TiDB）则必须单独实测验证 2PC 悲观锁与空闲断连行为。
3. **Redis 7.4 持久化与脚本权限**：
   - Bull 队列重度依赖 Redis Lua 脚本（`EVAL`/`EVALSHA`）、阻塞命令及 AOF 持久化（重启不丢队内任务），同时上游 `JwtAuthGuard` 在每次认证请求均访问 Redis 黑名单与 `pv`。

---

## 2. 主流云平台与免费托管数据层条款逐项核查（2026-12-01）

### 2.1 应用与全栈容器托管平台

| 平台 | 官方条款与定价来源 | 免费额度与关键限制 | 对本项目（API + 常驻 Worker）的适配判定 |
| --- | --- | --- | --- |
| **Render** | [Pricing](https://render.com/pricing)<br>[Free Tier Docs](https://render.com/docs/free)<br>[Background Workers](https://render.com/docs/background-workers)<br>[Key Value](https://render.com/docs/key-value) | - **Free Web Service**：每工作区 **750 小时/月**，512 MB RAM / 0.1 CPU；**15 分钟无入站 HTTP/WS 流量自动休眠（spin down）**，新请求冷启动约 **1 分钟**。<br>- **Background Workers**：**Free 层完全不支持 Worker 服务**，必须使用付费实例（Starter $7/月起）。<br>- **Render Key Value (Valkey/Redis)**：Free 仅 **25 MB** RAM、50 连接，**无磁盘持久化**。<br>- **Render Postgres**：Free 仅 1 GB 且 **创建 30 天后过期**（+14 天宽限期后永久删除），且非 MySQL。 | **不适配完整部署**：1）无法免费运行独立常驻 Worker；2）即使把 Worker 合进 Web Service，15 分钟无入站 HTTP 也会休眠导致心跳与对账停摆；3）Free Key Value 25 MB 无持久化一旦重启即丢失队列状态；4）无托管 MySQL。 |
| **Railway** | [Pricing](https://railway.com/pricing)<br>[Free Trial & Free Plan](https://docs.railway.com/reference/pricing/free-trial)<br>[Plans](https://docs.railway.com/reference/pricing/plans) | - **Trial（新账号）**：无需绑卡，30 天内一次性 **$5 额度**。<br>- **Free Plan（永久）**：$0/月（无需绑卡），每月仅含 **$1 用量额度**（不结转），最多 1 项目 3 服务、单服务上限 1 vCPU / 0.5 GB RAM、0.5 GB 卷；**5–10 分钟无出站/入站流量自动休眠**。<br>- **Hobby Plan**：**$5/月**（含等额 $5 用量抵扣，超出按秒计费：CPU ~$20/vCPU/月、RAM ~$10/GB/月、Volume $0.15/GB/月、Egress **$0.05/GB**），支持不休眠常驻。 | **Free Plan 不可长期运行常驻 Worker**：Worker 每 5s 写 Redis + 每 15s 扫 MySQL 的持续流量会阻止 App Sleeping，使 API+Worker+DB+Redis **24/7 持续扣费**，按秒费率会在数日内耗尽 **$1/月** 免费额度并停机。<br>**Hobby $5/月** 可作为最小付费入口，但多容器合集实际月账单通常 > $5（见第 3 节）。 |
| **Fly.io** | [Fly.io Pricing](https://fly.io/docs/about/pricing/)<br>[Legacy Hobby Plan Notice](https://fly.io/docs/about/pricing/#legacy-hobby-plan) | - **无永久免费层**：原 Hobby 免费额度已于 **2024-10-07** 起对新账号停止；新账号仅极短试用（2 小时机器运行时或 7 天）后即转 **Pay-As-You-Go**。<br>- **最低常驻 VM**：`shared-cpu-1x`（**256 MB RAM**）在最低价区（如 us-east）24/7 运行约 **$2.19/月**；停机不计算力，但 RootFS 与 Persistent Volume 均按 **$0.15/GB/月** 计费。<br>- **IP 与流量**：共享 IPv4 免费，独立 IPv4 **$2.00/月**；出网流量北美/欧洲 **$0.02/GB**，亚太 **$0.04/GB**。 | **零成本不可行，低成本可控**：256 MB 对 NestJS + TypeORM 偏紧（易 OOM，通常需 512 MB 约 $3–4/月/台），API + Worker + 数据卷组合需按实际秒级用量付费，无法零费用运行。 |
| **Koyeb** | [Pricing](https://www.koyeb.com/pricing)<br>[Run & Scale Pricing](https://www.koyeb.com/docs/run-and-scale/pricing)<br>[Billing FAQs](https://www.koyeb.com/docs/faqs/billing) | - **Free Instance**：每组织 **1 个**（512 MB RAM / 0.1 vCPU / 2 GB SSD，仅限法兰克福/华盛顿区），1 小时无入站流量自动 **Scale-to-Zero**。<br>- **Worker 限制**：**免费层明确禁止部署 Background Worker 服务**，Worker 仅限 Eco/Standard 等付费实例。<br>- **绑卡要求**：注册免费层需绑定信用卡以防滥用，触发 **$29 预授权冻结**（平台立即撤销，发卡行解冻入账需 **7–21 天**）。 | **不适配**：1）明确禁止 Free 层跑 Worker；2）强制信用卡 $29 预授权；3）1 小时无流量缩容至零且仅有 1 个免费实例名额，无法承载双进程全栈架构。 |

---

### 2.2 外置免费托管数据库与 Redis 评估

| 数据服务 | 官方条款与定价来源 | 免费额度与约束 | 本项目兼容性与量化消耗评估 |
| --- | --- | --- | --- |
| **TiDB Cloud Starter**（原 TiDB Cloud Serverless） | [Pricing Details](https://www.pingcap.com/tidb-cloud-pricing-details/)<br>[Starter Limits](https://docs.pingcap.com/tidbcloud/tidb-cloud-starter-limits/) | - **无需信用卡**，每组织最多 **5 个**免费实例。<br>- 单实例每月免费额度：**5 GiB 行存 + 5 GiB 列存 + 50M Request Units (RUs)/月**（组织总池上限 25 GiB / 250M RUs）。<br>- 超额后拒绝新连接或限流；并发连接上限 400；AWS 公网入口空闲连接约 **340 秒**断开，不支持 `SKIP LOCKED` 与 VPC Peering。 | **可用作实验/轻量替代，但非原生 MySQL 8.4**：<br>1. 本项目当前使用 `SELECT ... FOR UPDATE` 而未用 `SKIP LOCKED`，Wire 协议兼容；但分布式 2PC 悲观锁在并发更新行与外键隐式父表锁上的行为与单机 InnoDB 存在差异；<br>2. 对账器每 15s 扫描约产生 ~260 万次/月基础查询，在低并发（1–20 人）下通常落在 **50M RUs/月** 内，但正式使用前必须在 TiDB Starter 上完整重跑 TypeORM 迁移与 `test:int`；<br>3. 需为 TypeORM 连接池配置短空闲回收与断线重试以应对 340s 空闲断连。 |
| **Upstash Redis** | [Upstash Pricing](https://upstash.com/pricing/redis)<br>[Pricing Docs](https://upstash.com/docs/redis/overall/pricing)<br>[BullMQ on Upstash](https://upstash.com/docs/redis/sdks/ts/ratelimit/overview) / [Connections](https://upstash.com/docs/redis/features/restapi) | - **无需信用卡**，Free Tier：**1 个库**、**250 MB 存储**、**500,000 commands/月**、10 GB/月流量、最高 10,000 cmd/s。<br>- 支持标准 TCP（`ioredis`、`BRPOPLPUSH`/`BLMOVE`、`EVALSHA`）；REST API 不支持阻塞命令。<br>- 超出 500k commands/月后请求被拒，Upstash 文档明确提醒 Bull/BullMQ 类持续轮询队列建议采用固定月费套餐而非按命令计费。 | **高风险：Bull + 心跳会快速耗尽 500k/月免费额度！**<br>量化测算（仅单个空闲 Worker）：<br>- 心跳（每 5s）：`MULTI` + `SET`×3 + `EXEC` + `queue.jobCounts()`（约 6–8 条命令），每分钟 ≈ **84–120 commands**，仅心跳每月即消耗 **~360,000–520,000 commands**；<br>- 叠加 Bull `stalledInterval: 5000ms`（每 5s `EVALSHA` 扫描）、`BRPOPLPUSH` 阻塞超时重连及 `JwtAuthGuard` 每次 HTTP 请求 `GET blacklist` + `GET pv`：单月空载即可突破 **1,000,000+ commands**！<br>**结论**：500k 免费额度在 **7–14 天内即耗尽**，不可用于 24/7 常驻 Bull Worker。 |

---

## 3. 费用结构拆解：应用托管 vs DB/Redis 存储 vs 出网与观测

部署一套完整可运行的 `qiyegd_platform`（1–20 名用户，日请求 100–500 次），成本必须拆分为四部分单独核算：

| 费用维度 | 免费公有云受限边界 | 最小可用付费公有云方案（估算） | 本地 / 自有宿主机 Docker 完整路径 |
| --- | --- | --- | --- |
| **1. 应用托管**（API + 独立 Worker + Web 静态） | 静态前端可免费放 Cloudflare Pages / Vercel；Render/Koyeb Free 均禁 Worker 且休眠；Railway Free $1 额度会在数日内被常驻 Worker 耗尽 | - **单台低配 VPS（1C2G / 2C2G）Docker Compose**：约 **$5–$10/月**<br>- **Railway Hobby**：$5 基础费 + API/Worker 24/7 常驻计费约 **$6–$10/月**<br>- **Fly.io**：API(512MB) + Worker(256–512MB) 约 **$5.5–$8/月** | **¥0 云账单**（直接运行 [`deploy/docker-compose.prod.yml`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/deploy/docker-compose.prod.yml)） |
| **2. DB & Redis 存储与计算** | - TiDB Starter：5 GiB + 50M RUs/月（$0，但非原生 MySQL 8.4）<br>- Upstash Redis：500k cmd/月（**不抗 Bull 心跳/轮询，半月内耗尽**）<br>- Render Key Value：25 MB 无持久化 | - 若同机 Docker 自建 MySQL 8.4 + Redis 7.4 AOF：含在 VPS **$0** 额外软件费（仅占内存与磁盘）<br>- 若用托管：TiDB Starter（$0）+ Upstash Pay-As-You-Go / 固定套餐（$10+/月）或 Railway 内置卷 | **¥0 云账单**（命名卷 `mysql_data` + `redis_data` + `scripts/deploy.sh backup/restore`） |
| **3. 网络出网与公网 IP** | 免费层通常共享出网并限制 10–100 GB/月 | - Fly.io 独立 IPv4 $2/月、出网 $0.02–$0.04/GB<br>- Railway 出网 $0.05/GB<br>- VPS 通常自带 1 IPv4 + 1–2 TB 月流量 | 仅本地 `127.0.0.1` 或内网访问（出网 ¥0） |
| **4. 观测、日志与备份存储** | 免费平台日志通常仅保留 1–7 天且无持久化指标库 | 容器日志轮转（`LOGGER_MAX_FILES=14`）+ 对象存储备份（几 GB 约 <$0.1/月）；自建 Prometheus/Grafana 另需 ~512MB RAM | 本地 `.artifacts/backups/` 归档 + `/api/res/ops/summary` + `/api/res/ops/metrics` |

---

## 4. 选型建议与落地边界总结

1. **禁止虚构“永久零费用全栈方案”**：因本项目包含**独立常驻 Bull Worker + 5 秒心跳/对账 + MySQL 行锁事务 + AOF Redis**，任何宣称在 Render / Koyeb / Railway Free / Upstash Free 上“永久免费且 24/7 稳定无休眠运行全栈”的方案均违背平台 2026-12-01 官方条款。
2. **推荐交付与验证路径（路线 B 默认）**：
   - **本地 / 自有机器交付与验收**：使用 [`deploy/docker-compose.prod.yml`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/deploy/docker-compose.prod.yml) + [`scripts/deploy.sh`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/scripts/deploy.sh)，完整运行 Nginx 同源反代、非 root `node` 生产镜像、`NODE_ENV=production`（禁用 `MOCK_CLOUD_ENABLED`）、MySQL 8.4 与 Redis 7.4 AOF 及备份恢复闭环。
   - **最小可用公有云上云路径（如确需公网可访问）**：优先选择 **1 台 2C2G（或 2C4G）低成本 VPS（约 $5–$12/月）+ HTTPS 反向代理**直接运行 `deploy/docker-compose.prod.yml`；它既消除了 Upstash 命令计费与休眠冷启动问题，也避免了 TiDB 分布式锁兼容性差异，且整体月成本低于拆分使用多个托管 PaaS 付费套餐。
   - **免费公有云仅限受限演示边界**：若仅用于静态前端演示或短时展示 HTTP API（关闭真实异步开通或接受休眠/手动唤醒），可将前端部署在静态托管（如 Cloudflare Pages）并配置后端演示源，但必须在说明中显式标注 **Worker 离线与队列不可用边界**。
