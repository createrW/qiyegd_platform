# 合成数据端到端 Demo 演示手册与 2–3 分钟讲解稿

本文档对应工程交付最终演示材料，所有操作均在**完全隔离的本地环境**通过合成演示数据（`demo --reset`）运行，涵盖 **价值主张 → 双 Provider 驱动 → 正常请求与幂等重放 → 故障注入 → 日志/指标定位与恢复 → 实测性能基线**。

---

## 1. 一键启动、运行与清理命令

> 注意：以下隔离环境变量示例用于在保留主仓库默认栈的同时独立演示；单仓库直接克隆运行只需省略 `QY_*` 参数直接运行 `scripts/devenv.sh setup` 与 `scripts/devenv.sh demo --reset`。

```bash
# 1. 启动并初始化开发环境（首次约 7 分钟，已建栈数秒完成）
scripts/devenv.sh up

# 2. 生成 5 张标准状态合成工单（待审批、已撤回、已驳回、已开通、开通失败）
scripts/devenv.sh demo --reset

# 3. 执行薄客户端 CLI 全流程演示（需要临时登录获取 bearer token，演示账号口令 Qy123456）
#    先参考 examples/README.md 使用 login 子命令获取令牌再导出 RES_API_TOKEN 等变量：
node examples/ticket-cli.mjs demo-flow \
  --base-url http://127.0.0.1:${QY_API_PORT:-7001}/api \
  --spec medium --os-image ubuntu-24.04 --days 7 --purpose "合成Demo：订单压测机"

# 4. 运行并发 1/5/10 基准测试（输出精简摘要）
node benchmark/run-metrics.mjs \
  --base-url http://127.0.0.1:${QY_API_PORT:-7001}/api \
  --username a_emp1 --password Qy123456 \
  --approver-username a_mgr --approver-password Qy123456 \
  --admin-username auditor --admin-password Qy123456 \
  --redis-host 127.0.0.1 --redis-port ${QY_REDIS_PORT:-16379} \
  --redis-password "${QY_REDIS_PASSWORD:-qiyegd_dev_redis}" \
  --concurrency 1,5,10 --requests 30 --warmup 5 --provision-samples 5

# 5. 停止与重置（不清理默认卷则保留数据；彻底重来用 demo --reset 或 down）
scripts/devenv.sh demo --reset
scripts/devenv.sh down
```

---

## 2. 真实界面截图与终端实录走查

### Step 1：员工端提交与幂等去重
- 员工 `a_emp1` 在 Web 表单选择 `4 核 8G / Ubuntu 24.04 / 14 天` 并提交（表单初始化生成的 UUID `clientRequestId` 随请求提交；若在 CLI 或前端重复提交同 UUID + 同内容，服务端按 `(applicant_id, client_request_id)` 唯一键与规范载荷 SHA-256 返回首单并标 `replayed=true`，内容不同则返回 `2007`；超过单用户待审配额 `RES_MAX_PENDING_PER_USER=50` 返回 `2010`）。

![新建申请表单](../assets/readme/ticket-form.png)
![我的申请列表](../assets/readme/my-tickets.png)

### Step 2：部门主管按等待时长审批（服务端 DEPT 数据范围）
- 主管 `a_mgr` 登录后进入“审批队列”：只能看到**本部门其他成员**待审批申请，按等待时长从久到近排序；若跨部门主管 `b_mgr` 或申请人本人尝试越权审批，服务端直接按数据库角色与部门快照返回 `2001` / `2005`。

![审批队列：按等待时长排序](../assets/readme/approval-queue.png)

### Step 3：双 Provider 架构与正常开通结果展示
- **Mock 驱动（默认开发测试）** vs **HTTP 外部驱动（`RES_PROVIDER_DRIVER=http`）**：在生产编排下关闭 `MOCK_CLOUD_ENABLED`，由 `HttpCloudProviderClient` 从 `RES_MASTER_KEYS` 解密 AES-256-GCM 密文凭据 `enc:v1:...`，通过 `SsrfGuard`（禁止重定向、校验 DNS 全记录拦截私网/环回/`169.254.169.254` 元数据）与墙钟级 `AbortController` 超时调用外部接口，按工单级幂等键 `ticket-<id>` 开通。
- 开通成功后详情页展示实例 ID、内网 IP、剩余有效期及只追加审计时间线：

