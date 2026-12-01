# 工程化实测指标报告（2026-12-01）

- **测试对象**：企业资源申请与工单中台（`qiyegd_platform`，分支 `feat/engineering-delivery`）
- **测算日期**：2026-12-01
- **方法论声明**：本报告严格区分**逻辑请求数（logicalRequests）**与 **HTTP 尝试数（httpAttempts）**，区分**成功 / 限流（429）/ 失败**；绝不将两个独立分布的 P95 直接相减；**全部数据均为受限小样本单机 VM 环境观测基线，不包装为长时稳态容量或生产 SLA 结论**。

---

## 1. 测试环境与工作负载规格

| 维度 | 实测环境参数 |
| --- | --- |
| 宿主机与虚拟化 | Apple Silicon macOS + Colima 0.10（profile `qiyegd`：4 vCPU aarch64、6 GiB RAM、40 GiB 磁盘、Swap 0） |
| 运行时与数据底座 | Node.js `v22.22.2`、MySQL `8.4.13`、Redis `7.4.12-alpine`（AOF 持久化）、Bull `4.16.5` |
| 并发档位与样本 | 并发 `c = 1 / 5 / 10` 三档；每场景每档预热 `warmup = 5` 次、正式采样 `logicalRequests = 30` 次；异步端到端 `provisionSamples = 5` |
| 被测隔离栈 | `qiyegd-int`（`http://127.0.0.1:17001/api`），模拟云处于 `success` 模式，1 个健康 Worker（`concurrency=4`） |
| 复现脚本 | [`benchmark/run-metrics.mjs`](../../benchmark/run-metrics.mjs) |

---

## 2. 核心实测指标汇总（并发 1 / 5 / 10）

### 2.1 HTTP API 与并发幂等写入延迟分布

| 场景 | 并发 | 逻辑/HTTP请求 | 成功率 / 429 / 失败 | 吞吐 (RPS) | P50 (ms) | P95 (ms) | P99 (ms) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `probe_healthz`（进程存活探针） | 1 | 30 / 30 | 100% / 0 / 0 | 730.03 | 1.15 | 2.90 | 3.23 |
| `probe_healthz` | 5 | 30 / 30 | 100% / 0 / 0 | 2786.37 | 1.48 | 2.95 | 3.18 |
| `probe_healthz` | 10 | 30 / 30 | 100% / 0 / 0 | 1498.13 | 6.64 | 9.38 | 10.34 |
| `probe_readyz`（MySQL+Redis 并发就绪） | 1 | 30 / 30 | 100% / 0 / 0 | 613.47 | 1.40 | 2.94 | 3.10 |
| `probe_readyz` | 5 | 30 / 30 | 100% / 0 / 0 | 2873.84 | 1.61 | 2.27 | 2.43 |
| `probe_readyz` | 10 | 30 / 30 | 100% / 0 / 0 | 1757.45 | 5.66 | 7.44 | 7.90 |
| `ticket_meta`（鉴权 + 范围 + Worker心跳） | 1 | 30 / 30 | 100% / 0 / 0 | 129.62 | 7.62 | 9.95 | 10.31 |
| `ticket_meta` | 5 | 30 / 30 | 100% / 0 / 0 | 493.32 | 9.67 | 12.41 | 13.30 |
| `ticket_meta` | 10 | 30 / 30 | 100% / 0 / 0 | 362.46 | 24.99 | 32.48 | 33.13 |
| `ticket_mine_list`（分页列表） | 1 | 30 / 30 | 100% / 0 / 0 | 72.50 | 11.58 | 26.48 | 28.31 |
| `ticket_mine_list` | 5 | 30 / 30 | 100% / 0 / 0 | 290.45 | 16.33 | 22.38 | 22.56 |
| `ticket_mine_list` | 10 | 30 / 30 | 100% / 0 / 0 | 270.62 | 34.30 | 46.78 | 48.90 |
| `idempotent_submit`（同 `clientRequestId` 去重） | 1 | 30 / 30 | 100% / 0 / 0 | 140.79 | 6.46 | 13.87 | 14.20 |
| `idempotent_submit` | 5 | 30 / 30 | 100% / 0 / 0 | 155.07 | 30.69 | 48.67 | 49.56 |
| `idempotent_submit` | 10 | 30 / 30 | 100% / 0 / 0 | 217.44 | 41.22 | 56.89 | 58.78 |
| `ticket_detail`（详情 + 审批/执行/事件聚合） | 1 | 30 / 30 | 100% / 0 / 0 | 184.68 | 5.25 | 8.07 | 8.10 |
| `ticket_detail` | 5 | 30 / 30 | 100% / 0 / 0 | 101.34 | 48.44 | 55.22 | 57.91 |
| `ticket_detail` | 10 | 30 / 30 | 100% / 0 / 0 | 133.66 | 71.32 | 87.39 | 93.72 |

