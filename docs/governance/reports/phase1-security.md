# Phase 1 安全审计报告（T1-SEC）

- **任务 ID**：`T1-SEC`
- **基线 SHA**：`95a8e4e752321e993395ba4c22b7e4b60fe2f119`
- **审计范围**：`/Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration`（分支 `feat/engineering-delivery`），只读源码与基线证据审计
- **红线声明**：
  1. 严格区分**项目自有模块问题**（`resource-ticket`、`mock-cloud`、自有脚本与 CI 配置）与**上游底座债务/上线前置清单项**（`nest-admin` / `vue3-antdv-admin` 底座文件，遵循“尽量不改上游文件”原则）。
  2. 本报告严禁出现任何明文口令、密钥、JWT 或 Token 原文。
  3. 只读审计期间未修改除本报告外的任何文件，未执行破坏性操作。

---

## 1. 审计总览与安全态势摘要

| 维度 | 总体评价 | 自有模块现状 | 上游底座现状 | 关键发现编号 |
| --- | --- | --- | --- | --- |
| 外部 Provider / SSRF / IO 取消 | **高风险（P0/P1）** | 仅有模拟云实现 `CloudProviderClient`，直接接入真实 HTTP 服务时缺少 SSRF、重定向阻断、DNS Rebinding、硬墙钟 `AbortController` 取消与原始报错脱敏 | `getIpAddress` 直接拼接未校验 IP 发起外连 | `SEC-01`、`SEC-03`、`SEC-04`、`SEC-10` |
| 凭据保管与轮换（`MOCK_CLOUD_TOKEN` 等） | **中高风险（P1）** | 已有长度校验、常量时间比对及 `NODE_ENV=production` 禁开；缺双令牌轮换窗口与外部凭据加密落库机制 | `OSS_*` / `SMTP_*` / DB 口令明文环境变量；`backend/.env` 被 Git 跟踪 | `SEC-02`、`SEC-14` |
| 身份认证与 JWT / Redis 黑名单 | **中高风险（P1，上游债务）** | 已加固：`assertStrongSecret`、强制 `hasIssuedAccessToken` 查库防伪造密钥签发 | `login()` 将 `pv` 重置为 `1` 致改密防线可被绕过；`ignoreExpiration: isDev`；Redis 故障阻断守卫；近过期登出 `EX<=0` 隐患；公开注册接口无验证码与限流；MD5 加盐口令 | `SEC-06`、`SEC-07` |
| RBAC 与服务端数据范围越权 | **自有模块良好 / 上游有缓存缺陷** | 已加固：`RbacGuard` 查库覆盖角色、`TicketActorService` 实时查部门、SQL/领域双层 `SELF/DEPT/ALL` 校验与 `route-table` 越权矩阵 | `rbac.guard.ts:62` `??` 回源查库为死代码；`menu/online` 使用 `redis.keys('*')`；`/api/serve/stat` 仅需 `@AllowAnon` | `SEC-08` |
| CSV 导出注入 | **低中风险（P2）** | 已防护首字符公式前缀与 `SELF` 导出拦截；缺少前导空白/换行后公式字符与 `nosniff` 响应头 | — | `SEC-05` |
| 日志与错误响应脱敏 | **自有良好 / 上游与透传缺口** | `ResLog` 与 `ReadyzMiddleware` 严格白名单脱敏；但 `ProviderError` 直接透传远程响应摘要落库与回显 | `AllExceptionsFilter` 非生产/4xx 细节边界、`LoggingInterceptor` 在开发态打印含 query token 的 URL | `SEC-04`、`SEC-10` |
| 前端 XSS / CSRF / CORS | **中高风险（P1，上游债务）** | `views/resource-ticket/` 均使用安全插值，无 `v-html`/`innerHTML` | 后端 `origin: '*'` + `credentials: true`；`helmet` 已安装未启用；`netdisk/manage.vue` `v-html` XSS、`Icon.vue` `insertAdjacentHTML`；`localStorage` 存 JWT 与锁屏 MD5；SSE Query 传 Token | `SEC-11`、`SEC-12` |
| 依赖漏洞与 Secrets 扫描 | **高危基线债务 + 扫描已落地** | `audit-baseline.sh` + `.gitleaks.toml`（规则级精确放行）+ CI 每周扫描已建立 | 生产依赖存在后端 102 条（7 严重/95 高危）、前端 4 条（4 高危）基线漏洞 | `SEC-13`、`SEC-14` |

### 风险统计
- **P0（阻断级）**：1 项（`SEC-01`）
- **P1（高危/上线前必须处置）**：9 项（`SEC-02`、`SEC-03`、`SEC-04`、`SEC-06`、`SEC-07`、`SEC-09`、`SEC-11`、`SEC-12`、`SEC-13`）——注：`SEC-06`/`07`/`09`/`11`/`12`/`13` 属上游底座债务或上线前置清单项
- **P2（中低危/增强项）**：4 项（`SEC-05`、`SEC-08`、`SEC-10`、`SEC-14`）

*(注：共 14 项发现：P0 ×1，P1 ×9，P2 ×4；其中项目自有模块 5 项，上游底座及基线/配置 9 项。)*

---

## 2. 专题核实：外部 `CloudProvider` 接入真实 HTTP 服务的核心安全缺口

根据任务特别核实要求，针对 `backend/src/modules/resource-ticket/worker/cloud-provider.client.ts` 与 `backend/src/modules/resource-ticket/resource-ticket.config.ts` 进行逐项拆解：

1. **SSRF（DNS Rebinding / IPv6 / 重定向 / Cloud Metadata）缺口**：
   - **现状**：`CloudProviderClient` 通过 `axios.create({ baseURL: config.mockCloud.baseUrl, timeout: config.providerTimeoutMs, validateStatus: () => true })`（`cloud-provider.client.ts:71-75`）发起请求，`TicketWorkerModule`（`ticket-worker.module.ts:28`）将其绑定为唯一的 `CloudProvider` 实现。
   - **缺口清单**：
     - **协议与目标校验缺失**：`loadResTicketConfig`（`resource-ticket.config.ts:101`）对 `baseUrl` 未限制协议必须为 `https:`（允许 `http:` 等），未校验目标主机名/IP 是否属于回环（`127.0.0.0/8`、`::1`）、私有网段（`10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`、`fc00::/7`）、链路本地与云元数据地址（`169.254.169.254`、`fe80::/10`、`fd00:ec2::254`）或 IPv4-mapped IPv6（`::ffff:169.254.169.254`）。
     - **HTTP 重定向未禁止**：`axios.create` 未设置 `maxRedirects: 0`。Axios 的 `follow-redirects` 适配器在 `validateStatus` 之前拦截 `301/302/303/307/308`，允许最多 5 跳重定向。若外部端点被劫持或误配，返回 `302 Location: http://169.254.169.254/...` 或内网服务地址，worker 会直接跟随访问内网并可能泄露/转发请求头。
     - **DNS Rebinding 防护缺失**：未使用自定义 `http.Agent`/`https.Agent` 的 `lookup` 回调在建立 socket 前对解析到的全部 A/AAAA IP 进行白/黑名单校验并固定连接 IP，无法防御短 TTL 的 DNS 重绑定攻击（在未来扩展多云或可配置 Provider Endpoint 时尤为致命）。
     - **响应大小未限流**：未设置 `maxContentLength` 与 `maxBodyLength`，恶意或异常响应体可导致 worker 内存耗尽（OOM）。

