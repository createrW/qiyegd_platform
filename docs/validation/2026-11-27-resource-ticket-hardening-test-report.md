# 资源工单 MVP 加固测试报告（2026-11-27，计划 002）

本报告记录后继计划 `docs/plans/2026-11-27-002-feat-resource-ticket-hardening-plan.md` 的实测结论。前序 MVP 的测试结论见 `docs/validation/2026-11-27-resource-ticket-mvp-test-report.md`，本报告不重复。

记录原则：
- 所有结论都来自在隔离环境实际运行的命令。每节注明运行时的提交号。
- 恢复时长、持锁时长、请求耗时一律是**单次观测**，不代表典型值或上限。本报告不给出吞吐、容量或性能结论。
- “已验证”“已验证但有缺陷”“仍未验证”三种状态分开写。缺陷按计划 KTD7 分流，结果见“缺陷清单”一节。

## 1. 运行对象与环境

- **分支**：`feat/resource-ticket-mvp`。基线提交是 `bace176`。它与 `607105f` 只差新增的计划文件，代码完全相同。
- **环境**：项目专属的 colima profile `qiyegd`。docker 命令一律带 `DOCKER_CONTEXT=colima-qiyegd`，经 `scripts/devenv.sh` 执行。服务包括 mysql 8.4.13、redis 7.4.12、dev、api、worker、web，浏览器用例在 `mcr.microsoft.com/playwright:v1.65.1-noble` 容器里运行。
- **证据性质**：`transcribed` 加 `source-bound`。命令输出的摘录与当时的提交号一并记录；原始日志放在 `docs/validation/2026-11-27-hardening-logs/`。日志中不出现 Redis 口令与令牌。

## 2. 基线与前置核实（U1）

运行于提交 `bace176`。

### 2.1 全量 lint 基线

| 范围 | 命令 | 退出码 | 结果 |
| --- | --- | --- | --- |
| 后端 | `scripts/devenv.sh exec "cd /workspace/backend && pnpm exec eslint . -f json"` | 1 | 12 个文件，17 个错误，0 个警告 |
| 前端 | `scripts/devenv.sh exec "cd /workspace/frontend && pnpm lint"` | 1 | 37 个文件，62 个错误，26 个警告 |

- **后端**：文件清单与旧报告第 7 节逐一相同，见 `2026-11-27-hardening-logs/u1-be-lint-baseline.txt`。
- **前端**：旧报告只列了示例文件，这里补全为 37 个文件，见 `2026-11-27-hardening-logs/u1-fe-lint-baseline.txt`。其中 `resource-ticket` 与 `permCode` 相关文件出现 0 次。
- **验收口径**：本计划结束时，前后端全量 lint 的错误（及前端警告）所在文件集合必须是上述集合的子集。

### 2.2 执行期未知项核实

| 事项 | 结论 | 依据 |
| --- | --- | --- |
| bull 4.16.5 的客户端选项 | 普通客户端（`client`）直接 `new Redis(config)`，沿用 ioredis 默认值；阻塞客户端与订阅客户端把 `maxRetriesPerRequest` 设为 `null`；所有客户端 `enableReadyCheck: false` | 容器内 `node_modules/bull/lib/queue.js` 第 122–127 行与第 289–298 行 |
| ioredis 5.6.0 默认值 | 无 `commandTimeout`（命令可以无限期等待）、`enableOfflineQueue: true`、`maxRetriesPerRequest: 20`、`connectTimeout: 10000` | `node_modules/ioredis/built/redis/RedisOptions.js` |
| axios 1.8.4 的 `timeout` | Node 适配器用 `req.setTimeout(timeout)`，语义是 socket **空闲**超时，不是整体耗时上限。模拟云的超时模式在等待期间不发送数据，实际效果等同整体超时；逐字节慢速返回的真实厂商可能让单次调用超过 `providerTimeoutMs`。这不影响“不会重复开通”的结论，因为开通按工单幂等键去重 | `node_modules/axios/lib/adapters/http.js` 第 629–662 行 |
| MySQL 锁等待 | `innodb_lock_wait_timeout = 50`（秒）；`time_zone` 为 `SYSTEM`（CST） | `docker compose exec mysql mysql -e "select @@innodb_lock_wait_timeout, ..."` |
| `ACTIVE_EXECUTION_STATUSES` | `QUEUED`、`RUNNING`、`RETRY_WAIT` | `backend/src/modules/resource-ticket/domain/ticket-state-machine.ts` 第 57 行 |
| `test:int` 与运行栈的 Redis | 同一个 Redis 实例。集成测试用库 5，并在用例前 `flushdb`；运行栈与 API 验收用库 0 | `backend/test/support/test-redis.ts`、`api-client.ts`、`mock-mode.ts` |
| e2e 镜像中的浏览器 | `/ms-playwright` 含 `chromium-1255`、`chromium_headless_shell-1255`、`firefox-1572`、`webkit-2388` | `docker compose --profile e2e run --rm -T e2e sh -c 'ls /ms-playwright'` |
| 环境文件中的 `NODE_ENV` | 只有 `docker-compose.yml` 为 api 与 worker 设为 `development`；`devenv/bootstrap.sh` 与 `backend/.env*` 未设置 | `grep -rn NODE_ENV` |

**推论**：
- Redis 卡住时，bull 普通客户端的命令既不会超时，也不会立即失败：连接保持而无响应（`pause`）时会无限期挂起；连接断开（`stop`）时会进入离线队列，按重试次数等待。这证实了计划 KTD3 的前提：有界性必须由调用点提供。
- 等待上限 `RES_REDIS_OP_TIMEOUT_MS` 默认 3000，小于执行租约 7000，也远小于锁等待超时 50 秒。持有租约的执行者写结果时，如果被对账器的行锁挡住，最多等到对账器的等待上限结束，不会触发 50 秒的锁等待超时。因此保留“等待上限小于租约”作为启动时校验的时序不变量。
- 故障注入会影响同一实例上的集成测试，所以 `redis-fault-test` 与 `test:int`、`acceptance`、`crash-test` 必须串行。