![工单详情：已开通与执行轮次](../assets/readme/detail-provisioned.png)
![事件时间线：已开通](../assets/readme/timeline-provisioned.png)

### Step 4：注入故障 → 日志与指标诊断 → 自动/手动恢复
- 查看 `demo --reset` 在 `fail` 模式（HTTP 503）下生成的失败单（实录 ID `#447`）：自动尝试 3 次指数退避后置为 `PROVISION_FAILED`。
- 打开详情页可见每次尝试耗时、错误码 `PROVIDER_UNAVAILABLE` 与重启时间线；切换到 `success` 模式后点击“重试开通”，Worker 迅速完成第 2 轮开通。

![工单详情：开通失败与重试入口](../assets/readme/detail-failed-retry.png)
![事件时间线：失败原因与退避记录](../assets/readme/detail-timeline.png)

- 同时可在服务端脱敏 CLI 终端实录 [`demo-terminal-session.txt`](./demo-terminal-session.txt) 中查看真实观测链路：
  - `GET /api/res/ops/metrics` 与 `ResLog` 白名单结构化日志（`event=attempt.succeeded ticketId=447 executionId=339 ...`）；
  - 审计员全局追踪面板（含到期提示与执行器在线状态）：

![工单追踪：审计员视角](../assets/readme/track-audit.png)

---

## 3. 2–3 分钟面试 / 展示讲解稿（可直接照讲）

> **0:00 – 0:30（业务痛点与定位）**
> “这是一个面向 1–20 人团队的企业资源申请与工单中台，解决申请流转靠群聊表格导致的‘重复开通、越权审批、任务丢失无人知’三个核心痛点。系统采用路线 B——共享领域核心加独立 API/Worker 双进程与 Web/CLI 薄外壳，技术栈为 NestJS 11 (Fastify) + TypeORM/MySQL 8.4 + Redis/Bull + Vue 3。”
>
> **0:30 – 1:15（一致性与并发核心设计）**
> “架构上我坚持‘MySQL 是状态权威，Redis/Bull 只是投递机制’。客户端提交带 `clientRequestId` 与载荷哈希；所有审批与修改都走单条带 `version` 条件更新与 `execution -> ticket` 统一行锁序的死锁重试事务。事务提交后才投递队列；Worker 抢占数据库时钟租约并持工单级幂等键 `ticket-<id>` 调用开通接口。哪怕 Worker 被 `kill -9` 或 Redis 停机/挂起，后台对账器每 15 秒用 3 秒有界超时扫描补投，坏数据连续失败 5 次自动隔离为 Quarantined，不会卡住整条恢复链路。”
>
> **1:15 – 2:00（四要素工程加固：Security / Trace / Deploy / Eval）**
> “在生产工程化上我补齐了四个支柱：第一，安全上为外部 HTTP Provider 实现了 AES-256-GCM 密钥轮换 Vault、防 DNS Rebinding 与禁 `169.254.169.254` 元数据的 SSRF 护栏、以及墙钟级 `AbortController` 取消与 64KB 响应封顶；第二，可观测上输出单行白名单 `ResLog` 与低基数 `/api/res/ops/metrics`；第三，部署上构建了多阶段非 root 生产镜像、Nginx 同源反代与支持 SHA-256 校验的无损备份恢复脚本 `deploy.sh`（实测冷启动 28s、恢复 2s）；第四，评测上覆盖了 272 个后端单测、157 个集成测试、115 个 API 路由越权验收、3 引擎 E2E 以及崩溃/Redis/SIGTERM 故障实验。”
>
> **2:00 – 2:30（实测指标与边界诚实）**
> “在并发 1/5/10 的本地基准测试中，30 并发同键提交实现 100% 单工单幂等（P50 41.22ms），提交到异步开通端到端 P50 为 332ms、无 429 与失败；同时我也如实列出当前边界与上线前置清单，包括上游模板高危依赖升级计划、Redis 整库不可用时鉴权守卫的快速失败权衡，以及无永久零费用全栈云的成本测算。”