2. **凭据加密存储与轮换缺口**：
   - **现状**：`MOCK_CLOUD_TOKEN` 为单一明文环境变量（`resource-ticket.config.ts:100`）；`mock-cloud.settings.ts:14-20` 使用 `sha256` 摘要 + `timingSafeEqual` 防时序攻击；`assertMockCloudConfig` 要求长度 ≥ 32 且 `NODE_ENV !== 'production'`。
   - **缺口清单**：
     - **无双令牌/多版本密钥轮换窗口**：`MockCloudSettings`（`mock-cloud.settings.ts:5`）与 `CloudProviderClient`（`cloud-provider.client.ts:82`）仅支持单个固定字符串。轮换期间若 `api` 与 `worker` 未毫秒级同步重启，新/旧请求将收到 HTTP `401`，被 `CloudProviderClient:97-98` 判为不可重试的 `PROVIDER_CONFIG` 并立刻使工单轮次失败。
     - **无加密保管能力**：仓库中无任何信封加密（Envelope Encryption，如 AES-256-GCM + 主密钥/KMS + `keyVersion`）或敏感字段脱敏存储封装。若接入真实云厂商将 AK/SK/OAuth Client Secret 持久化到 `sys_config` 或新建 Provider 配置表，将直接以明文落盘在 MySQL 及备份中。
     - **`NODE_ENV` 别名放行风险**：`assertMockCloudConfig` 仅阻止精确 `production`（`resource-ticket.config.ts:146`），预发/别名环境（`prod`、`staging` 或未设置）仍可同时暴露跳过 JWT 与限流的 `/api/mock-cloud/v1/instances` 接口。

3. **底层超时 IO 取消缺口**：
   - **现状**：`CloudProviderClient` 仅依赖 Axios `timeout: config.providerTimeoutMs`（默认 `5000ms`）；`withRedisTimeout`（`redis-timeout.ts:37-47`）与 `ProbeService.withTimeout`（`probe.service.ts:30-38`）采用 `Promise.race` 放弃等待。
   - **缺口清单**：
     - **无墙钟级 `AbortController` 取消**：Axios 的 `timeout` 在 Node HTTP 适配器下是 **socket 空闲超时**（已在 `docs/architecture/resource-ticket-architecture.md:307` 指出），并非请求总耗时上限。面对真实网络中的逐字节慢速响应（Trickle/Slowloris，每 `providerTimeoutMs - 500ms` 回传 1 字节），单次 `createInstance` 可持续阻塞 worker 数十秒，突破 `leaseMs`（7s）与 bull `lockDuration`（15s），耗尽 `PROVISION_CONCURRENCY = 4` 的并发槽位并诱发租约被抢占。
     - **未绑定进程关闭信号**：未将 `AbortController` 关联到 worker `BeforeApplicationShutdown` 钩子，优雅停机（SIGTERM）时正在挂起的外部 HTTP socket 无法立即主动中止。

---

## 3. 安全发现明细

### 3.1 项目自有模块发现（`resource-ticket` / `mock-cloud` / `scripts` / `.github`）

#### [SEC-01] 外部 `CloudProvider` HTTP 客户端缺少 SSRF 防护与重定向禁用
- **分类标签**：`静态高置信`（项目自有模块 `resource-ticket`，外部 Provider 扩展点安全缺口）
- **优先级**：`P0`（接入真实外部 HTTP 服务前必须补齐）
- **文件行号**：
  - `backend/src/modules/resource-ticket/worker/cloud-provider.client.ts:65-84`
  - `backend/src/modules/resource-ticket/resource-ticket.config.ts:98-103`
  - `backend/src/modules/resource-ticket/worker/ticket-worker.module.ts:28`
- **触发条件**：将 `CloudProviderClient`（或沿用相同 `axios.create` 模式的外部 Provider 实现）配置指向外部或受控/动态 `baseURL`，或对端返回 `301/302/307/308` 重定向响应、或域名解析指向内网/云元数据 IP（含 IPv6/IPv4-mapped IPv6/DNS Rebinding）。
- **影响**：worker 进程可被诱导访问内网服务（如 MySQL、Redis、内部管理接口）或云厂商实例元数据服务（`169.254.169.254` / `fd00:ec2::254`），同时向跳转目标发送请求头（含内部认证头）或因大响应体导致 worker OOM 拒绝服务。
- **根因**：`axios.create` 直接使用未经 URL/IP 校验的 `config.mockCloud.baseUrl`，未设置 `maxRedirects: 0`，未注入基于 DNS 解析后 IP 校验的自定义 `http.Agent` / `https.Agent`（`lookup` 钩子），亦未设置 `maxContentLength` / `maxBodyLength`。
- **复现方式（非破坏性）**：
  1. 静态核查 `cloud-provider.client.ts:71-75`，确认无 `maxRedirects`、`httpAgent`/`httpsAgent`、`maxContentLength` 配置。
  2. 单元测试/本地沙箱验证：用本地 HTTP mock server 针对 `POST /api/mock-cloud/v1/instances` 返回 `302 Found` + `Location: http://127.0.0.1:<probe_port>/ssrf`，可观察到当前 `CloudProviderClient` 会跟随重定向触发第二跳请求。
- **修复方向**：
  1. 定义明确的外部 `CloudProvider` 安全传输策略模块（供真实 Provider 客户端复用，同时加固 `CloudProviderClient`）：生产外部端点强制 `https:` 协议并校验端口白名单。
  2. 显式设置 `maxRedirects: 0` 与合理的 `maxContentLength` / `maxBodyLength`（例如 1 MiB）。
  3. 在自定义 `http.Agent` / `https.Agent` 的 `lookup` 中解析主机全部 IPv4/IPv6 地址，拒绝回环、私网（RFC1918/ULA）、链路本地（含 `169.254.0.0/16`、`fe80::/10`）、多播、保留网段及 IPv4-mapped IPv6 地址，并在 socket 连接阶段绑定已校验 IP，消除 DNS Rebinding 窗口。
  4. 建立真实外部 Provider 域名/Endpoint 白名单配置机制，禁止用户或未授权参数动态注入 `baseURL`。
- **验收方法**：
  - 新增并运行负向单测：覆盖 `302 -> 169.254.169.254`、`http://[::ffff:169.254.169.254]`、`http://[::1]`、DNS 返回私网 IP 切换（模拟 DNS Rebinding）及超长响应体，断言全部在连接层或策略层被拒绝且不跟随重定向。

---

