# 企业资源申请与工单中台 —— 上线前置清单与运维 Runbook

> 对应计划 003 工作单元 **U15（R15）** 与 Phase 2 冻结工程契约，覆盖所有“当前受边界约束暂不直接修改上游底座、或仅在真实生产/公网发布前必须完成”的核查项、风险控制与值班人工处置步骤。
>
> **基线核对范围**：基于集成工作区基线 `4f6d047`（及计划 003 U14 `95a8e4e`）。涉及 Phase 4 并行交付中的安全与可观测加固项（由 `T4-SEC` / `T4-BE` 落地至 `resource-ticket/security/*`、`ops/res-metrics*` 等），均在对应条目中明确区分“当前基线现状”与“Phase 4 交付目标”。

---

## 1. 上线前置核查总表（安全、部署、上游债务、业务与运维）

每项严格包含 **现状、风险、建议做法、触发条件、关联文件/行号**。

### 1.1 安全与认证防线

#### [PRE-01] 代理头无条件信任（`trustProxy: true`）与单进程内存限流
- **现状**：`FastifyAdapter` 在 [`backend/src/common/adapters/fastify.adapter.ts:7`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/common/adapters/fastify.adapter.ts#L7) 硬编码 `trustProxy: true`，[`backend/src/utils/ip.util.ts:33-65`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/utils/ip.util.ts#L33-L65) 直接信任请求头中的 `X-Forwarded-For` / `X-Real-IP`；全局 `ThrottlerModule`（[`backend/src/shared/shared.module.ts:25-32`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/shared/shared.module.ts#L25-L32)）使用默认进程内内存存储，缺省 `20 次 / 60s`，工单控制器（[`backend/src/modules/resource-ticket/ticket.controller.ts:60-67`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/modules/resource-ticket/ticket.controller.ts#L60-L67)）统一放宽至 `max(300, THROTTLE_LIMIT) / 60s`。
- **风险**：1）若后端端口未隔离而直面不可信客户端，攻击者可伪造 `X-Forwarded-For` 绕过按 IP 限流并污染登录审计日志；2）多副本部署 API 时内存限流按副本独立计数，有效限流阈值乘以副本数；3）`getIpAddress` 直接拼接未验证 IP 发起外部查询存在 SSRF/参数注入隐患。
- **建议做法**：1）生产部署仅通过 [`deploy/nginx.conf`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/deploy/nginx.conf) 暴露 `80/443` 入口，API 端口仅绑定回环或内网安全组，将 `trustProxy` 收紧为受信任反代 CIDR 或跳数；2）多 API 副本上线前为 `ThrottlerModule` 接入 Redis 存储适配器，并将提交/审批/登录写接口限流与只读列表轮询限流拆分。
- **触发条件**：部署在任何非单机可信内网环境、接入公网负载均衡（LB/CDN）、或 API 扩缩为多副本前。
- **关联文件/行号**：[`backend/src/common/adapters/fastify.adapter.ts:5-10`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/common/adapters/fastify.adapter.ts#L5-L10)、[`backend/src/utils/ip.util.ts:33-65`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/utils/ip.util.ts#L33-L65)、[`backend/src/shared/shared.module.ts:25-32`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/shared/shared.module.ts#L25-L32)、[`backend/src/modules/resource-ticket/ticket.controller.ts:60-67`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/modules/resource-ticket/ticket.controller.ts#L60-L67)。

#### [PRE-02] 无拉伸 MD5 口令、改密 `pv=1` 绕过、开放注册与验证码未销毁
- **现状**：1）上游口令哈希为无拉伸单次 `md5(password + psalt)`（[`backend/src/modules/auth/auth.service.ts:42,68,99`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/modules/auth/auth.service.ts#L42)、[`backend/src/modules/user/user.service.ts:124-174,398`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/modules/user/user.service.ts#L398)）；2）`AuthService.login()` 每次登录将 Redis `pv` 重写为 `1`，导致用户改密后若再次用新密码登录，此前已签发且未单独登出的旧 `accessToken`（`pv=1`）会重新复活有效；3）`POST /api/auth/register`（[`backend/src/modules/auth/auth.controller.ts:41-45`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/modules/auth/auth.controller.ts#L41-L45)）公开匿名访问且无验证码，`LocalGuard` 空置；4）[`backend/src/modules/auth/services/captcha.service.ts:23-30`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/modules/auth/services/captcha.service.ts#L23-L30) 仅在校验成功时删除 4 位纯数字图形验证码，失败时不销毁。
- **风险**：1）库泄露后单次 MD5 极易离线暴力破解；2）改密无法彻底吊销历史会话；3）攻击者可批量自注册账号访问 `@AllowAnon()` 端点或穷举 10,000 空间的 4 位数字验证码。
- **建议做法**：1）生产接入前在网关/Nginx 层关闭或限流 `/api/auth/register`（若无需自助注册则直接返回 403/404，由管理员后台建号）；2）对上游改造窗口期升级口令算法为 `argon2id` / `bcrypt`（登录时平滑迁移旧哈希）、持久化递增 `passwordVersion` 并在改密时清理 `AccessTokenEntity`；3）`checkImgCaptcha` 失败即销毁或限次，改用字母数字混合验证码。
- **触发条件**：向真实企业内网用户或公网开放账号登录、或涉及等保/安全合规审计前。
- **关联文件/行号**：[`backend/src/modules/auth/auth.service.ts:42,68,81-82,99,120-127`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/modules/auth/auth.service.ts#L81-L82)、[`backend/src/modules/auth/auth.controller.ts:17-45`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/modules/auth/auth.controller.ts#L17-L45)、[`backend/src/modules/auth/services/captcha.service.ts:23-30`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/modules/auth/services/captcha.service.ts#L23-L30)、[`backend/src/modules/auth/controllers/captcha.controller.ts:32-39`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/modules/auth/controllers/captcha.controller.ts#L32-L39)、[`backend/src/modules/user/user.service.ts:388-411`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/modules/user/user.service.ts#L388-L411)。

#### [PRE-03] CORS 过宽配置（`origin: '*'`）、缺失 `helmet`、上游 XSS 与凭据驻留
- **现状**：1）[`backend/src/main.ts:47-52`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/main.ts#L47-L52) 配置 `origin: '*'` 且 `credentials: true`，[`backend/package.json:88`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/package.json#L88) 引入了 `helmet` 但未注册；2）已通过 [`deploy/nginx.conf`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/deploy/nginx.conf) 在网关层统一附加 `X-Content-Type-Options: nosniff`、`X-Frame-Options: SAMEORIGIN`、`Referrer-Policy: strict-origin-when-cross-origin`；3）上游前端 [`frontend/src/views/netdisk/manage.vue`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/frontend/src/views/netdisk/manage.vue) 存在 `v-html`、[`frontend/src/store/modules/lockscreen.ts`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/frontend/src/store/modules/lockscreen.ts) 将锁屏密码 MD5 写入 `localStorage`、[`frontend/src/store/modules/sse.ts:53-57`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/frontend/src/store/modules/sse.ts#L53-L57) 通过 Query `?token=` 传输 JWT（注意工单模块 `views/resource-ticket/**` 无 `v-html`/`innerHTML`）。
- **风险**：若直接暴露 API 端口或允许任意源跨站访问，存在点击劫持、MIME 嗅探与上游页面同源 XSS 窃取 `localStorage` 中 JWT/密码摘要的风险；SSE URL 中的 JWT 会进入代理访问日志。
- **建议做法**：1）生产环境所有浏览器流量必须走启用 HTTPS 与安全头的反向代理（[`deploy/nginx.conf`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/deploy/nginx.conf) 补齐 HSTS 与按业务定制的 CSP），并对反代访问日志掩码 `?token=` 查询参数；2）在上游改造窗口将 `enableCors` 改为白名单环境变量 `CORS_ORIGINS`、注册 `@fastify/helmet`、禁用或修复 `netdisk/manage.vue` 与锁屏密码持久化、将 SSE 鉴权改为一次性短期票据。
- **触发条件**：面向浏览器真实用户上线、通过企业安全渗透测试或开启 HTTPS 域名访问前。
- **关联文件/行号**：[`backend/src/main.ts:47-52`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/main.ts#L47-L52)、[`backend/package.json:88`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/package.json#L88)、[`frontend/src/store/modules/sse.ts:53-57`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/frontend/src/store/modules/sse.ts#L53-L57)、[`deploy/nginx.conf`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/deploy/nginx.conf)。

#### [PRE-04] Swagger 文档与演示模式开关（`SWAGGER_ENABLE`、`DEMO_MODE`、`IS_DEMO`）
- **现状**：上游 [`backend/.env.production.example:16-21,51-64`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/.env.production.example#L16-L21) 与 [`frontend/.env.production:5-8`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/frontend/.env.production#L5-L8) 指向公网演示站 `nest-admin-api.pages.dev` 且默认开启 `SWAGGER_ENABLE=true`、`DEMO_MODE=true`、`IS_DEMO=true`；本项目已在 [`deploy/.env.prod.example`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/deploy/.env.prod.example) 与 [`scripts/deploy.sh`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/scripts/deploy.sh) 中默认并强制要求 `prod` 模式关闭这三项开关，且 [`deploy/Dockerfile.web`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/deploy/Dockerfile.web) 显式覆盖 `VITE_BASE_API_URL=/api` 与 `VITE_BASE_URL=/`。
- **风险**：若误用上游 `.env.production` 构建或部署，将导致全站写接口返回 403（`IS_DEMO=true`）、API 接口结构公开暴露（`SWAGGER_ENABLE=true`），或前端将请求发往外部上游域名。
- **建议做法**：严格通过 [`deploy/.env.prod.example`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/deploy/.env.prod.example) 派生未跟踪 `.env.prod`，并由 [`scripts/deploy.sh`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/scripts/deploy.sh) 在 `up` 前拦截这三项开关与 `MOCK_CLOUD_ENABLED=true`。
- **触发条件**：每次构建生产前端包或准备共享/生产后端环境配置时。
- **关联文件/行号**：[`backend/src/setup-swagger.ts:11-59`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/setup-swagger.ts#L11-L59)、[`backend/.env.production.example:16-64`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/.env.production.example#L16-L64)、[`frontend/.env.production:5-10`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/frontend/.env.production#L5-L10)、[`deploy/.env.prod.example`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/deploy/.env.prod.example)。

#### [PRE-05] 上游外网健康检查、匿名系统监控暴露与文件上传旁路
- **现状**：1）[`backend/src/modules/health/health.controller.ts:31-36`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/modules/health/health.controller.ts#L31-L36) 的 `GET /api/health/network` 硬编码对 `https://vue3-antdv-admin.pages.dev` 发 HTTP Ping；2）[`backend/src/modules/system/serve/serve.controller.ts:24-30`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/modules/system/serve/serve.controller.ts#L24-L30) 的 `GET /api/serve/stat` 使用 `@AllowAnon()` 仅需登录即可读取宿主机 CPU/内存/磁盘与 OS 信息；3）[`backend/src/modules/tools/upload/upload.controller.ts:30-51`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/modules/tools/upload/upload.controller.ts#L30-L51) 直接读 `req.file()` 绕过 `FileUploadDto` 校验且按原始文件名写入 `public/`，叠加 [`backend/src/main.ts:55`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/main.ts#L55) 静态托管存在同源 XSS/路径拼接风险。
- **风险**：离线/内网环境调用 `/api/health/network` 必然失败并产生异常出站请求；低权限用户可探测宿主机硬件指纹；具备 `upload:upload` 权限的账号可上传 `.html`/`.svg` 触发存储型 XSS。
- **建议做法**：1）所有监控与编排探针统一使用 `/api/healthz` 与 `/api/readyz`；2）生产 Nginx/网关层建议按需拦截 `/api/health/network`、`/api/serve/stat` 与 `/api/upload`（工单业务本身不依赖上传模块）；若业务需要启用上传，必须先改造为白名单校验 + UUID 重命名 + 独立对象存储/下载域名。
- **触发条件**：部署至无外网权限的内网、多租户或存在非信任员工账号的环境前。
- **关联文件/行号**：[`backend/src/modules/health/health.controller.ts:31-36`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/modules/health/health.controller.ts#L31-L36)、[`backend/src/modules/system/serve/serve.controller.ts:24-30`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/modules/system/serve/serve.controller.ts#L24-L30)、[`backend/src/modules/tools/upload/upload.controller.ts:30-51`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/modules/tools/upload/upload.controller.ts#L30-L51)、[`backend/src/main.ts:55`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/main.ts#L55)。

---

### 1.2 运行时、部署与真实云前置条件

#### [PRE-06] API 关闭钩子与长连接排空（`enableShutdownHooks` & `forceCloseConnections`）
- **现状**：[`backend/src/main.ts:57`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/main.ts#L57) 写为 `!isDev && app.enableShutdownHooks()`，开发编排 [`docker-compose.yml:109`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/docker-compose.yml#L109) 使用 `NODE_ENV=development` 导致开发栈 API 不触发关闭钩子；此外 [`backend/src/main.ts:35`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/main.ts#L35) 与 [`backend/src/common/adapters/fastify.adapter.ts:9`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/common/adapters/fastify.adapter.ts#L9) 注释了 `forceCloseConnections: true`。[`deploy/docker-compose.prod.yml`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/deploy/docker-compose.prod.yml) 已强制 `NODE_ENV: production` 并为 `api` 和 `worker` 均配置 `stop_grace_period: 30s` 及 `init: true` + `tini`。
- **风险**：1）若在非 `production` 的 `NODE_ENV`（如 `staging`/`prod`）下部署 API，优雅关闭钩子不会注册，滚动重启时 DB/Redis 连接池与 SSE 在途连接被直接截断；2）若客户端保持 HTTP Keep-Alive 或 SSE 长连接未及时关闭，Fastify `app.close()` 可能等待至超过 `stop_grace_period` 后被 Docker `SIGKILL`（137）强杀。
- **建议做法**：1）生产必须使用精确的 `NODE_ENV=production`（已由 `deploy/docker-compose.prod.yml` 强制）；2）滚动发布前由网关摘除流量，并实测验证 `SIGTERM` 下 API 退出耗时处于 `30s` 宽限期内；若发现 SSE 拖慢关闭，在上游改造窗口启用 `forceCloseConnections: true`。
- **触发条件**：执行 API 滚动更新、零停机发布或存在长期活跃 SSE 连接的生产环境。
- **关联文件/行号**：[`backend/src/main.ts:35,57`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/main.ts#L35)、[`backend/src/common/adapters/fastify.adapter.ts:5-10`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/common/adapters/fastify.adapter.ts#L5-L10)、[`deploy/docker-compose.prod.yml`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/deploy/docker-compose.prod.yml)。

#### [PRE-07] 既有 5 处上游偏离文件与已知模型差异登记
- **现状**：遵循计划 003 KTD1 与 ADR-001 路线 B 红线（不在本阶段新增修改上游业务文件），仓库自初始导入上游代码以来共有 **5 处增量偏离的既有上游文件**（另清理了 `frontend/docs` 悬空 gitlink），详见 [`docs/architecture/resource-ticket-architecture.md#L267-L296`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/docs/architecture/resource-ticket-architecture.md#L267-L296)：
  1. [`backend/src/app.module.ts`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/app.module.ts)（注册 `ResourceTicketModule` 及条件模块 `MockCloudModule`）；
  2. [`backend/src/constants/error-code.constant.ts:49-58`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/constants/error-code.constant.ts#L49-L58)（追加 `2001–2009` 资源工单业务码）；
  3. [`backend/src/shared/shared.module.ts:24-32`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/shared/shared.module.ts#L24-L32)（`ThrottlerModule` 读取 `THROTTLE_LIMIT` / `THROTTLE_TTL_MS`）；
  4. [`backend/package.json:22,31-34`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/package.json#L22)（追加 `start:worker`、`test:integration`、`test:acceptance`、`seed:demo`、`demo:flow` 脚本）；
  5. [`frontend/src/permission/permCode.ts:81-91`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/frontend/src/permission/permCode.ts#L81-L91)（追加 `res:ticket:*` 权限码联合类型）。
  此外，上游实体与初始化 SQL 存在一处既有 `schema:log` 差异（`ALTER TABLE sys_dict_item DROP FOREIGN KEY FK_d68ea74fcb041c8cfd1fd659844`），与资源工单模块无关。
- **风险**：后续若向上游 `nest-admin` / `vue3-antdv-admin` 同步新版本，直接覆盖这 5 个文件会导致工单模块注册、错误码、Worker 入口脚本、限流变量与前端权限类型丢失；此外被 Git 跟踪的 [`backend/.env`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/.env) 存在开发者误填真实 AK/SK 后提交的风险。
- **建议做法**：1）同步上游时对上述 5 个文件逐行执行三方合并检查，并在合并后全量运行 `route-table.int-spec.ts` 与 `migrations.int-spec.ts`；2）上线交付仓库移除 `backend/.env` 的 Git 跟踪（改用模板 + `.gitignore`）。
- **触发条件**：执行上游底座版本升级、仓库镜像迁移或安全合规排查敏感跟踪文件时。
- **关联文件/行号**：[`docs/architecture/resource-ticket-architecture.md:267-296`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/docs/architecture/resource-ticket-architecture.md#L267-L296)、[`backend/src/app.module.ts:24-25,71-75`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/app.module.ts#L71-L75)、[`backend/src/constants/error-code.constant.ts:49-58`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/constants/error-code.constant.ts#L49-L58)、[`backend/src/shared/shared.module.ts:24-32`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/shared/shared.module.ts#L24-L32)、[`backend/package.json:22,31-34`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/package.json#L22)、[`frontend/src/permission/permCode.ts:81-91`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/frontend/src/permission/permCode.ts#L81-L91)。

#### [PRE-08] 生产镜像构建、一次性迁移执行与备份恢复闭环
- **现状**：基线上游 `backend/Dockerfile` 存在 Node 20 与开发栈 Node 22 不一致、拷贝源码/test、容器启动自动跑 `migration:run` 及缺少 `worker` 进程的问题；本项目已在 [`deploy/Dockerfile.backend`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/deploy/Dockerfile.backend)、[`deploy/Dockerfile.web`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/deploy/Dockerfile.web)、[`deploy/docker-compose.prod.yml`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/deploy/docker-compose.prod.yml) 与 [`scripts/deploy.sh`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/scripts/deploy.sh) 中建立生产制品与 `up / migrate / rollback / backup / restore` 闭环（以非 root `node` 用户 + `tini` 运行，迁移拆分为独立 `migrate` profile）。
- **风险**：若绕过 `scripts/deploy.sh` 直接在未做预备份的情况下运行不可逆迁移或 `migration:revert`，或误将 `QY_PROD_PROJECT` 设为 `qiyegd` / `qiyegd-int`，可能造成生产数据丢失或覆盖开发/集成数据卷。
- **建议做法**：1）任何结构变更前先执行 `scripts/deploy.sh --project <proj> --env prod backup`，确认生成 `mysql.sql.gz`、`redis/` 快照与 `SHA256SUMS`；2）再执行 `migrate`；3）回退必须走 `rollback --confirm-rollback` 或从备份 `restore --backup-dir <dir>` 恢复并核对行数；4）`MOCK_CLOUD_ENABLED=true` 在 `NODE_ENV=production` 会主动拒绝启动（[`resource-ticket.config.ts:143-156`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/modules/resource-ticket/resource-ticket.config.ts#L143-L156)），切记只认精确 `production` 值，生产环境严禁使用 `prod`/`staging` 等别名。
- **触发条件**：每次生产首次部署、版本发版迁移或数据恢复演练时。
- **关联文件/行号**：[`deploy/Dockerfile.backend`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/deploy/Dockerfile.backend)、[`deploy/Dockerfile.web`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/deploy/Dockerfile.web)、[`deploy/docker-compose.prod.yml`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/deploy/docker-compose.prod.yml)、[`scripts/deploy.sh`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/scripts/deploy.sh)、[`backend/src/modules/resource-ticket/resource-ticket.config.ts:138-156`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/modules/resource-ticket/resource-ticket.config.ts#L138-L156)。

#### [PRE-09] 真实云前置条件：幂等键与资源标签、SSRF/加密保管、墙钟取消与租约续期/围栏令牌
- **现状**：基线 `4f6d047` 中 [`cloud-provider.client.ts:65-107`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/modules/resource-ticket/worker/cloud-provider.client.ts#L65-L107) 仅实现对接模拟云的 `CloudProviderClient`（Axios `timeout` 为 socket 空闲超时、无 `maxRedirects: 0`、无私网/云元数据 IP 拦截、错误原文透传）；[`provision-executor.service.ts:118-123,173-190`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/modules/resource-ticket/worker/provision-executor.service.ts#L118-L123) 使用工单级幂等键 `ticket-<ticketId>` 与固定 `leaseMs=7000ms`（不续期）。按 Phase 2 冻结契约（`T4-SEC` & `T4-BE`），在 Phase 4 加固引入 `RES_PROVIDER_DRIVER=http` 外部 HTTP 驱动、`ssrf-guard`、`credential-vault`（AES-256-GCM + `RES_MASTER_KEYS`）与墙钟 `AbortController`。
- **风险**：1）若对接真实云厂商 API 不支持请求级幂等键（`ClientToken` / `idempotencyKey`）或资源标签绑定，在 `PROVIDER_TIMEOUT`、租约过期接管或 Worker 强杀重启时将产生**重复创建云主机与计费泄漏**；2）真实云同步创建 VM 往往超过 5 秒（常为 10–60 秒），固定 `leaseMs=7000ms` 且不续期会在返回前频繁过期触发并发抢占；3）Axios 原生空闲超时遇到慢速响应会拖垮 `PROVISION_CONCURRENCY` 并发槽；4）外部返回错误若直接落库会在工单详情/CSV 泄露内部端点或凭据片段。
- **建议做法**：1）接真实云前必须验证云厂商创建接口支持 `idempotencyKey`（或改为“异步创建下单 + 轮询实例状态”两阶段驱动），并为每台实例打上 `qiyegd-ticket-id` 标签以供孤儿实例对账；2）若单次同步调用超过当前 `leaseMs=7000ms` 上限，必须在执行器中实现**租约心跳续期 + 单调递增围栏令牌（Fencing Token）**，或调整三元组时序参数保持 `providerTimeoutMs < leaseMs < queueLockMs/2`；3）生产配置强制启用 `RES_PROVIDER_DRIVER=http` + `https://` 端点 + `RES_PROVIDER_TOKEN_ENC`（AES-256-GCM 密文与 `RES_MASTER_KEYS` 分离保管）+ 严禁通过 `RES_PROVIDER_ALLOW_PRIVATE_CIDRS` 放行 `169.254.169.254` / `fd00:ec2::254` 云元数据地址。
- **触发条件**：从 `mock` / 沙箱桩切换为任何真实公有云或私有云资源编排 API 时。
- **关联文件/行号**：[`backend/src/modules/resource-ticket/worker/cloud-provider.client.ts:65-107`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/modules/resource-ticket/worker/cloud-provider.client.ts#L65-L107)、[`backend/src/modules/resource-ticket/worker/provision-executor.service.ts:104-143,173-190`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/modules/resource-ticket/worker/provision-executor.service.ts#L104-L143)、[`backend/src/modules/resource-ticket/resource-ticket.config.ts:109-135`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/modules/resource-ticket/resource-ticket.config.ts#L109-L135)、[`docs/governance/contracts.md:34-56`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/docs/governance/contracts.md#L34-L56)。

---

### 1.3 可观测、告警与容器处置

#### [PRE-10] 低基数指标采集、日志结构与告警阈值基线
- **现状**：基线 `4f6d047` 已具备结构化单行白名单日志 [`ResLog`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/modules/resource-ticket/observability/res-log.ts#L11-L100)（仅在 `resource-ticket` 链路使用）与只读运维概览 `GET /api/res/ops/summary`（[`ops.controller.ts:18-31`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/modules/resource-ticket/ops/ops.controller.ts#L18-L31)）；Phase 4 契约（`T4-BE`）在 `OpsController` 补充低基数指标接口 `GET /api/res/ops/metrics`（聚合开通尝试计数/延迟分位、对账/SSRF 拦截计数与 `rss`/`heapUsed`）。上游 [`LoggerService.warn`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/shared/logger/logger.service.ts#L100-L104) 仍丢失 `context`，且 [`TicketCommandService`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/modules/resource-ticket/services/ticket-command.service.ts#L71) 原有日志与 HTTP 访问日志在生产态缺少统一 `requestId` 串联与外部时序告警接收端。
- **风险**：缺少外部定时采集与告警通道时，5xx 激增、P95 延迟劣化、内存持续上涨、队列积压与暂停对账轮次无法主动触达值班人员。
- **建议做法**：对接监控系统定时轮询 `/api/readyz`、`/api/res/ops/summary` 与 `/api/res/ops/metrics`（严格禁止将 `ticketId`、`userId` 作为高基数标签），并按以下建议阈值配置告警：
  - `/api/readyz` 连续 2 次非 200（约 10–15s） -> **P0 立即告警**；
  - `ops/summary` `workers.online == 0` 或 `redisAvailable == false` -> **P0 立即告警**；
  - `executions.quarantined.total > 0` -> **P1 告警**（按第 2 节 Runbook 人工处置）；
  - `workers.queueDepth.waiting > 50` 持续 5 分钟或 `approval.oldestWaitingSeconds > 86400` -> **P2 告警**；
  - 进程 `rss` 持续增长超过容器内存限额 80% -> **P1 内存告警**。
- **触发条件**：投入正式试运行或无人值守运维前。
- **关联文件/行号**：[`backend/src/modules/resource-ticket/ops/ops.controller.ts:18-31`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/modules/resource-ticket/ops/ops.controller.ts#L18-L31)、[`backend/src/modules/resource-ticket/ops/ops-summary.service.ts:60-156`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/modules/resource-ticket/ops/ops-summary.service.ts#L60-L156)、[`backend/src/modules/resource-ticket/observability/res-log.ts:11-100`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/modules/resource-ticket/observability/res-log.ts#L11-L100)、[`backend/src/shared/logger/logger.service.ts:100-104`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/shared/logger/logger.service.ts#L100-L104)。

#### [PRE-11] `unhealthy` 容器自动处置策略
- **现状**：[`docker-compose.yml:114-122,141-148`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/docker-compose.yml#L114-L122) 与 [`deploy/docker-compose.prod.yml`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/deploy/docker-compose.prod.yml) 中为 `api`（请求 `/api/readyz`）和 `worker`（检查 `/tmp/res-worker-heartbeat` 30s 新鲜度）配置了 Docker `healthcheck`。**Docker Compose 原生只更新健康状态可见性，不会因容器变成 `unhealthy` 而自动重启容器**（`restart: unless-stopped` 仅在进程退出时生效）。
- **风险**：若 Redis 短暂网络分区或客户端死锁导致 `worker` 心跳停止但进程未退出，容器将长期停留在 `unhealthy` 状态而不自愈。
- **建议做法**：1）切勿仅因 Redis 临时抖动就暴力重启所有依赖容器（可能引发雪崩）；2）在生产宿主机若使用 Docker Compose，可部署受限频率的外部 Watchdog（仅当 `worker` 连续处于 `unhealthy` 超过 2 分钟且 Redis 自身 `healthy` 时触发 `docker compose restart worker`）；3）若迁移至 Kubernetes / Nomad，将 `/api/healthz` 用作 `livenessProbe`（依赖失败不杀 Pod）、`/api/readyz` 用作 `readinessProbe`（依赖失败摘流不杀 Pod），`worker` 心跳文件用于 `livenessProbe`。
- **触发条件**：要求单机 Compose 无人值守自愈，或迁移至 Kubernetes 等编排平台时。
- **关联文件/行号**：[`docker-compose.yml:114-122,141-148`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/docker-compose.yml#L114-L122)、[`deploy/docker-compose.prod.yml`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/deploy/docker-compose.prod.yml)、[`backend/src/modules/resource-ticket/ops/probe.middleware.ts:24-39`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/modules/resource-ticket/ops/probe.middleware.ts#L24-L39)。

#### [PRE-12] 公网部署前重新评估探针与运维概览暴露范围和限流
- **现状**：[`ProbeMiddleware`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/modules/resource-ticket/ops/probe.middleware.ts#L18-L38) 响应 `GET /api/healthz` 与 `GET /api/readyz` 时直接结束请求，不经过 `JwtAuthGuard` 与 `ThrottlerGuard`；`GET /api/res/ops/summary`（及 Phase 4 新增的 `/api/res/ops/metrics`）走 `TicketController`/`OpsController` 权限码与 `DataScope.ALL` 校验，但与业务 API 共用 `80/7001` 入口端口。
- **风险**：公网放开时，无鉴权且无限流的 `/api/readyz` 高频探测虽有在途并发合并（[`probe.service.ts:56-63`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/modules/resource-ticket/ops/probe.service.ts#L56-L63)），仍可能被外部恶意高频刷取制造额外 DB/Redis Ping 压力并暴露服务依赖可用性状态。
- **建议做法**：公网部署时在 Nginx/Ingress 层对 `/api/readyz`、`/api/res/ops/*` 施加源 IP 白名单（仅允许监控系统、LB 健康检查网段或运维 VPN）及速率限制（`limit_req`），对外仅暴露 `/api/healthz` 或完全内网化。
- **触发条件**：服务需暴露在公网或半可信网络边界前。
- **关联文件/行号**：[`backend/src/modules/resource-ticket/ops/probe.middleware.ts:18-38`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/modules/resource-ticket/ops/probe.middleware.ts#L18-L38)、[`backend/src/modules/resource-ticket/ops/probe.service.ts:56-63`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/modules/resource-ticket/ops/probe.service.ts#L56-L63)、[`backend/src/modules/resource-ticket/ops/ops.controller.ts:18-31`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/modules/resource-ticket/ops/ops.controller.ts#L18-L31)。

#### [PRE-13] Redis 整体故障时鉴权阻断运维概览与错误原文泄露
- **现状**：上游 [`JwtAuthGuard.canActivate`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/modules/auth/guards/jwt-auth.guard.ts#L53-L79) 在判断 `@Public()` 之前即调用 `this.redis.get(genTokenBlacklistKey(token))`。当 Redis 整体停机或网络挂起时，**所有经全局守卫的接口（包括 `/api/res/ops/summary`、`/api/res/ops/metrics`、登录、业务列表与审批）都会在守卫层报错或挂起**，无法进入 `OpsSummaryService` 的 Redis 降级分支；且在 `NODE_ENV=development` 或特定异常下 [`AllExceptionsFilter`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/common/filters/any-exception.filter.ts#L43-L57) 会返回底层 `ioredis` 错误文本。
- **风险**：Redis 整体中断期间，值班人员无法通过 HTTP 运维接口查看数据库侧工单快照。
- **建议做法**：1）生产部署必须使用独立容器化或高可用 Redis（开启 AOF），禁止与非核心业务共用易抖动实例；2）值班运维在 Redis 整体故障时**直接改查 `/api/readyz`（绕过守卫，3s 内明确报 `checks.redis: "down"`）与数据库只读诊断 SQL**（见第 2.2 节）；3）上游改造窗口将 `JwtAuthGuard` 的黑名单查询移至 `isPublic` 与 `!isEmpty(token)` 之后。
- **触发条件**：Redis 实例宕机、网络分区或高负载无响应时。
- **关联文件/行号**：[`backend/src/modules/auth/guards/jwt-auth.guard.ts:53-79`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/modules/auth/guards/jwt-auth.guard.ts#L53-L79)、[`backend/src/modules/resource-ticket/ops/ops-summary.service.ts:37-38,140-155`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/modules/resource-ticket/ops/ops-summary.service.ts#L140-L155)、[`backend/src/common/filters/any-exception.filter.ts:43-57`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/common/filters/any-exception.filter.ts#L43-L57)。

---

### 1.4 业务规则、测试与依赖安全基线

#### [PRE-14] 配置类错误返还额度（`round_credit`）与累计上限
- **现状**：计划 003 U6 在 [`provision-executor.service.ts:342-351`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/modules/resource-ticket/worker/provision-executor.service.ts#L342-L351) 实现 `PROVIDER_CONFIG`（400/401/403/422）不计入申请人轮次上限（`round_credit = round_credit + 1`），计划 003 原基线 `4f6d047` 中该返还无累计上限；Phase 2 冻结契约已要求由 `T4-BE` 新增 `RES_MAX_CONFIG_ERROR_CREDITS`（默认 `3`）加以封顶。
- **风险**：若 `RES_MAX_CONFIG_ERROR_CREDITS` 配置过高或外部云长期处于 401/422 错误状态而申请人不断手动重试，仍会持续触发单次执行记录与外部失败请求；若配置过小，云平台配置故障恢复前申请人可能提前耗尽额度而需管理员介入 `reset-rounds`。
- **建议做法**：生产环境保持 `RES_MAX_CONFIG_ERROR_CREDITS=3`（或根据运维响应 SLA 设为 `3–5`），并在监控中对 `errorCode=PROVIDER_CONFIG` 配置即时告警，优先修复云端配置或凭据轮换，避免申请人无效反复重试。
- **触发条件**：接入真实云厂商、出现批量 `PROVIDER_CONFIG` 失败或调整 `RES_MAX_CONFIG_ERROR_CREDITS` 参数时。
- **关联文件/行号**：[`backend/src/modules/resource-ticket/worker/provision-executor.service.ts:342-351`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/modules/resource-ticket/worker/provision-executor.service.ts#L342-L351)、[`backend/src/modules/resource-ticket/domain/retry-policy.ts`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/modules/resource-ticket/domain/retry-policy.ts)、[`deploy/.env.prod.example`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/deploy/.env.prod.example)。

#### [PRE-15] 通知、到期自动回收、审批催办与多副本跨主机扩展验证
- **现状**：系统目前实现“开通成功记录 `expires_at` + 前端/运维概览临近到期与已到期提示 + 审批队列按等待时长升序排序”，**不包含**邮件/IM 通知、到期自动销毁回收、审批超时自动升级/转交，也不包含每部门配额统计；Worker 多副本目前仅在“同虚拟机 2 个副本”条件下验证过。
- **风险**：资源到期后仅提示不回收会造成云资源闲置浪费；审批人长期离岗无代理或升级通道会造成业务阻塞；跨主机 3+ 副本部署未经充分并发验证。
- **建议做法**：1）将审批催办、到期前 3 天通知与到期后人工/自动回收工单纳入下一期迭代；2）正式以 3+ 跨主机 Worker 副本部署前，先在压测环境重跑多副本并发与网络分区演练。
- **触发条件**：进入规模化日常运营（>20 活跃用户或涉及真实计费云主机生命周期管理）或横向扩容 Worker 副本至多台宿主机时。
- **关联文件/行号**：[`docs/architecture/resource-ticket-architecture.md:297-315`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/docs/architecture/resource-ticket-architecture.md#L297-L315)、[`docs/plans/2026-11-28-001-feat-resource-ticket-production-readiness-plan.md:168-181`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/docs/plans/2026-11-28-001-feat-resource-ticket-production-readiness-plan.md#L168-L181)。

#### [PRE-16] CI 中的验收/E2E、生产构建 E2E 与依赖漏洞/密钥基线维护
- **现状**：1）[`.github/workflows/ci.yml`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/.github/workflows/ci.yml) 目前自动运行 `backend`（typecheck/unit/lint/integration）、`frontend`（typecheck/lint/unit/vp build）与 `security`（audit/gitleaks），推送至 GitHub 触发真实工作流（AE12）将在最终合入前实测验证；2）[`scripts/checks/baselines/be-audit.txt`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/scripts/checks/baselines/be-audit.txt) 登记了上游生产依赖 **104 条高危/严重漏洞（96 high + 8 critical）**（2026-11-28 初始基线 102 条含 `fastify`、`@fastify/middie`、`@fastify/static`、`typeorm`、`mysql2`、`axios`、`handlebars` 等；2026-12-01 npm 官方对未改动锁文件中的既有上游传递依赖新公布 `GHSA-ghv9-86vm-4v8m cross-spawn`（high，用于构建/CLI 子进程，API/Worker 运行时无直接外部可控调用）与 `GHSA-v775-f652-7rv6 engine.io`（critical，源自上游 Socket.IO，不在资源工单核心链路上）），[`scripts/checks/baselines/fe-audit.txt`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/scripts/checks/baselines/fe-audit.txt) 登记 **4 条高危漏洞**（含 `xlsx`、`lodash`）；3）[`.gitleaks.toml`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/.gitleaks.toml) 配置了规则级最小放行。
- **风险**：长期带着上游运行时高危依赖基线（尤其 `fastify`/`@fastify/middie`/`mysql2`/`axios`/`engine.io`）跑在公网存在已知 CVE 暴露面；若前端生产 Nginx 构建产物未跑通 E2E，无法提前发现代理路径或资源路径偏差。
- **建议做法**：1）公网发布前在上游锁文件升级窗口优先升级核心运行时依赖（`fastify`、`@fastify/middie`、`@fastify/static`、`axios`、`mysql2`、`typeorm`、`handlebars`、`engine.io`/`@nestjs/platform-socket.io`、`cross-spawn`），若不使用 Socket/Netdisk 则一并裁剪冗余上游模块，逐步执行 `scripts/checks/audit-baseline.sh <backend|frontend> --update` 清零基线；2）每次修改 Nginx 或前端路由配置后，使用 `deploy/docker-compose.prod.yml` 构建产物跑核心 E2E 烟雾验证；3）在具备推送授权时验证 GitHub Actions 真实触发三作业全绿。
- **触发条件**：每次升级依赖锁文件、修改构建配置、或准备公网/正式版本发布前。
- **关联文件/行号**：[`.github/workflows/ci.yml`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/.github/workflows/ci.yml)、[`scripts/checks/audit-baseline.sh`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/scripts/checks/audit-baseline.sh)、[`scripts/checks/baselines/be-audit.txt`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/scripts/checks/baselines/be-audit.txt)、[`scripts/checks/baselines/fe-audit.txt`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/scripts/checks/baselines/fe-audit.txt)、[`.gitleaks.toml`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/.gitleaks.toml)。

---

## 2. 运维应急 Runbook

### 2.1 暂停对账轮次（`reconcile_failures >= 5`）巡检与人工复位 Runbook

**机制说明**（[`provision-reconciler.service.ts:194-213,306-336`](file:///Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration/backend/src/modules/resource-ticket/worker/provision-reconciler.service.ts#L306-L336)）：
当某个活动轮次（`QUEUED` / `RUNNING` / `RETRY_WAIT`）在对账期间连续遭遇非基础设施类异常（非 Redis 故障、非数据库连接故障、非 1213/1205 死锁）达到 `RES_RECONCILE_FAILURE_LIMIT`（默认 `5`）次后，对账器会输出 `event=reconcile.quarantined` 日志并让该轮次退出自动候选集（防止毒丸数据反复打断或占满扫描批次）。暂停期间工单对申请人仍显示 `PROVISIONING`。

#### Step 1：巡检发现被暂停轮次
1. **通过运维概览接口查询**（需管理员/审计员 JWT）：
   ```bash
   curl -s -H "Authorization: Bearer <ADMIN_TOKEN>" http://127.0.0.1:${QY_PROD_API_PORT:-18001}/api/res/ops/summary | jq '.data.executions.quarantined'
   ```
   关注 `total > 0` 及 `items[]` 中的 `executionId`、`ticketId`、`status`、`reconcileFailures`。
2. **检索 Worker 结构化日志定位报错类别**：
   ```bash
   DOCKER_CONTEXT=colima-qiyegd docker compose -p <proj> -f deploy/docker-compose.prod.yml logs --since 24h worker \
     | grep -E 'event=reconcile\.(row_failed|quarantined)'
   ```

#### Step 2：数据库排查关联上下文与防重开核验
> **红线**：复位之前必须先查明原因并核对云端/模拟云状态，禁止盲目清零！
```sql
-- 1. 查看被暂停轮次与所属工单详情
SELECT
  t.id AS ticket_id, t.status AS ticket_status, t.current_round, t.current_execution_id,
  t.instance_id, t.last_error_code, t.last_error_message,
  e.id AS execution_id, e.round_no, e.status AS exec_status,
  e.failed_attempts, e.max_attempts, e.requeue_count, e.reconcile_failures,
  e.lease_owner, e.lease_until, e.last_reconciled_at
FROM res_ticket_execution e
JOIN res_ticket t ON t.id = e.ticket_id
WHERE e.status IN ('QUEUED', 'RUNNING', 'RETRY_WAIT')
  AND e.reconcile_failures >= 5;

-- 2. 查看该轮次下的所有尝试与审计事件时间线（替换 <EXECUTION_ID> 与 <TICKET_ID>）
SELECT id, attempt_no, status, worker_id, error_code, provider_instance_id, started_at, finished_at
FROM res_ticket_attempt
WHERE execution_id = <EXECUTION_ID>
ORDER BY attempt_no ASC;

SELECT id, event_type, actor_type, actor_name, from_status, to_status, detail, created_at
FROM res_ticket_event
WHERE ticket_id = <TICKET_ID>
ORDER BY id DESC LIMIT 30;
```

#### Step 3：按根因分流处置
- **场景 A（代码缺陷或环境故障已修复，需交回对账器继续自动恢复）**：
  1. 先执行 `scripts/deploy.sh --project <proj> --env prod backup` 留存当前快照；
  2. 确认目标轮次仍属于活动状态且无外部人工介入冲突后，执行复位 SQL 清零失败计数：
     ```sql
     START TRANSACTION;
     SELECT id, status, reconcile_failures FROM res_ticket_execution WHERE id = <EXECUTION_ID> FOR UPDATE;
     UPDATE res_ticket_execution
     SET reconcile_failures = 0,
         last_reconciled_at = NULL
     WHERE id = <EXECUTION_ID>
       AND status IN ('QUEUED', 'RUNNING', 'RETRY_WAIT')
       AND reconcile_failures >= 5;
     COMMIT;
     ```
  3. 因 `last_reconciled_at` 置为 `NULL`（升序优先），Worker 对账器将在下一个 `15s` 周期优先拾取该轮次；观察 Worker 日志出现 `event=reconcile.scan` 且 `ops/summary` 中 `quarantined.total` 归零。
- **场景 B（工单状态异常或云侧已确认不可恢复，需人工止损）**：
  - 若核实云侧已实际创建出实例（匹配幂等键 `ticket-<ticketId>`），严禁重置重试导致歧义，应先核查数据库事件后再按运维工单补录或联系研发修复。
  - 若确认本轮彻底作废需让申请人重新发起或重试，在备妥备份后按事务顺序（先锁 `execution` 再锁 `ticket`）将轮次置 `FAILED`、工单置 `PROVISION_FAILED`，并追加审计事件记录人工处置原因。

---

### 2.2 Redis 整体故障时值班只读诊断路径

当 `/api/readyz` 返回 `503` 且 `checks.redis == "down"` 时，`JwtAuthGuard` 会阻断 `/api/res/ops/summary` 与 `/api/res/ops/metrics`。值班人员按以下只读路径排查：
1. **检查探针与容器健康状态**：
   ```bash
   curl -s http://127.0.0.1:${QY_PROD_API_PORT:-18001}/api/healthz
   curl -s http://127.0.0.1:${QY_PROD_API_PORT:-18001}/api/readyz
   scripts/deploy.sh --project <proj> --env prod ps
   ```
2. **检查 Redis 容器状态与日志**：
   ```bash
   DOCKER_CONTEXT=colima-qiyegd docker compose -p <proj> -f deploy/docker-compose.prod.yml logs --tail 100 redis
   DOCKER_CONTEXT=colima-qiyegd docker compose -p <proj> -f deploy/docker-compose.prod.yml exec -T -e REDISCLI_AUTH="$REDIS_PASSWORD" redis redis-cli INFO persistence
   ```
3. **直连 MySQL 只读替代 `ops/summary` 数据库视角**：
   ```sql
   SELECT status, COUNT(*) AS cnt FROM res_ticket GROUP BY status;
   SELECT id, ticket_id, status, requeue_count, reconcile_failures, lease_until, updated_at
   FROM res_ticket_execution
   WHERE status IN ('QUEUED', 'RUNNING', 'RETRY_WAIT')
   ORDER BY id ASC LIMIT 50;
   ```
4. **恢复验证**：Redis 恢复后确认 `/api/readyz` 在 3 秒内转回 `200`、API 与 Worker 容器在 30–50 秒内转回 `healthy`，并观察 Worker 对账器在 35 秒内自动补投故障窗口内遗漏的 `ENQUEUE_FAILED` 轮次。