- **幂等一致性验证**：3 档并发各 30 次同时使用相同 `clientRequestId` 调用 `POST /api/res/tickets`，均严格产生 **`1` 次新建（`replayed=false`）+ `29` 次重放（`replayed=true`）**，`distinctTicketIds.length === 1`（`100%`）。
- **异步开通端到端闭环（`async_e2e`，`logical=5`，`httpAttempts=20`）**：
  - 提交 → 审批 → Bull 投递 → Worker 抢占租约开通完成：成功率 **`100%`**（5/5 `PROVISIONED`），端到端延迟 **`P50 = 332.17 ms`**、**`P95 = 350.96 ms`**（轮询步长 `250 ms`）。

### 2.2 服务端进程内存增量（`/api/res/ops/metrics` 实测）

| 指标 | 压测前（Before） | 压测后（After） | 净增量（Delta） |
| --- | --- | --- | --- |
| API 进程 RSS | 191,733,760 B（182.85 MiB） | 224,370,688 B（213.98 MiB） | **+32,636,928 B（+31.13 MiB）** |
| API 进程 HeapUsed | 81,318,120 B（77.55 MiB） | 95,060,024 B（90.66 MiB） | **+13,741,904 B（+13.11 MiB）** |

### 2.3 部署生命周期与可靠性实测指标

| 指标类别 | 实测结果（单次/阶段观测） | 证据来源 |
| --- | --- | --- |
| 生产容器多阶段镜像体积 | `qiyegd/backend:prod` **728 MB**、`qiyegd/web:prod` **87.9 MB**（Node 22 slim + Nginx 1.27 alpine） | `phase7-prod-recovery.md` |
| 干净生产冷启动耗时（`deploy.sh up` + `migrate`） | 总计 **28 秒**（构建 68 秒，冷启动 `up` 25 秒 + 幂等复检 `migrate` 3 秒） | `phase7-prod-recovery.md` |
| 备份与无损恢复耗时 | MySQL+Redis 全量备份 **1 秒**（`SHA256SUMS` 5/5 OK），`restore` 恢复 **2 秒**（4 张核心表 100% 一致） | `phase7-prod-recovery.md` |
| 外部加密 HTTP Provider 开通延迟 | 生产态 AES-256-GCM 解密 + SSRF 校验 + 受控 HTTP 桩：**`p50 = 54 ms`** | `phase7-prod-recovery.md` |
| 慢响应/取消 IO 释放与分类 | Slowloris 200 头后慢字节挂起在 `providerTimeoutMs`（250ms 单测）内真正 `AbortController` 断连释放 socket 并归类为 `PROVIDER_TIMEOUT` | `http-cloud-provider.client.spec.ts` |
| 安全与越权负向拦截率 | 按路由越权矩阵 **102/102**（19 条路由全角色 + 7 个跨部门场景，含分页回归共 **103/103**）全部精准拦截/放行（`authz-matrix.acc-spec.ts`）；SSRF 元数据 `169.254.169.254` / DNS Rebinding / 重定向 / AES-GCM 篡改拦截单测 **100%** 通过 | `phase5-gate.md`、`ssrf-guard.spec.ts` |
| 故障恢复收敛观测 | Worker `SIGTERM` 优雅等待在途 5s 尝试后以 `143` 退出，重启后 `42 ms` 完成开通；`docker stop -t 1` 强杀（`137`）重启后 `9980 ms` 内对账收敛 | `phase5-gate.md` |

---

## 3. 局限性与未声称项

1. **非线上生产 SLA**：全部延迟与吞吐均在单台 Apple Silicon macOS Colima 4C/6GiB VM 上测得，且运行了约 30 秒级小样本，不可直接等价于公有云多节点线上 P99 或长时稳态容量，**不声称**线上 uptime、DORA 或真实用户量。
2. **模拟云 vs 真实云**：`benchmark/run-metrics.mjs` 测量的异步开通延迟基于本地 `MockCloudModule`（`p50=16ms` 级响应）；生产演练中的外部 HTTP 桩为内网容器桩（`p50=54ms`）。真实公有云创建 VM 通常需数秒至数十秒，属外部云厂商耗时而非本中台路由开销。
3. **跨栈并行内存约束**：当同一台 6 GiB 宿主机 VM 同时驻留 3 套容器栈时可用内存较紧张（这也是前期 `fe-check` 和 `pnpm@9.1.0 audit` 出现 OOM 信号的物理边界，已通过 `NODE_OPTIONS` 限堆与 `pnpm 10` 修复消除）。