#### [SEC-02] `MOCK_CLOUD_TOKEN` 及外部 Provider 凭据缺少加密存储与平滑轮换机制
- **分类标签**：`静态高置信`（项目自有模块 `resource-ticket` / `mock-cloud`）
- **优先级**：`P1`
- **文件行号**：
  - `backend/src/modules/resource-ticket/resource-ticket.config.ts:98-103, 143-156`
  - `backend/src/modules/mock-cloud/mock-cloud.settings.ts:7-20`
  - `backend/src/modules/mock-cloud/mock-cloud-token.guard.ts:12-19`
  - `backend/src/modules/resource-ticket/worker/cloud-provider.client.ts:81-83, 97-98`
- **触发条件**：
  1. 在 `api` 与 `worker` 运行期间轮换 `MOCK_CLOUD_TOKEN`（或外部 Provider API Token），双方环境变量更新存在时间差；
  2. 后续扩展外部多云 Provider 时将凭据存入数据库（如 `sys_config` 或专用表）；
  3. 非生产别名环境（如 `NODE_ENV=staging` / `prod` 或未设置）误设 `MOCK_CLOUD_ENABLED=true`。
- **影响**：
  1. 单令牌无过渡期导致轮换瞬间产生 `401`，触发 `PROVIDER_CONFIG` 立即失败并返还额度/中断业务（若对外部云厂商失败则影响真实开通）；
  2. 若凭据明文写入配置表或长期明文驻留环境配置，数据库泄露或权限越权读取参数配置即可窃取云账号凭据；
  3. `NODE_ENV` 取非精确 `production` 值时可误启跳过 JWT 与限流的模拟云端点。
- **根因**：仅实现了单字符串 `mockCloud.token` 配置；缺乏密钥/令牌版本号（`kid`）或双令牌并存校验窗口（`current` + `previous`）；系统未提供数据库字段级信封加密（AES-256-GCM）组件；`assertMockCloudConfig` 对 `NODE_ENV` 采用精确白名单黑名单策略。
- **复现方式（非破坏性）**：
  1. 静态核查 `mock-cloud.settings.ts:14-20` 与 `resource-ticket.config.ts:100`，确认仅支持单个 `token` 且无解密/轮换接口。
  2. 核查 `resource-ticket.config.spec.ts:82-84`，已存在测试证明 `NODE_ENV=prod` / `staging` 时开启模拟云不会被阻止。
- **修复方向**：
  1. 为内部/外部 Provider 令牌增加多密钥/双窗口轮换支持（如 `MOCK_CLOUD_TOKENS` 或 `current` + `previous` 并按常量时间比对集合），支持先增新密钥、再切换签发方、最后下线旧密钥的无损轮换。
  2. 引入独立的凭据加密抽象（`CredentialCipher` / KMS 集成，AES-256-GCM + 随机 IV + AAD + `keyVersion`），严禁将真实云 AK/SK 明文存入 `sys_config` 或业务表。
  3. 明确安全启动门禁：仅当显式 `ALLOW_MOCK_CLOUD=true` 且 `NODE_ENV` 属于 `['development', 'test']` 白名单时才允许开启模拟云（比仅拦截 `'production'` 更安全，改为默认关闭白名单放行）。
- **验收方法**：
  - 单测验证：旧令牌在过渡期窗口内可正常通过守卫、移出后返回 401；密文存储加密/解密/篡改 tag 失败场景；`NODE_ENV=staging` 或未设置时默认拒绝开启模拟云。

---

#### [SEC-03] 外部 HTTP 调用缺少墙钟 `AbortController` 硬截止与底层 IO 取消
- **分类标签**：`静态高置信`（项目自有模块 `resource-ticket`）
- **优先级**：`P1`
- **文件行号**：
  - `backend/src/modules/resource-ticket/worker/cloud-provider.client.ts:69-90`
  - 对照（已知设计取舍）：`backend/src/modules/resource-ticket/queue/redis-timeout.ts:37-47`、`backend/src/modules/resource-ticket/ops/probe.service.ts:30-38`
- **触发条件**：外部 HTTP Provider（或被中间节点干扰的连接）在建连后或首包后以极慢速率持续发送字节（间隔略小于 `providerTimeoutMs = 5000ms`），或 worker 收到 `SIGTERM` 关闭时仍有慢速 HTTP 请求在途。
- **影响**：Axios `timeout` 作为 socket 空闲超时被不断刷新，导致单次 `createInstance` 突破 `providerTimeoutMs`（5s）、突破执行租约 `leaseMs`（7s）甚至 bull `lockDuration`（15s），引发租约过期被其他 worker 接管或并发槽位（4 个）被慢连接占满造成全队列饥饿。
- **根因**：`CloudProviderClient.createInstance` 未创建墙钟级 `AbortController` 定时器向 `axios.post(..., { signal })` 发送硬中止信号，也未接入模块关闭生命周期 `AbortSignal`；此外 `withRedisTimeout` 与 `ProbeService.withTimeout` 仅做 `Promise.race` 放弃等待而不取消底层 socket IO（后者已在架构文档第 15 节登记为 Redis 单跳受控折中）。
- **复现方式（非破坏性）**：
  1. 静态核查 `cloud-provider.client.ts:71-84`，确认未创建 `AbortController` 与 `signal` 传递。
  2. 本地模拟慢速服务端：在 HTTP 响应头返回后每 3 秒写入 1 字节共持续 12 秒，调用 `CloudProviderClient.createInstance` 观察总耗时将超过 `5000ms` 乃至 `7000ms` 才返回/超时。
- **修复方向**：
  1. 在 `CloudProviderClient.createInstance` 中使用 `AbortController` + 硬墙钟定时器（`setTimeout(() => controller.abort(), config.providerTimeoutMs)`）并传递 `signal: controller.signal` 给 Axios，确保无论是否持续收到慢字节，到达墙钟上限即销毁底层 socket 并映射为 `ProviderError(TIMEOUT)`。
  2. 将进程级 `shutdownController.signal`（在 `OnApplicationShutdown` / `BeforeApplicationShutdown` 触发）与单次请求 `AbortController` 组合（`AbortSignal.any`），优雅停机时及时释放卡死连接。
- **验收方法**：
  - 编写集成/单测（本地慢速 HTTP server 模拟 trickle 响应），断言 `createInstance` 在 `providerTimeoutMs`（允许微小调度误差）内稳定中止底层请求并抛出 `PROVIDER_TIMEOUT`，且服务端 socket 收到关闭事件。

---

#### [SEC-04] 外部 Provider 原始错误响应未脱敏即落库并向普通用户回显
- **分类标签**：`静态高置信`（项目自有模块 `resource-ticket`）
- **优先级**：`P1`
- **文件行号**：
  - `backend/src/modules/resource-ticket/worker/cloud-provider.client.ts:56-62, 85-101`
  - `backend/src/modules/resource-ticket/worker/provision-executor.service.ts:313, 330-367, 373`
  - `backend/src/modules/resource-ticket/services/ticket-views.ts:124, 159, 175`
  - `backend/src/modules/resource-ticket/services/ticket-export.service.ts:91`
- **触发条件**：外部 HTTP Provider（或上游代理/网关）在 `4xx/5xx` 或网络异常时，在响应 JSON 的 `error.message` / `message` 或 Axios 错误 `message` 中包含内部域名/IP、回显的认证头/签名碎片、账户 ID 或异常堆栈首行。
- **影响**：原始错误文本（首行前 500 字符）被写入 `res_ticket`、`res_ticket_execution`、`res_ticket_attempt`、`res_ticket_event` 表，并通过工单详情接口与 CSV 导出直接展示给普通员工（申请人）与部门主管，造成内部拓扑与凭据信息泄露。
- **根因**：虽然结构化日志 `ResLog`（`observability/res-log.ts:11-79`）与探针 `ReadyzMiddleware` 做了严格白名单与脱敏，但 `CloudProviderClient` 将不可信远端错误原文直接拼接进 `ProviderError.message`，业务持久层仅做换行截断（`truncateMessage`）而未做敏感模式过滤或面向终端用户的抽象错误映射。
- **复现方式（非破坏性）**：
  1. 静态核查 `cloud-provider.client.ts:93-100` 与 `provision-executor.service.ts:313-367`。
  2. 在 `cloud-provider.client.spec.ts` 类比路径中，若响应返回 `{ error: { code: 'BAD_CREDENTIALS', message: 'invalid token Bearer xxx at http://10.0.0.5:8080' } }`，该原文将直接进入 `ProviderError.message` 并写入工单视图与导出 CSV。
- **修复方向**：
  1. 对外暴露给工单视图与 CSV 的 `lastErrorMessage` 仅保留受控映射的中文摘要或标准化错误码说明，禁止直接透传外部 HTTP 响应 body 的任意文本与底层 socket/Axios `error.message`。
  2. 对必须写入排障表的诊断信息，增加统一脱敏过滤器（剥离 `Authorization`/`x-*-token`/Bearer/URL query/私钥头等常见凭据模式）且仅对运维/管理员可见或仅保留在受控日志中。
- **验收方法**：
  - 单测注入含模拟敏感头/内网 URL 的远程 401/500 响应，验证落库及 `TicketView`、`TicketExportService` 输出不包含原始敏感片段。

---

#### [SEC-05] CSV 导出公式注入未覆盖前导空白/换行后公式字符及 MIME 嗅探头
- **分类标签**：`静态高置信`（项目自有模块 `resource-ticket`）
- **优先级**：`P2`
- **文件行号**：
  - `backend/src/modules/resource-ticket/domain/csv.ts:4-15`
  - `backend/src/modules/resource-ticket/ticket.controller.ts:135-144`
  - `backend/src/modules/resource-ticket/services/ticket-export.service.ts:72-95`
- **触发条件**：具有提交或审批权限的用户在允许换行的文本字段（如 `purpose`、`comment`）中输入前导空格/垂直制表符/换行符加公式前缀（如 `" =1+1"`、`"\v=CMD|..."`、`"说明\n=HYPERLINK(...)"`），随后主管或审计员导出 CSV 并使用宽松解析的电子表格工具打开。
- **影响**：`FORMULA_PREFIX = /^[=+\-@\t\r]/` 仅匹配首字符，前导空格（`' '`）、`\n`、`\v`、`\f` 可绕过前置单引号转义；另响应缺少 `X-Content-Type-Options: nosniff`。
- **根因**：正则仅检查第 0 个字符未去除前导空白做判断，且未覆盖 `\n` / `\v` / `\f` 等控制字符开头的场景。
- **复现方式（非破坏性）**：
  1. 静态核查 `csv.ts:5-14` 与 `csv.spec.ts:1-33`。
  2. 调用 `escapeCsvCell(' =SUM(A1)')`，输出为 `'" =SUM(A1)"'`，未被前置单引号。
- **修复方向**：
  1. 在 `escapeCsvCell` 中将检测条件改为：先 `trimStart()` 判定是否以 `[=+\-@]` 开头，或原串以 `[\t\r\n\v\f]` 开头（以及移除/替换单元格内潜在危险控制字符），命中则整体前置 `'`。
  2. 在 `TicketController.export` 显式附加 `reply.header('X-Content-Type-Options', 'nosniff')`。
- **验收方法**：
  - 在 `csv.spec.ts` 增加 `' =1+1'`、`'\n=1+1'`、`'\v+1'`、`'\f@x'` 负向用例并全部断言被转义；验收检查 `/api/res/tickets/export` 响应头含 `X-Content-Type-Options: nosniff`。

---

### 3.2 上游底座债务与上线前置清单项（`auth` / `user` / `system` / `tools` / `netdisk` / `frontend` / 依赖与环境）

> **边界说明**：以下问题均位于上游导入的 `nest-admin` / `vue3-antdv-admin` 底座文件或环境/依赖基线中，受“不随意修改上游文件”红线约束，建议在 Phase 2 裁决哪些作为最小安全补丁（如 `CORS` / `helmet` / `auth`），哪些纳入《上线前置清单》与底座升级计划。

#### [SEC-06] 登录重置密码版本号（`pv=1`）致改密失效可被绕过，且存在近过期登出异常与开发态忽略 JWT 过期
- **分类标签**：`上游债务`（静态高置信）
- **优先级**：`P1`
- **文件行号**：
  - `backend/src/modules/auth/auth.service.ts:81-82, 120-127`
  - `backend/src/modules/auth/services/token.service.ts:60-66, 121-156`
  - `backend/src/modules/user/user.service.ts:116-146, 333-343, 367-372`
  - `backend/src/modules/auth/guards/jwt-auth.guard.ts:74-145`
  - `backend/src/modules/auth/auth.module.ts:52`
- **触发条件**：
  1. 用户存在已签发且未过期/未单独登出的旧 `accessToken`（`pv=1`）→ 用户修改密码（Redis `pv` 升至 `2`）→ 用户使用新密码重新登录（`auth.service.ts:82` 将 Redis `pv` 写回 `1`）→ 攻击者持旧 `accessToken` 再次请求；
  2. 用户持距离过期不足 0.5 秒的令牌调用 `/api/account/logout`；
  3. `JwtAuthGuard` 在 Redis 故障或对无 token 的 `@Public()` 路由请求时先查 `redis.get(genTokenBlacklistKey(token))`；
  4. `NODE_ENV=development` 下调用 `TokenService.verifyAccessToken`。
- **影响**：
  1. 改密后历史会话未从 `user_access_tokens` 删除，且再次登录会重设 `pv=1`，导致此前泄露的未过期旧 JWT **重新复活有效**；
  2. `exp <= 0` 时 `redis.set(..., 'EX', exp)` 抛出 Redis 参数异常致登出报错；`user.service.ts:341` `token` 为空时 `.id` 抛 NPE；
  3. Redis 宕机/挂起时连带阻断 `@Public()` 接口（如 `/api/auth/register`）及所有已认证接口（`2026-11-28-production-readiness-test-report.md:30` 已复现 Redis 故障阻断）。
- **根因**：`TokenService.generateAccessToken` 硬编码 `pv: 1`；`AuthService.login` 覆盖写入 `1` 而非递增/读取持久化的 `pv`；`upgradePasswordV` 仅更新 Redis 且不清理 `AccessTokenEntity`；`JwtAuthGuard` 在判断 `isPublic` 与 `isEmpty(token)` 之前即访问 Redis 黑名单；`AuthModule` 对 `JwtModule` 传入 `ignoreExpiration: isDev`。
- **复现方式（非破坏性）**：
  1. 登录获取 token A → 改密 → 旧 token A 被拒 → 使用新密码再次登录 → 再持 token A 访问受保护接口，验证 token A 因 `pv` 回退为 `1` 且仍在 `user_access_tokens` 而再次通过校验。
  2. 静态核查 `auth.service.ts:121`、`user.service.ts:341`、`jwt-auth.guard.ts:77`、`auth.module.ts:52`。
- **修复方向**（若列入上游最小补丁或上线清单）：
  1. 将 `passwordVersion` 持久化至 `sys_user` 表或在 Redis 递增（永不重置为 1），签发 JWT 时写入当前 `pv`，改密/重置密码时同步删除该用户的 `AccessTokenEntity` 与 `RefreshTokenEntity`。
  2. `JwtAuthGuard` 仅在非 `RouterWhiteList` 且存在非空 `token` 时才查询黑名单；`clearLoginStatus` 对 `ttl <= 0` 跳过写入黑名单或取 `Math.max(1, ttl)`；`user.service.ts:341` 对 `token` 判空。
  3. 移除 `auth.module.ts:52` 的 `ignoreExpiration: isDev`（统一强制校验过期）。
- **验收方法**：
  - 集成/验收测试：改密并重新登录后，旧 token A 依然返回 401/1101；临近 0 秒过期登出返回 200；无 token 访问 `@Public()` 路由不触发 Redis 黑名单查询。

---

#### [SEC-07] 公开自注册接口缺乏验证码与严格限流，`LocalGuard` 空置且口令为无拉伸 MD5
- **分类标签**：`上游债务`（静态高置信）
- **优先级**：`P1`
- **文件行号**：
  - `backend/src/modules/auth/auth.controller.ts:17-45`
  - `backend/src/modules/auth/guards/local.guard.ts:7-11`
  - `backend/src/modules/auth/services/captcha.service.ts:23-30`
  - `backend/src/modules/user/user.service.ts:388-411`
  - `backend/src/modules/auth/auth.service.ts:42, 68, 99`
- **触发条件**：匿名用户直接调用 `POST /api/auth/register`，或对已知 `captchaId` 进行 4 位纯数字验证码穷举（`captcha.service.ts` 失败时不删除验证码），或数据库泄漏后离线撞库。
- **影响**：
  1. 任意外部攻击者可批量注册已启用账号（虽无业务角色，但可访问所有 `@AllowAnon()` 端点如 `/api/serve/stat`、`/api/res/tickets/meta` 并消耗数据库与 Redis 资源）；
  2. 4 位纯数字验证码单 `captchaId` 仅 10,000 空间且失败不销毁，在调高全局 `THROTTLE_LIMIT` 时易被撞破；
  3. 无拉伸单次 MD5 在现代 GPU 下极易被离线破解。
- **根因**：上游演示底座开放了无需审批与验证码的自注册入口，空置了 `LocalGuard`，采用 MD5 存储口令且验证码失败不作废。
- **复现方式（非破坏性）**：
  1. 静态核查 `auth.controller.ts:18, 41-45`、`local.guard.ts:8-10`、`captcha.service.ts:23-30`、`auth.service.ts:42`。
- **修复方向**：
  1. 若业务无需自助注册，在上线清单/路由控制中关闭或禁用 `/api/auth/register`（或改为仅管理员创建）；若保留则强制图形/邮箱验证码及严格路由级限流。
  2. `CaptchaService.checkImgCaptcha` 在失败时立即删除 Redis 验证码或限制单 `captchaId` 最多 1–3 次失败即失效，并增加字母数字字符集。
  3. 制定口令哈希升级方案（bcrypt / argon2id / scrypt），支持登录时平滑迁移旧 MD5 哈希。
- **验收方法**：
  - 负向测试验证匿名请求 `/api/auth/register` 被拒（或需有效验证码与限流触发 429）；同一 `captchaId` 输错 1 次后即失效。

---

#### [SEC-08] `RbacGuard` 权限缓存未命中回源为死代码、`KEYS` 阻塞扫描与 `/api/serve/stat` 低权限暴露
- **分类标签**：`上游债务`（静态高置信；注：项目自有 `resource-ticket` 权限与范围控制已验证完善）
- **优先级**：`P2`
- **文件行号**：
  - `backend/src/modules/auth/guards/rbac.guard.ts:62`
  - `backend/src/modules/auth/auth.service.ts:143-146`
  - `backend/src/modules/system/menu/menu.service.ts:230-245`
  - `backend/src/modules/system/online/online.service.ts:36, 87, 100-101`
  - `backend/src/modules/system/serve/serve.controller.ts:24-30`
- **触发条件**：
  1. Redis 中 `auth:perm:<uid>` 缓存缺失或被驱逐时，非管理员用户调用带 `@Perm(...)` 的接口；
  2. 角色/菜单变更或查询在线用户时执行全库 `redis.keys(...)`；当在线键为空时 `onlineService.listOnlineUser` 调用 `redis.mget([])`；
  3. 任何低权限已登录用户请求 `GET /api/serve/stat`。
- **影响**：
  1. `getPermissionsCache` 缓存未命中返回 `[]`（而非 `null`），`rbac.guard.ts:62` 的 `??` 回源查库永不执行，导致缓存过期/丢失后合法非 admin 用户全部被拒（1102）；
  2. `redis.keys` 在大键空间下阻塞 Redis 单线程（影响队列与会话探针）；`mget([])` 在无在线用户时报错 500；
  3. 普通员工或自注册用户可通过 `/api/serve/stat` 窥探宿主机 CPU、内存、磁盘、OS 与 Node 运行信息。
- **根因**：上游返回值类型与 `??` 语义不匹配；未用 `SCAN` 替代 `KEYS`；系统监控接口标为 `@AllowAnon()` 而非 `@Perm(...)`。
- **复现方式（非破坏性）**：
  1. 静态核查 `auth.service.ts:143-146` 与 `rbac.guard.ts:62`；核查 `serve.controller.ts:27`。
- **修复方向**：
  1. 将 `getPermissionsCache` 未命中返回值改为 `string[] | null`，使 `RbacGuard` 在未命中时查库并回写缓存。
  2. 上游模块中所有 `redis.keys(...)` 替换为 `SCAN`（参考项目自有模块 `WorkerStatusService.scanKeys` 的实现），并对空列表跳过 `mget`。
  3. 将 `/api/serve/stat` 收敛至管理员/运维权限码，纳入上线加固清单。
- **验收方法**：
  - 删除 Redis `auth:perm:<uid>` 后非 admin 用户仍能通过数据库回源正常访问有权限的接口；普通员工调用 `/api/serve/stat` 返回 1102。

---

#### [SEC-09] 上传接口绕过 DTO 校验与文件名路径拼接风险叠加 `public/` 静态托管
- **分类标签**：`上游债务`（静态高置信）
- **优先级**：`P1`
- **文件行号**：
  - `backend/src/modules/tools/upload/upload.controller.ts:30-51`
  - `backend/src/modules/tools/upload/upload.dto.ts:8-27`
  - `backend/src/modules/tools/upload/upload.service.ts:29-54`
  - `backend/src/utils/file.util.ts:61-84`
  - `backend/src/main.ts:55`
- **触发条件**：具备 `upload:upload` 权限的用户向 `POST /api/upload` 提交任意 MIME/扩展名文件（如 `.html`、`.svg`、`.js`）或文件名含路径分隔符（`../`）的 multipart 请求。
- **影响**：控制器直接调用 `req.file()` 而未接入 `FileUploadDto` 校验，导致文件类型白名单与大小限制全部失效；`saveLocalFile` 直接将用户可控的 `file.filename` 参与路径拼接写入 `public/upload/...`，而 `main.ts:55` 直接提供 `public` 静态文件访问，可在同源下触发存储型 XSS 或目录穿越写文件。
- **根因**：Fastify multipart 上传处理未绑定 DTO 验证管线；未对 `file.filename` 执行 `path.basename`、安全随机重命名及路径越界校验；允许 `image/svg+xml` 且静态托管无 `Content-Disposition: attachment` / `nosniff`。
- **复现方式（非破坏性）**：
  1. 静态核查 `upload.controller.ts:30-34` 无 `@Body()`/`FileUploadDto` 参数绑定，`file.util.ts:61-83` 无 `path.basename` 及路径前缀校验。
- **修复方向**：
  1. 上线前置清单中禁用未改造的本地上传接口或替换为对象存储直传；若保留则强制校验魔数/扩展名白名单（排除 `.html`/`.svg`/可执行脚本）、以 UUID 重命名、用 `path.resolve` 校验目标位于上传根目录内，并以隔离域名或下载附件头提供访问。
- **验收方法**：
  - 负向测试上传 `.html` / `.svg` 与含 `../` 文件名的请求均返回 400/422 拒绝。

---

#### [SEC-10] `trustProxy` 无条件信任伪造 `X-Forwarded-For` 与错误日志脱敏边界
- **分类标签**：`上游债务`（静态高置信）
- **优先级**：`P2`
- **文件行号**：
  - `backend/src/common/adapters/fastify.adapter.ts:7`
  - `backend/src/utils/ip.util.ts:33-65`
  - `backend/src/common/filters/any-exception.filter.ts:43-57, 85-95`
  - `backend/src/common/interceptors/logging.interceptor.ts:20-30`
- **触发条件**：
  1. 客户端在请求中伪造 `X-Forwarded-For` / `X-Real-IP` 请求头；
  2. 非生产环境未显式开启时 `isDev` 为 true，或发生 4xx/非 `BusinessException` 异常、或通过 `QueryFailedError` 等途径；
  3. 开发模式开启 `LoggingInterceptor` 记录含 `?token=` 的 SSE 请求 URL。
- **影响**：
  1. 攻击者可伪造源 IP 绕过基于 IP 的限流（`ThrottlerGuard`）与伪造登录审计日志，并向 `ip.util.ts:56` 第三方 URL 注入未编码查询参数；
  2. 开发模式日志与异常回显可能泄露 SQL 片段或 URL 中的认证查询参数。
- **根因**：`trustProxy: true` 未限制受信任反向代理网段；`getIp` 直接采用请求头；`AllExceptionsFilter` 仅替换 `INTERNAL_SERVER_ERROR` 文案；`LoggingInterceptor` 未对 URL query 中的 `token` 脱敏。
- **复现方式（非破坏性）**：
  1. 静态核查 `fastify.adapter.ts:7`、`ip.util.ts:36-47`、`any-exception.filter.ts:49-56`、`logging.interceptor.ts:20`。
- **修复方向**：
  1. 按实际反向代理拓扑将 `trustProxy` 收紧为受信任代理 CIDR 列表或跳数；`getIpAddress` 前校验严格 IP 格式并 `encodeURIComponent`。
  2. 异常过滤器对非 `BusinessException` 的 `QueryFailedError` / 未预期错误统一脱敏，生产/预发环境禁止透传底层异常栈与 SQL 信息；日志截断/掩码 `token=` 等敏感查询参数。
- **验收方法**：
  - 在未经过受信任代理的直连请求中伪造 `X-Forwarded-For`，确认服务端记录真实对端 IP 且限流计数按真实 IP 生效；日志中不出现明文 `token=`。

---

#### [SEC-11] 后端 CORS 过宽配置（`origin: '*'` + `credentials: true`）且未启用安全响应头 `helmet`
- **分类标签**：`上游债务`（静态高置信）
- **优先级**：`P1`
- **文件行号**：
  - `backend/src/main.ts:47-52`
  - `backend/package.json:88`
- **触发条件**：任意第三方恶意网站向用户浏览器发起跨源请求或嵌入系统页面（无 `X-Frame-Options` / `CSP`），或在生产环境直接暴露 API 端口。
- **影响**：
  1. `origin: '*'` 与 `credentials: true` 违反 CORS 规范且放开任意跨源访问风险；
  2. 缺失 `helmet` 安全头（`X-Content-Type-Options: nosniff`、`X-Frame-Options` / `frame-ancestors`、`Strict-Transport-Security`、`Referrer-Policy`），增加点击劫持与 MIME 嗅探风险。
- **根因**：上游 `main.ts` 保留了宽松开发 CORS 配置；`package.json` 虽引入 `helmet` 但从未在 Fastify 中注册（Fastify 需使用 `@fastify/helmet` 或兼容中间件）。
- **复现方式（非破坏性）**：
  1. 静态核查 `main.ts:47-52` 及全仓搜索 `helmet` 引用结果为 0；对运行中的 `/api/healthz` 或 `/api/res/tickets/meta` 检查响应头，均缺失标准安全响应头且返回 `access-control-allow-origin: *`、`access-control-allow-credentials: true`。
- **修复方向**：
  1. CORS 改为读取环境变量配置的精确可信源白名单（`CORS_ORIGINS`），生产环境严禁通配 `*` 与 `credentials: true` 混用。
  2. 注册 `@fastify/helmet`（生产启用 HSTS、禁 iframe 嵌入 `frameAncestors: ["'none'"]`、`nosniff`、`Referrer-Policy: no-referrer`）。
- **验收方法**：
  - 发起携带非法 `Origin: https://evil.example` 的预检/跨域请求，确认无允许响应头；检查响应头包含 `x-content-type-options: nosniff` 与 `x-frame-options` / `content-security-policy`。

---

#### [SEC-12] 前端上游组件存在 XSS 注入点、敏感凭据落 `localStorage` 与 SSE URL 泄露 JWT
- **分类标签**：`上游债务`（静态高置信；注：项目自有 `views/resource-ticket/` 无 XSS 风险）
- **优先级**：`P1`
- **文件行号**：
  - `frontend/src/views/netdisk/manage.vue:47, 119-124`
  - `frontend/src/components/basic/icon/Icon.vue:32-37`
  - `frontend/src/store/modules/user.ts:55, 107-109`
  - `frontend/src/store/modules/lockscreen.ts:27-29, 83-85`
  - `frontend/src/store/modules/sse.ts:53-57`
  - `backend/src/modules/auth/guards/jwt-auth.guard.ts:68-72`
- **触发条件**：
  1. 用户在网盘搜索时，`record.name` 或 `localSearchKey` 含 HTML/脚本载荷（如 `<img src=x onerror=...>`）或正则元字符；或向 `<Icon>` 传入恶意 `title`；
  2. 任一页面触发 XSS 后读取 `localStorage`；
  3. 已登录用户自动建立 SSE 连接。
- **影响**：
  1. `netdisk/manage.vue` `v-html` 与 `Icon.vue` `insertAdjacentHTML` 可直接执行恶意脚本（同源 XSS）；
  2. 一旦发生 XSS 或终端被物理访问，`localStorage` 中的 JWT `token` 与用户登录口令的单次无盐 MD5（`lockscreen` store）可直接被窃取并离线破解口令；
  3. SSE URL `?token=<JWT>` 暴露在浏览器历史、反向代理日志与调试日志中；
  4. **CSRF 评估**：核心 REST API 使用 `Authorization: Bearer` 头而非自动携带的 Cookie 鉴权，因此常规跨站表单/XHR CSRF 影响有限；但锁屏/Cookie 工具（`Storage.ts:85-87`）未设 `HttpOnly` / `SameSite` 属性，若未来迁移至 Cookie 鉴权须补齐 CSRF 防护。
- **根因**：上游组件直接拼接未转义 HTML 字符串；Pinia 持久化默认写入 `localStorage` 且锁屏功能缓存登录密码摘要；浏览器原生 `EventSource` 不支持自定义 `Authorization` 请求头，上游采用 URL Query 传参兜底。
- **复现方式（非破坏性）**：
  1. 静态核查上述文件对应行号；另逐一检查 `frontend/src/views/resource-ticket/` 下全部 `.vue`/`.tsx` 文件，确认均使用安全的模板插值或 JSX 节点渲染，不存在 `v-html` 或 `innerHTML`。
- **修复方向**：
  1. 禁用或修复 `netdisk/manage.vue`（改为 Vue 文本分段高亮组件，禁用 `v-html` 且转义正则字符）与 `Icon.vue`（用 `document.createElementNS(..., 'title')` + `textContent` 替代 `insertAdjacentHTML`）。
  2. 移除 `lockscreen` 对登录口令 MD5 的持久化存储（锁屏解锁改走后端重认证或独立短期本地 PIN）。
  3. 生产环境推荐将 JWT 迁移至 `HttpOnly + Secure + SameSite=Lax/Strict` Cookie（配合 CSRF Token），或至少对 SSE 改用一次性短期票据（`POST /api/sse/ticket` 换取 30 秒单次票据用于 URL）或 `fetch` 流式请求携带 `Authorization` 头，避免长期 JWT 进入 URL 日志。
- **验收方法**：
  - 搜索/图标属性传入 `<img src=x onerror=alert(1)>` 仅渲染为纯文本，不触发脚本执行；`localStorage` 中不存在口令哈希；SSE 请求 URL 不再携带长期 JWT。

---

#### [SEC-13] 生产依赖存在高危/严重已知漏洞基线（后端 102 条、前端 4 条）
- **分类标签**：`已复现`（Phase 0 / 2026-11-28 验证已复现，当前由基线拦截增量）+ `上游债务`
- **优先级**：`P1`（上线前必须处置核心运行时漏洞）
- **文件行号**：
  - `scripts/checks/audit-baseline.sh:1-82`
  - `scripts/checks/baselines/be-audit.txt:1-104`（95 high + 7 critical = 102 条）
  - `scripts/checks/baselines/fe-audit.txt:1-6`（4 high）
  - `.github/workflows/ci.yml:142-145`
  - `docs/validation/2026-11-28-production-readiness-test-report.md:37-47, 540-544, 592`
- **触发条件**：运行态长期暴露在存在已知高危/严重漏洞的直接与传递依赖上，特别是核心 HTTP 与 DB 链路的 `fastify`、`@nestjs/platform-fastify`、`@fastify/middie`、`@fastify/static`、`@fastify/busboy`、`typeorm`、`mysql2`、`axios`、`ws`、`validator`、`handlebars`，以及前端 `xlsx`（`~0.18.5`）、`lodash`、`defu`。
- **影响**：包含请求走私/中间件绕过、路径遍历、原型污染、ReDoS、SSRF/请求伪造等已知漏洞风险（具体可利用性取决于上游功能是否启用，其中 `fastify`/`@fastify/middie`/`typeorm`/`mysql2`/`axios` 处于项目主链路运行时中）。
- **根因**：上游底座锁文件版本较旧，而项目按“不改上游文件”约束在 Phase 0 / 计划 003 U14 建立了基线对比机制（只拦基线外新增漏洞）。
- **复现方式**：
  - 查看基线文件统计：`scripts/checks/baselines/be-audit.txt`（95 high、7 critical），`scripts/checks/baselines/fe-audit.txt`（4 high），与 `2026-11-28-production-readiness-test-report.md:592` 记录的 `scripts/devenv.sh audit` 实测结果完全一致。
- **修复方向**：
  1. 在允许升级上游锁文件的窗口期（上线前置专项），优先升级后端主链路包（`fastify` 至 >= 5.12.2、`@fastify/middie`、`@fastify/static`、`@fastify/busboy`、`axios`、`typeorm`、`mysql2`、`validator`、`handlebars`）。
  2. 前端替换无安全补丁的 `xlsx ~0.18.5`（如迁移至受维护库或移除未使用的 Excel 前端解析导出，工单模块已由服务端流式导出 CSV，不依赖 `xlsx`）。
  3. 每次清理后执行 `scripts/checks/audit-baseline.sh <backend|frontend> --update` 缩减基线，直至清零。
- **验收方法**：
  - 在 `backend` 与 `frontend` 执行 `pnpm audit --prod --registry=https://registry.npmjs.org/`，核心运行时无未处置 `critical`/`high` 公告且 `audit-baseline.sh` 通过。

---

#### [SEC-14] Secrets 扫描已有规则级放行护栏，但 `backend/.env` 被 Git 跟踪且环境口令含默认回退值
- **分类标签**：`已复现`（2026-11-28 gitleaks 8.24.3 扫描与允许清单自测已复现）+ `上游债务`
- **优先级**：`P2`
- **文件行号**：
  - `.gitleaks.toml:1-19`
  - `.github/workflows/ci.yml:48-53, 146-153`
  - `backend/.env`（Git 已跟踪）
  - `backend/.env.development.example`、`backend/.env.production.example`、`frontend/.env.development`、`frontend/.env.production`
  - `docker-compose.yml:52, 68, 74, 89, 92, 185`
  - `backend/scripts/seed-demo.ts:16, 48-54`
- **触发条件**：开发者本地直接在已跟踪的 `backend/.env` 中填入真实七牛 OSS AK/SK 并误提交；或部署未覆盖 `QY_DB_PASSWORD`/`QY_REDIS_PASSWORD` 导致使用 `docker-compose.yml` 中的默认回退口令；或打包前端时沿用 `frontend/.env.production` 中的上游演示 API 地址。
- **影响**：可能误将第三方云存储凭据提交至仓库；共享环境若沿用 compose 默认回退口令或上游 demo API 地址，将导致未授权数据库访问或数据外发至第三方演示源站。
- **根因**：上游仓库将 `backend/.env` 与 `frontend/.env*` 纳入版本控制；本地隔离环境为开箱即用为 MySQL/Redis 提供默认值回退。
- **复现方式（非破坏性）**：
  1. `git ls-files` 已确认 `backend/.env`、`frontend/.env`、`frontend/.env.development`、`frontend/.env.production` 处于跟踪状态。
  2. 2026-11-28 测试报告第 14 节已确认 `gitleaks 8.24.3` 扫描全历史（69 提交）命中 0 处未授权密钥，`.gitleaks.toml` 规则级 `[[rules.allowlists]]` 5 项自测全部通过。
- **修复方向**：
  1. 部署时强制注入未跟踪的 `.env.production` / `.env.local` 覆盖全部默认回退值，移除或忽略生产配置中上游演示站地址。
  2. 取消 `backend/.env` 的 Git 跟踪（改为 `.env.example` 模板 + `.gitignore`），防止本地测试 AK/SK 意外提交。
  3. 保持 `.gitleaks.toml` 最小放行范围与 `ci.yml` 固定 Action commit hash、只读权限及禁上传 gitleaks 制品策略不变。
- **验收方法**：
  - 运行 `gitleaks detect` 退出码 0；检查部署环境未加载 `frontend/.env.production` 上游演示域名且不使用默认数据库/Redis 口令。

---

## 4. 已核实的正向安全防线（无需重复建设）

为便于 Phase 2 聚焦真正缺口，以下控制点经只读核实已具备高可靠性设计：

1. **JWT 强密钥校验与防签名伪造**：`backend/src/config/security.config.ts:40-86` 强制 `JWT_SECRET` 与 `REFRESH_TOKEN_SECRET` 长度 ≥ 32 且拒绝已知占位串；`JwtAuthGuard`（`jwt-auth.guard.ts:109-116`）强制要求令牌必须存在于数据库 `user_access_tokens` 表，防止仅凭泄露密钥伪造任意用户令牌。
2. **RBAC 与数据范围纵深防御（`resource-ticket`）**：`RbacGuard`（`rbac.guard.ts:39-40`）忽略 JWT 中的 `roles` 并实时从数据库重载；`TicketActorService`（`ticket-actor.service.ts:28-54`）每次请求从 `sys_user`/`sys_dept` 解析启用态与部门；`TicketQueryService` / `TicketCommandService` / `TicketExportService` / `OpsSummaryService` 均在服务端执行 `SELF`/`DEPT`/`ALL` 范围过滤及 `evaluateAction` 状态机校验，且对范围外工单统一返回 `2001` 防存在性探测；`route-table.int-spec.ts` 与 `authz-matrix.acc-spec.ts` 已对全路由和跨部门矩阵形成自动化回归防线。
3. **模拟云安全边界（隔离环境）**：`MockCloudTokenGuard` 使用 `sha256` + `timingSafeEqual` 常量时间校验 `x-mock-cloud-token`（`mock-cloud.settings.ts:14-20`）；`ConditionalModule` 仅在 `MOCK_CLOUD_ENABLED=true` 时注册路由；`NODE_ENV=production` 下开启开关将拒绝启动 `api` 与 `worker`。
4. **自有模块结构化日志与探针脱敏**：`ResLog`（`observability/res-log.ts`）采用严格字段白名单与长度截断、转义换行符，天然免疫日志注入与业务载荷泄露；`ReadyzMiddleware` / `ProbeService` 仅输出 `up`/`down` 与 `errorClassOf`，不泄露连接串和底层异常原文。
5. **前端自有模块与导出校验**：`frontend/src/views/resource-ticket/` 全部采用安全的模板插值/JSX 文本渲染；`parseExportResponse`（`export-response.ts`）在保存 CSV 前校验 `Content-Type`，非 `text/csv` 时解析业务错误 JSON 而不落盘恶意响应。
6. **演示数据保护与密钥扫描**：`seed-demo.ts` 严格限制仅 `development`/`test` 环境写入演示账号；`.gitleaks.toml` 采用规则级 `AND` 条件仅放行历史 subtree 导入提交中的已知示例 JWT；`ci.yml` 全量 Action 锁定提交 SHA 并遵循最小权限。

---

## 5. Phase 2 修复优先级与上线前置清单建议

1. **项目自有模块优先修复（可作为下一阶段实施输入）**：
   - **P0 (`SEC-01`)**：为 `CloudProvider` 接入层构建安全的 HTTP 传输基础能力（禁用重定向 `maxRedirects: 0`、强制 HTTPS / 域名白名单、自定义 Agent DNS `lookup` 校验拦截私网/回环/IPv6/Metadata 并防 DNS Rebinding、响应体大小上限）。
   - **P1 (`SEC-02`, `SEC-03`, `SEC-04`)**：为 `CloudProviderClient` 补齐硬墙钟 `AbortController` + 关闭信号取消；对外交互错误信息脱敏与标准化映射；支持令牌双窗口平滑轮换及外部凭据信封加密抽象；收紧模拟云开启判断为环境白名单。
   - **P2 (`SEC-05`)**：补强 `escapeCsvCell` 前导空白/控制符覆盖，导出响应增加 `X-Content-Type-Options: nosniff`。
2. **上游底座最小补丁 / 上线前置强制清单（须在 Phase 2 裁决是否允许增量修改上游文件）**：
   - **P1**：收紧 `main.ts` CORS 白名单并启用 `@fastify/helmet`（`SEC-11`）；修复 `AuthService` / `TokenService` 密码版本回退与 `ignoreExpiration: isDev` 问题（`SEC-06`）；禁用或加固 `/api/auth/register` 与验证码失效逻辑（`SEC-07`）；关闭或加固 `/api/upload`（`SEC-09`）；修复 `netdisk/manage.vue` 与 `Icon.vue` XSS 并移除 `lockscreen` 口令 MD5 持久化及收敛 SSE token 传递（`SEC-12`）；制定后端核心运行时与前端 `xlsx` 依赖升级计划（`SEC-13`）。
   - **P2**：修复 `RbacGuard` 缓存未命中回源及替换 `redis.keys`、收敛 `/api/serve/stat` 权限（`SEC-08`）；收紧 `trustProxy` 与日志查询参数脱敏（`SEC-10`）；清理 `backend/.env` Git 跟踪并强制部署环境注入独立强口令（`SEC-14`）。
