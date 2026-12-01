---
title: 资源工单 MVP 生产标准补齐（后继计划 003） - Plan
type: feat
date: 2026-11-28
status: completed
artifact_contract: spec-unified-plan/v1
artifact_readiness: implementation-ready
product_contract_source: spec-plan-bootstrap
execution: code
deepened: 2026-11-28
---

# 资源工单 MVP 生产标准补齐（后继计划 003） - Plan

## Goal Capsule

**目标**：工单中台在不上线、不接真实云的前提下，经得起生产标准的审视。开通链路出了问题能被看见、能被定位，单条坏数据不会卡住整个恢复；每次改动都有 CI 自动把关；"开通失败后无路可走"有可操作的出口，"资源什么时候到期""审批积压没人看"先做到看得见（到期后的处置与审批催办留待后续）；上线前仍要处理的事项有一份清单。

**变化与不变**：新增结构化日志、只读运维概览、匿名健康检查与 worker 容器健康状态、对账器单条隔离与补投上限、事务加锁顺序与死锁重试、配置类错误立即失败、失败单的"复制再申请"与管理员"重置轮次"、到期时间与临近到期提示、审批队列按等待时长排序、GitHub Actions CI、SIGTERM 实验与三类补强测试、上线前置清单。工单的状态集合与状态迁移、角色与数据范围规则、开通幂等语义、现有接口字段的含义保持不变（只增不改）；不改上游文件；不接真实云、不发布公网。

**推荐方案**：在已有边界上扩展（对账器、执行器、领域资格函数、查询服务、心跳服务、compose 与 `scripts/devenv.sh`），只在四处新增边界：项目自有的结构化日志封装、事务的死锁重试工具、运维概览控制器与健康检查中间件、CI 工作流及本机与 CI 共用的检查脚本。

**选择理由**：2026-11-28 对 HEAD `ab27242` 的只读盘点（7 个视角，P1、P2 经独立核实）没有发现 P1。缺口集中在恢复路径的健壮性、可观测与 CI，以及审批之后的业务出口；它们都能在现有数据模型与模块边界内补齐，不需要拆分服务或引入新的基础设施。

**评审焦点**：KTD3（轮次额度而不是清零轮次）、KTD8（对账器的错误分类：哪些结束扫描、哪些跳过、哪些计数）、KTD9（worker 侧先锁工单行与死锁重试）、KTD11（运维概览的权限与降级）、KTD12（探针绕开上游鉴权守卫）、KTD14 与 KTD15（CI 的组成，本机与 CI 共用检查脚本）。

**验收方式**：Verification Contract 中的命令在隔离环境实际运行并留存输出。CI 的首次真实运行需要推送授权；获授权前以本机运行同一套检查脚本与工作流静态检查为准，并在报告里如实标注。

**最大风险**：死锁窗口来自静态推断，难以稳定复现；CI 首次在 GitHub 上运行可能暴露本机未见的环境差异（依赖源、服务容器、历史提交里的疑似密钥）。前者用统一加锁顺序、有界重试与确定性重试测试兜底，后者在 U1 与 U14 先用本机等价运行和密钥扫描排查。

**权威层级**：本计划 Product Contract（其中四项范围决策由用户确认）> 当前源码、测试与运行证据 > 计划 001、002 与验证报告 > 调研结论与模型知识。

**停止条件**：（1）某项要求只能靠修改上游文件实现：按 KTD1 改为写入上线前置清单并在报告说明，不改上游；（2）实测发现会导致重复开通、越权或数据错误的缺陷：停下修订计划后再继续；（3）某项验证只能依赖真实云资源或公网发布；（4）gitleaks 在历史提交里发现真实密钥：停下并报告用户，由用户决定轮换与历史处理后再继续。

**执行画像与收尾**：Deep，16 个单元，分五个阶段，全部在隔离环境执行（colima profile `qiyegd`，经 `scripts/devenv.sh`）。在从 `feat/resource-ticket-mvp`（`ab27242`，PR 1 待合并）拉出的新分支 `feat/production-readiness` 上本地提交；推送、开 PR 与 CI 的真实运行另需授权。

**前序计划**：`docs/plans/2026-11-27-001-feat-resource-ticket-mvp-plan.md` 与 `docs/plans/2026-11-27-002-feat-resource-ticket-hardening-plan.md`（均为 `completed`，一字不改）。引用其中的编号时写全称（如"计划 002 KTD7"），不与本计划编号混用。

---

## Product Contract

### Summary

为工单中台补齐生产标准里缺失的部分：恢复路径的健壮性、开通链路的可观测、CI 自动把关，以及到期、审批积压、失败出口三项业务能力；上线前仍需处理的事项写成清单。

### Problem Frame

计划 001 交付了可运行的 MVP，计划 002 补上了 Redis 故障、多副本与跨浏览器的验证。2026-11-28 按用户的开发标准（并发与防御性编程、从业务痛点出发、方案不脱离评测、可观测、部署、安全四要素）做了一次只读盘点，没有 P1，但有四类缺口。

恢复路径：对账器遇到一条持续报错的候选会中断整次扫描，候选按编号升序取前 50 条，排在它后面的候选永远得不到处理；补投没有上限；健康的候选不刷新检查时间，会长期占满单批名额；开通结果事务先写事件、后升级工单行锁，存在死锁窗口，且全项目没有对死锁的重试。

可观测：执行器在尝试成功、失败与排定重试时不写日志，现有日志是没有固定字段的中文句子；没有任何运行指标，"开通现在健康吗、哪张单为什么卡住"只能查库；api 的健康检查只探测端口，worker 没有健康检查，也没有对队列错误和未处理异常的兜底。

评测与交付：没有 CI，回归全靠人工触发；没有依赖漏洞治理与密钥扫描。

业务：申请天数只是展示字段，开出去的资源何时到期无人知晓；审批队列按编号倒序，等得最久的申请最难被看到；开通失败用尽轮次后既不能重试也不能复制再申请，详情页的文案却提示"复制再申请"；云厂商的配置类错误（鉴权失败、请求被判非法）也按可重试处理，白白耗尽每轮的自动尝试与申请人的轮次。

### Actors

- A1. 申请人（员工）：提交申请、查看进度、重试或复制再申请。
- A2. 部门主管：审批本部门申请。
- A3. 管理员：全局查看、重置轮次、查看运维概览。
- A4. 审计员：全局只读、查看运维概览。
- A5. 值班运维：看日志、健康状态与运维概览，判断开通是否健康。系统里没有独立的运维角色，由运行环境的负责人用管理员或审计员账号承担；运维概览本期只有接口，没有页面与告警（见 Deferred）。
- A6. 开发者与评审者：提交与评审 PR，依赖 CI 结果。

### Requirements

**执行与恢复的健壮性**

- R1. 对账器处理某一候选出错时（Redis 故障与数据库连接故障除外），同一次扫描里的其他候选照常处理；同一候选连续失败达到上限后暂停对它的对账，并能被运维看到。
- R2. 对账器对同一执行轮次的补投次数有上限，达到上限后该轮按失败收尾；候选按"最久未检查优先"轮转，健康的候选不会长期占满单批名额。
- R3. 开通结果与工单命令的写事务遇到 MySQL 死锁或锁等待超时时有限次自动重试；worker 侧事务在写事件之前先锁定工单行。
- R4. worker 对队列错误、任务失败与卡死、未处理的异步异常都留下可检索的日志；启动时等待队列就绪有超时，超时即退出交给重启策略。
- R5. worker 收到 SIGTERM 时在宽限期内完成进行中的开通尝试再退出；宽限期不足被强杀时，工单仍收敛且不重复开通。

**可观测**

- R6. 开通链路的关键节点（尝试开始、成功、失败、排定重试、轮次终结、任务被丢弃、对账动作）各输出一条带固定字段的结构化日志，可按工单、轮次、尝试过滤；日志不含口令、令牌与申请内容。
- R7. 管理员与审计员可通过只读的运维概览查看：各状态工单数、最久待审批与最久未完成开通的时长、近期失败的轮次数、被暂停对账的轮次、即将到期与已到期的资源数、worker 在线情况与队列深度、对账器最近一次成功扫描的时间；其他角色不可访问。
- R8. api 提供匿名的存活与就绪检查（就绪检查数据库与 Redis，失败时快速返回且不泄露细节）；worker 容器的健康状态反映心跳是否正常。

**业务补强**

- R9. 云厂商返回配置类错误（HTTP 400、401、403、422）时，本轮立即失败、不再自动重试，且这一轮不计入工单的手动轮次上限；其他错误的重试行为不变。
- R10. 手动轮次用尽的开通失败工单：申请人可以"复制再申请"；管理员填写原因后可以"重置轮次"，重置后获得与新工单相同的轮次额度，历史轮次与事件保留。
- R11. 开通成功时记录到期时间（开通时间加申请天数）；列表与详情显示剩余天数，剩余不超过临近阈值时提示"即将到期"，过期后显示"已到期"；导出包含到期时间。不做自动回收与通知。
- R12. 审批队列中的待审批申请按提交时间从早到晚排列，并显示每条已等待多久；我的申请与工单追踪的排序不变。

**评测与交付**

- R13. 指向 `main` 的 PR 与推送都在 GitHub Actions 上自动运行：后端单测与集成测试、前端检查、限定范围 lint 与全量 lint 基线比较、依赖漏洞检查（只拦截高危与严重）、密钥扫描；任一项失败即标红。
- R14. 补齐三类测试：项目自有表结构迁移的回退往返、按路由的未登录与越权表驱动用例、Redis 故障期间已注销令牌仍被拒绝。

**文档**

- R15. 一份上线前置清单列出本计划有意不做、但上线前必须处理的事项（上游安全项、api 优雅退出、生产镜像与部署、真实云前置条件、指标与告警等），每项写明风险、建议做法与触发条件；README、架构说明与验证报告与实现一致。

### Acceptance Examples

- AE1. 配置类错误立即失败且不计轮次
  - **Covers:** R9
  - **Given:** 模拟云处于 `unauthorized` 模式，工单处于第 1 轮、配置的轮次上限为 3。
  - **When:** 主管审批通过。
  - **Then:** 本轮只产生 1 次尝试并失败，错误码为 `PROVIDER_CONFIG`；工单进入开通失败；有效轮次上限变为 4，申请人仍有 3 次手动重试机会；bull 不再调度该任务。
- AE2. 可重试错误的行为不变
  - **Covers:** R9
  - **Given:** 模拟云处于 `fail` 模式（503）。
  - **Then:** 每轮仍自动尝试 3 次，失败的轮次计入上限。
- AE3. 用尽轮次后复制再申请
  - **Covers:** R10
  - **Given:** 工单开通失败且有效轮次已用尽。
  - **Then:** 申请人看到"复制再申请"、看不到"重试"；复制打开预填的新建表单，提交后生成新工单，原工单不变。
- AE4. 管理员重置轮次
  - **Covers:** R10
  - **Given:** 工单开通失败且有效轮次已用尽。
  - **When:** 管理员填写原因后重置轮次。
  - **Then:** 记录一条重置事件（操作者、原因、重置前后的轮次与额度）；工单仍为开通失败，"重试"重新可用且剩余次数与新工单相同；历史轮次与事件不变。主管、申请人调用被拒绝（2004）；两个管理员同时重置只有一个成功。
- AE5. 到期时间与提示
  - **Covers:** R11
  - **Given:** 一张申请 7 天的工单在时刻 T 开通成功。
  - **Then:** 到期时间为 T 加 7 天；列表显示"剩余 7 天"；剩余不超过 3 天时显示"即将到期"；过期后显示"已到期"；详情页显示到期时间；导出包含到期时间。
- AE6. 审批队列按等待时长排序
  - **Covers:** R12
  - **Given:** 同部门先后提交 A、B 两张待审批申请。
  - **Then:** 审批队列中 A 在 B 之前，并显示各自已等待多久；提交时间相同时按编号升序；我的申请与追踪列表仍按编号倒序。
- AE7. 单条坏数据不阻塞对账
  - **Covers:** R1
  - **Given:** 编号最小的候选在对账时恒定抛出非 Redis 错误。
  - **Then:** 同一次扫描里其余候选照常处理；该候选连续 5 次失败后不再成为候选，并出现在运维概览的"暂停对账"列表中；Redis 错误仍结束整次扫描且不计数。
- AE8. 补投上限
  - **Covers:** R2
  - **Given:** 某轮的任务每次补投后都会丢失。
  - **Then:** 补投 5 次后，下一次对账把该轮按 `RECONCILE_REQUEUE_LIMIT` 失败收尾，此后不再写补投事件。
- AE9. 健康检查
  - **Covers:** R8
  - **Given:** MySQL 或 Redis 不可用。
  - **Then:** `/api/readyz` 在约 2 秒内返回 503，响应只有各依赖的可用标记；`/api/healthz` 仍返回 200。worker 心跳中断超过 30 秒后，容器在随后两次健康检查内显示 unhealthy，恢复后转回 healthy。
- AE10. 运维概览
  - **Covers:** R7
  - **Then:** 管理员与审计员得到计数、时长与 worker 快照；员工没有工单追踪的权限码，被权限码拦截；主管被拒绝（2004）；Redis 部分读取失败或超时时仍返回数据库部分，Redis 部分标记为不可用。Redis 整体不可用时上游鉴权无法完成，接口不可用（写入上线前置清单）。
- AE11. SIGTERM
  - **Covers:** R5
  - **Given:** 一次开通尝试正在进行。
  - **When:** worker 收到 SIGTERM。
  - **Then:** worker 在宽限期内完成尝试并以 0 退出，工单开通成功且只有一台实例；宽限期设为 1 秒被强杀时，工单经租约过期与对账仍收敛到开通成功、只有一台实例。
- AE12. CI 把关
  - **Covers:** R13
  - **Then:** 一个让集成测试失败、引入基线之外的高危依赖漏洞或带入密钥的改动，使对应作业变红；干净的改动三个作业全部为绿色。
- AE13. Redis 故障期间注销令牌仍被拒绝
  - **Covers:** R14
  - **Given:** 一个已注销的令牌。
  - **When:** Redis 停机或挂起。
  - **Then:** 用该令牌请求工单接口不会得到 2xx。

### Success Criteria

- 盘点中经核实的 P2 缺口：项目自有部分全部关闭；涉及上游的两项写入上线前置清单，并写明风险与建议做法。
- 新增与既有测试全部通过；CI 工作流在本机等价运行通过（本计划的完成条件）。获推送授权后，GitHub 上的首次运行三个作业均为绿色（授权后的跟进验收，不计入本计划的完成判定）。
- 三项业务能力可在 E2E 与演示数据中看到。

### Scope Boundaries

- 本计划包含 R1–R15。
- 用户决定本计划不做：每人在途工单上限；修改上游文件。

#### Deferred to Follow-Up Work

- 到期后的自动回收与续期审批；到期与审批的通知、催办。
- 审批超时升级、主管代理与转交；主管本人申请的审批路由。
- 按人、按部门的配额与成本。
- Prometheus 指标、OpenTelemetry 追踪与告警渠道；运维概览的前端页面。
- CI 中运行验收、E2E 与故障注入类实验（需要完整服务栈）。
- E2E 改为对前端生产构建运行，以及 `openPage` 等待目标页面就绪（计划 002 验证报告 15.4）。
- 计划 002 原文的待修订项（计划 002 验证报告 10.5 与 14.1）。

#### Outside this product's identity

- 接入真实云、发布公网。

---

## Planning Contract

Product Contract 由本计划直接起草（`spec-plan-bootstrap`）。其中四项范围决策由用户在 2026-11-28 通过选择题确认：定位、上游文件、CI、业务补强（见 KTD1、KTD4、KTD14 的标注）；其余产品细节是下方 Assumptions 中的计划期假设，未经逐项确认。

### Key Technical Decisions

- KTD1. 不改上游文件。新代码全部放在项目自有目录，挂接沿用已在 `backend/src/app.module.ts` 注册的 `ResourceTicketModule`，本计划不再改动该文件。MVP 时改过的三个上游文件（`backend/src/constants/error-code.constant.ts`、`frontend/src/permission/permCode.ts`、`backend/src/app.module.ts`）属于既有偏离，记入上线前置清单。(session-settled: user-approved — 未选"允许最小补丁"：保持随时能同步上游；代价是 api 优雅退出等事项只能写进清单)
- KTD2. 不新增业务码。重置轮次的拒绝复用 2002（状态不允许）、2003（版本冲突）、2004（无权操作），避免再改上游的业务码文件。
- KTD3. 用"轮次额度"而不是清零轮次。`res_ticket` 新增 `round_credit`（默认 0），有效上限等于配置的 `maxRounds` 加 `round_credit`；`current_round` 与执行轮次的 `round_no` 语义不变。重置轮次把额度设为 `current_round`，即重新获得 `maxRounds` 轮；配置类错误在收尾的同一事务里把额度加 1；其他失败（自动尝试用尽、执行器反复中断、补投达到上限）与现在一样计入轮次，不返还额度。所有判定点（资格函数、重试的条件更新、冲突解释、终态判断、视图、前端轮询与轮次展示）统一改用有效上限，视图新增 `roundLimit`。不选"清零 `current_round`"：会与唯一键 `uk_res_ticket_execution_round` 冲突，并打乱轮次编号。
- KTD4. 配置类错误的判定与处理。`CloudProviderClient` 把 HTTP 400、401、403、422 归为新的 `PROVIDER_CONFIG`，标记不可重试；404、408、409、429、5xx、超时与连接失败维持现有分类与重试。执行器遇到 `PROVIDER_CONFIG` 直接按最终失败收尾；处理器在抛出前调用 bull 4 的 `job.discard()`，bull 不再调度这次任务（bull 4.16.5 的 `moveToFailed` 只在未丢弃时重试，已在 `node_modules/bull/lib/job.js` 核实）。(session-settled: user-directed — 在业务补强里选择了"开通失败的出口"，其中写明 400/401/403/422 直接失败、不消耗申请人的重试次数)
- KTD5. 重置轮次与复制再申请。新动作 `RESET_ROUNDS`，路由 `POST /api/res/tickets/:id/reset-rounds`，请求体为版本号与原因（去空白后 2–500 字）。控制器复用 `res:ticket:retry` 权限码，领域层只放行管理员，且要求工单为开通失败、有效轮次已用尽。条件更新带版本号，写 `ROUNDS_RESET` 事件，不自动入队。复用权限码而不新增：避免改上游 `permCode.ts` 与菜单种子，管理员本就绕过权限码，真正的限定在领域层。复制再申请只放宽资格函数：COPY 额外允许"开通失败且有效轮次已用尽"，前端沿用现有的预填新建流程。
- KTD6. 到期时间。`res_ticket.expires_at`（datetime(3)，可空）在开通成功的工单更新里写入，与 `finished_at` 一起改用数据库时钟：`NOW(3)` 与 `DATE_ADD(NOW(3), INTERVAL duration_days DAY)`。存量开通成功的工单用数据迁移按 `finished_at` 回填，为空时取该工单开通成功事件的时间。剩余天数与"即将到期 / 已到期"由前端纯函数按 `expiresAt` 计算，临近阈值由后端配置 `expiryWarningDays`（默认 3）经 `/meta` 下发，运维概览用同一阈值计数。不选"服务端计算剩余天数"：列表不轮询，服务端算出的值同样会过期，还多一个随时间变化的字段。
- KTD7. 审批队列排序。只在审批列表、且状态为待审批（缺省值）时按 `submitted_at ASC, id ASC` 排序；其他状态，以及我的申请与追踪列表，维持 `id DESC`。新增复合索引 `(applicant_dept_id, status, submitted_at, id)`。已等待时长由前端按 `submittedAt` 计算，小于 0 时按 0 显示。
- KTD8. 对账器的逐行隔离与错误分类。队列服务里任何 Redis 操作失败（超时与非超时）都抛同一类 Redis 操作错误，对账器遇到它结束本次扫描且不计数，与现有超时处理一致。数据库连接类错误（连接断开、被拒、连接数耗尽）同样结束本次扫描且不计数，避免基础设施抖动把健康的轮次计入暂停。MySQL 死锁与锁等待超时直接跳过该行、不计数，下一次扫描再处理（单行事务内含入队，不做整笔重试，见 KTD9）。其余错误回滚该行后，另开短事务把该轮的 `reconcile_failures` 加 1，记录日志并继续下一行；计数达到上限（默认 5）的轮次退出候选集，恢复靠运维按上线前置清单里的步骤清零。暂停不按失败收尾：失败收尾在同一行上执行，多半会遇到同样的错误，需要人工诊断；暂停期间工单对申请人仍显示开通中，运维概览列出被暂停的轮次（是否改为按失败收尾见 Open Questions）。候选按 `last_reconciled_at`（空值优先）、`id` 排序，每处理完一行都更新 `last_reconciled_at`，对账成功时清零计数。补投前检查 `requeue_count`，达到上限（默认 5）则按 `RECONCILE_REQUEUE_LIMIT` 用现有失败收尾路径结束本轮，否则补投并把计数加 1。扫描继续沿用现有的防重入标志，同一进程内不会重叠；多个副本之间由单行事务里的行锁复核保证只处理一次。
- KTD9. 加锁顺序与死锁重试。worker 侧会更新工单的事务（开通结果、对账器失败收尾）在锁定执行轮次之后、写任何尝试与事件之前，先 `SELECT ... FOR UPDATE` 锁定工单行；命令侧保持"先更新工单"的顺序，且不锁已有的执行轮次。新增 `withDeadlockRetry`：遇到 1213、1205 时整笔事务至多重试 2 次，随机退避 20–100ms，只用于命令事务与开通结果事务。这两类事务里没有外部副作用：命令侧在提交后才入队（`enqueueAfterCommit`），云厂商调用在开通结果事务之外。对账单行事务不做整笔重试：它在持有行锁时入队（任务号确定，重复入队没有副作用），遇到死锁就跳过该行（KTD8）。若这笔事务在入队之后回滚，这次补投不留事件与计数，下一次扫描看到任务已存在会判为健康；任务本身是正确的，反复丢失仍会被补投上限拦住，这一限制在报告里如实写明。不选"只加重试、不改顺序"：可复现的死锁会被重试掩盖，统一顺序才去掉根因。架构姿态：new（项目内没有现成的事务重试设施，`utils/mysql-errors.ts` 只识别唯一键冲突）。
- KTD10. 结构化日志。新增项目自有的薄封装，每条日志是单行 `event=<事件名> k=v ...`，值含空格或等号时加双引号；固定字段 `ticketId executionId attemptNo workerId errorCode httpStatus durationMs`，其他字段按字母序附后。经 Nest `Logger` 输出并把类名写进消息，因为上游 `LoggerService.warn` 在 JSON 文件里丢 context。只接受白名单字段，不记录申请人、用途说明、口令、令牌与云厂商原始响应。不选"替换上游 LoggerService 输出 JSON"：要改上游文件。架构姿态：new（项目内没有可承载字段约束的现有日志设施）。
- KTD11. worker 快照与运维概览。worker 心跳时另写 `res:worker:snapshot:<WORKER_ID>`（JSON，TTL 与心跳相同），包含队列深度（bull `getJobCounts`，经 Redis 等待上限）与对账器最近一次扫描、最近一次成功扫描的时间和统计；现有心跳键与 `/meta` 的 `online/workers/lastSeenAt` 不变。运维概览 `GET /api/res/ops/summary`：控制器复用 `res:ticket:track`（员工没有这个权限码，被权限码拦截），服务层只放行数据范围为 ALL 的角色（管理员、审计员），其余（主管）返回 2004；数据库部分与 Redis 部分分开取，Redis 部分读取失败或超时时返回数据库部分并标记 Redis 部分不可用；只返回计数、时长与 ID。Redis 整体不可用时，上游全局鉴权守卫在进入控制器之前就要查询 Redis，接口不可用；这一限制写入清单，届时改查数据库与日志。不引入 Prometheus：需要新依赖和抓取设施，本机 MVP 没有消费方，写入上线前置清单。架构姿态：extend，心跳服务与 `WorkerStatusService` 是现有的状态来源，运维概览在已注册的 `ResourceTicketModule` 内新增控制器与服务，不另建模块。
- KTD12. 健康检查。项目模块新增 `GET /api/healthz`（存活，不查依赖）与 `GET /api/readyz`（MySQL `SELECT 1` 与 Redis `PING`，各 2 秒上限，失败返回 503，响应只有各依赖的 up/down；同一时刻至多一次在途检查，并发请求共用结果）。两条路径由 `ResourceTicketModule` 注册的 Nest 中间件直接响应，不进入控制器。原因：上游全局鉴权守卫在判断公开路由之前，就对白名单以外的每个请求查询 Redis 里的令牌黑名单（`backend/src/modules/auth/guards/jwt-auth.guard.ts`），只加 `@Public()` 的探针会在 Redis 故障时卡在守卫里；中间件先于守卫、限流与拦截器执行，又不用改上游文件。若执行期确认 Fastify 下中间件不能干净地结束响应，改为在模块初始化时经 `HttpAdapterHost` 直接在 Fastify 实例上注册这两条路由（上游 `fastify.adapter.ts` 的 onRequest 钩子已用同样方式直接回复），同样绕开守卫，并在报告说明。全局前缀没有排除项，路径在 `/api` 下。compose 中 api 的健康检查改为请求 `/api/readyz`；worker 每次心跳写 Redis 成功后刷新容器内的 `/tmp/res-worker-heartbeat`，健康检查判断该文件 30 秒内被更新过。不健康只用于可见性，compose 不会因此自动重启，这一点写入清单。架构姿态：extend，上游健康模块需要登录与权限码，且网络检查会访问外网，不适合作探针，因此在 `ResourceTicketModule` 内新增探针中间件与服务。
- KTD13. worker 的启动与关闭。compose 为 worker 设 `stop_grace_period: 30s`（大于调用超时 5 秒、租约 7 秒与事务时间之和）；对账器在关闭时停止调度并等待进行中的扫描（上限 10 秒）；60 秒启动超时覆盖从创建应用上下文（含首次心跳，心跳服务在这一步就写 Redis）到 `queue.isReady()` 的全过程；`backend/src/worker.ts` 注册 `unhandledRejection` 与 `uncaughtException`，记录结构化日志后以 1 退出。不做"关闭时主动释放租约"：宽限期内尝试能完成，强杀路径已有租约过期与对账兜底，额外逻辑要改锁顺序与计数口径。api 进程在 `NODE_ENV=development` 下不开关闭钩子（上游 `main.ts`），维持现状并写入清单。
- KTD14. CI。根目录 `.github/workflows/ci.yml`：PR 与推送到 `main` 时运行，可手动触发，安全作业另加每周定时（backend 与 frontend 作业用作业级条件跳过定时触发）；`permissions` 默认只有 `contents: read`，security 作业另加 `pull-requests: read`（gitleaks-action 在 PR 事件上经 API 读取提交列表），同一分支的旧运行自动取消；三个作业 `backend`、`frontend`、`security`，名称固定以便将来设分支保护；第三方 Action 固定到提交哈希；除自动提供的 `GITHUB_TOKEN` 外不使用任何 secrets。数据库与 Redis 用仓库自己的 `docker-compose.yml` 只起 mysql 与 redis（与本机配置一致）；Node 22.22.2、pnpm 10.34.9 与开发镜像一致；依赖源固定为 npm 官方源。(session-settled: user-directed — 选了"启用 GitHub Actions"而不是"先做本地一键流水线")
- KTD15. 检查脚本单一来源。新增 `scripts/checks/`：前端检查、后端限定范围 lint、全量 lint 基线比较、依赖漏洞检查（有基线时与基线比较）。本机 `scripts/devenv.sh` 与 CI 都调用这些脚本，不再各自维护文件清单；限定范围按项目自有目录而不是逐个文件列出。基线文件放在 `scripts/checks/baselines/`，只在出现基线之外的新问题时失败，基线更新单独提交并说明原因。lint 基线有实测依据：上游代码已有 lint 问题（计划 002 U1 建立的基线），按文件比较，不含行号。依赖漏洞只拦截高危与严重：U1 实测已有这类漏洞时才建基线，按公告编号与包名比较；没有时直接按阈值失败，不建基线文件。架构姿态：compose / thin-glue，脚本只负责编排与比较，规则仍由 eslint、vp、pnpm audit 决定。
- KTD16. 测试补强的落点。迁移回退往返放在后端集成测试（CI 会运行）。按路由的越权表分两层：集成测试核对路由表与控制器元数据一致（CI 会运行），验收测试对运行中的 api 逐条请求（本机运行）。Redis 故障期间注销令牌的断言加在 `redis-fault-test`（本机运行，需要真实停掉 Redis）。SIGTERM 与健康状态实验沿用"宿主机注入、dev 容器内断言"的模式。

### Assumptions

以下是计划期假设，未经用户逐项确认；实施中若发现不成立，按 Open Questions 处理。

- **临近到期阈值**：剩余不超过 3 天为"即将到期"（配置项 `expiryWarningDays`，默认 3）；剩余天数向上取整到天；剩余天数与已等待时长只在页面加载与刷新时计算。
- **重置轮次**：重置后获得 `maxRounds` 轮（与新工单相同）；原因必填 2–500 字；不限制重置次数，每次留事件。
- **配置类错误的范围**：400、401、403、422；404、408、409、429 仍按可重试处理。配置类失败后的重试权限与现状一致（申请人、同部门主管、管理员）；每次配置类失败都返还额度，申请人可反复重试同一张工单；每次重试只产生一次立即失败（一个执行轮次、一次尝试、一次云厂商调用及相应事件），不创建资源。返还额度没有累计上限，是否加上限见 Open Questions。
- **阈值默认值**：对账失败上限 5、补投上限 5、死锁重试 2 次、worker 宽限期 30 秒、启动超时 60 秒、worker 健康检查判定 30 秒、每 5 秒检查一次、连续 2 次失败判为 unhealthy、`start_period` 60 秒。
- **运维概览的读者**：只开放给数据范围为 ALL 的角色（管理员、审计员）。
- **存量回填**：演示数据里较早开通的工单回填后可能立即显示"已到期"，属预期。
- **CI 范围**：首版不运行验收、E2E 与故障注入类实验，它们继续在本机运行。

### Interface Contracts

| Interface / mode | Consumers | Canonical artifact | Contract summary | Compatibility | Verification |
| --- | --- | --- | --- | --- | --- |
| `POST /api/res/tickets/:id/reset-rounds` / greenfield | 前端追踪页与详情页（管理员） | `backend/src/modules/resource-ticket/ticket.controller.ts` 与 `dto/reset-rounds.dto.ts`，U7 创建 | 请求 `{ version, reason }`；成功返回更新后的工单视图；拒绝为 2001/2002/2003/2004 与参数校验错误 | 新增 | U7 集成与验收测试，U13 路由表 |
| `GET /api/res/ops/summary` / greenfield | 管理员、审计员、值班运维（API） | `backend/src/modules/resource-ticket/ops/ops.controller.ts`，U11 创建 | 数据库部分与 Redis 部分；Redis 部分读取失败或超时时 `redisAvailable=false`；员工被权限码拦截，主管 2004；只含计数、时长与 ID | 新增 | U11 集成测试，U13 路由表 |
| `GET /api/healthz`、`GET /api/readyz` / greenfield | compose 健康检查、值班运维 | `backend/src/modules/resource-ticket/ops/probe.middleware.ts`，U10 创建 | 匿名，由中间件直接响应，不经过鉴权守卫、限流与拦截器；readyz 失败返回 503，响应只有 `status` 与各依赖 up/down | 新增 | U10 集成测试，U12 运行栈实验 |
| 工单视图与动作 / evolution | 前端三个列表页、详情页、E2E | `backend/src/modules/resource-ticket/services/ticket-views.ts` 与 `frontend/src/api/resource-ticket/types.ts` | 新增 `expiresAt`（ISO 或 null）、`roundLimit`；`allowedActions` 可含 `RESET_ROUNDS`，并对用尽的失败单含 `COPY`；`maxRounds` 含义不变（配置值） | 只增字段 | U6–U8 集成测试、`fe:check` 类型检查、E2E |
| `/meta` / evolution | 前端 | `ticket.controller.ts` | 新增 `expiryWarningDays` | 只增字段 | U8 集成测试 |
| 事件类型与错误码 / evolution | 前端时间线、导出、运维 | `domain/ticket-status.ts`、`worker/cloud-provider.client.ts` | 新增事件 `ROUNDS_RESET`；新增错误码 `PROVIDER_CONFIG`、`RECONCILE_REQUEUE_LIMIT`；`EXECUTION_FAILED` 详情新增 `countsTowardLimit`、`httpStatus` | 只增值 | U4、U6、U7 测试，前端标签单测 |
| CSV 导出 / evolution | 导出文件的使用者 | `services/ticket-export.service.ts`、`domain/csv.ts` | 末尾新增"到期时间"列，既有列顺序不变 | 只增列 | U8 导出集成测试 |
| 模拟云模式 / evolution | 测试与演示 | `backend/src/modules/mock-cloud/mock-cloud.constants.ts` | 新增 `unauthorized`（401）、`unprocessable`（422） | 只增值，非法值仍回落 `success` | U6 模拟云集成测试 |
| worker 快照 / greenfield（内部） | api 运维概览 | `worker/worker-heartbeat.service.ts`，U11 创建 | Redis 键 `res:worker:snapshot:<WORKER_ID>`，JSON，TTL 与心跳相同 | 新增；现有心跳键不变 | U11 集成测试 |
| 心跳文件 / greenfield（内部） | compose worker 健康检查 | `worker/worker-heartbeat.service.ts` 与 `docker-compose.yml`，U16 创建 | 容器内 `/tmp/res-worker-heartbeat`，每次心跳成功后刷新，关闭时删除 | 新增 | U16 测试，U12 运行栈实验 |
| CI 工作流 / greenfield | GitHub、评审者 | `.github/workflows/ci.yml`，U14 创建 | 三个固定名称的作业；除自动提供的 `GITHUB_TOKEN` 外不使用 secrets | 新增 | U14 本机等价运行与 actionlint；推送后的真实运行 |

### Operational Signals

值班时要回答的问题决定了要哪些信号。本机 MVP 的负责人是值班运维（A5），实际由运行环境的开发者兼任。

| 信号 | 回答的问题与据此做的决定 | 关联字段 | 基数与隐私 | 证明方式 |
| --- | --- | --- | --- | --- |
| 执行链路日志 `attempt.*`、`retry.scheduled`、`round.*`、`job.discarded` | 某张工单为什么还没开通：在重试、配置错误还是轮次用尽；决定是等待、修配置还是让管理员重置轮次 | `ticketId`、`executionId`、`attemptNo`、`workerId` | 每次尝试一条；只有 ID、错误码与耗时，无申请内容 | U3 集成测试断言字段；按 `ticketId=<编号>` 过滤 `scripts/devenv.sh logs worker` 能得到完整链路 |
| 对账日志 `reconcile.scan`、`reconcile.row_failed`、`reconcile.quarantined` | 恢复机制是否在工作、有没有卡住的轮次；决定是否按清单处置暂停的轮次 | `executionId`、`ticketId`、计数 | 每次扫描一条加异常行；无申请内容 | U4 集成测试断言事件出现 |
| 运维概览 | 开通整体是否健康：积压、最久等待、近期失败、暂停列表、即将到期；决定先处理哪一类问题 | 执行轮次与工单编号（暂停列表最多 20 个） | 只有计数、时长与 ID；只对管理员与审计员开放 | U11 集成测试；运行栈上的一次调用摘录 |
| `/api/readyz` 与 api 容器健康状态 | api 能否服务请求：数据库与 Redis 是否可达；决定排查哪一个依赖 | 无 | 只有 up/down | U10 集成测试；U12 `health` 模式 |
| worker 容器健康状态 | worker 是否还活着并能写 Redis；决定是否重启 worker 或排查 Redis | 无 | 无业务数据 | U12 `health` 模式与 `sigterm-test` |
| worker 快照（队列深度、对账器最近成功时间） | 任务是否在堆积、对账器是否停摆 | `workerId` | 每个 worker 一个键，TTL 15 秒 | U11 集成测试 |

### High-Level Technical Design

可观测与健康检查的拓扑：

```mermaid
flowchart TB
  subgraph worker[worker 进程]
    EX[执行器与处理器] -->|结构化日志| LOG[(stdout 与 logs 目录)]
    RC[对账器] -->|结构化日志| LOG
    RC -->|最近扫描统计| HB[心跳服务]
    HB -->|心跳键与快照| R[(Redis)]
    HB -->|写成功后刷新| F[/tmp/res-worker-heartbeat]
  end
  subgraph api[api 进程]
    OPS[运维概览] -->|计数与时长| DB[(MySQL)]
    OPS -->|快照| R
    RZ[readyz 中间件，不经过鉴权守卫] --> DB
    RZ --> R
  end
  CW[compose worker 健康检查] -->|30 秒内是否更新| F
  CA[compose api 健康检查] --> RZ
```

对账器的单行处理：

```mermaid
flowchart TB
  S[取候选：未暂停、按最久未检查优先] --> P[单行事务：锁执行轮次再锁工单]
  P -->|健康或补投成功| OK[更新检查时间，计数清零]
  P -->|补投次数已达上限| LIM[按 RECONCILE_REQUEUE_LIMIT 失败收尾]
  P -->|Redis 操作错误或数据库连接错误| AB[结束本次扫描，不计数]
  P -->|死锁或锁等待| SK[跳过该行，不计数，下次扫描再处理]
  P -->|其他错误| CNT[短事务：失败计数加 1，记录日志]
  CNT -->|计数达到上限| Q[退出候选集，进入运维概览的暂停列表]
  OK --> N[下一行]
  LIM --> N
  SK --> N
  CNT --> N
```

轮次额度在几种情形下的取值（配置的 `maxRounds` 为 3）：

| 情形 | `current_round` | `round_credit` | 有效上限 | 还能手动重试吗 |
| --- | --- | --- | --- | --- |
| 审批后第 1 轮进行中 | 1 | 0 | 3 | 失败后可以 |
| 第 1 轮因配置类错误失败 | 1 | 1 | 4 | 可以，剩余 3 次 |
| 3 轮都因可重试错误失败 | 3 | 0 | 3 | 不可以；可复制再申请 |
| 管理员重置之后 | 3 | 3 | 6 | 可以，剩余 3 次 |

worker 的启动与关闭：

```mermaid
sequenceDiagram
  participant D as docker
  participant W as worker 进程
  participant Q as bull 队列
  participant R as Redis
  participant F as 心跳文件
  D->>W: 启动（先删除遗留的心跳文件）
  Note over W: 启动超时 60 秒，覆盖到队列就绪为止，超时以 1 退出
  W->>R: 首次心跳与快照（经 Redis 等待上限）
  W->>F: 写成功后刷新
  W->>Q: 等待队列就绪
  loop 每 5 秒
    W->>R: 心跳与快照
    W->>F: 写成功后刷新
  end
  D->>W: SIGTERM（宽限期 30 秒）
  W->>W: 对账器停止调度，等待进行中的扫描
  W->>Q: 关闭队列，等待进行中的任务写完结果
  W->>R: 删除心跳键
  W->>F: 删除心跳文件
  W-->>D: 以 0 退出
  Note over D,W: 宽限期不足被强杀时：租约过期后由对账器或 bull 的卡死检测交给其他 worker，云厂商侧靠幂等键只开一台
```

CI 的三个作业：

```mermaid
flowchart TB
  T[PR、推送到 main、手动触发] --> B[backend 作业]
  T --> FE[frontend 作业]
  T --> S[security 作业]
  W[每周定时] --> S
  B --> B1[起 mysql 与 redis：仓库自己的 compose]
  B1 --> B2[安装依赖：npm 官方源、锁文件不变]
  B2 --> B3[类型检查与单测]
  B3 --> B4[限定范围 lint 与全量 lint 基线]
  B4 --> B5[集成测试]
  FE --> F1[安装依赖] --> F2[前端检查脚本] --> F3[e2e 目录类型检查]
  S --> S1[依赖漏洞检查：backend 与 frontend]
  S --> S2[gitleaks 密钥扫描：按提交范围，检出完整历史]
```

### Output Structure

本计划新增的目录与文件（既有文件的修改见各单元）：

```text
.github/workflows/ci.yml
scripts/checks/
  fe-check.sh
  be-lint.sh
  lint-baseline.sh
  audit-baseline.sh
  baselines/
    be-lint.txt
    fe-lint.txt
    be-audit.txt      （仅当 U1 实测已有高危或严重漏洞）
    fe-audit.txt      （同上）
backend/src/modules/resource-ticket/
  observability/res-log.ts
  ops/probe.middleware.ts
  ops/probe.service.ts
  ops/ops.controller.ts
  ops/ops-summary.service.ts
  utils/transaction-retry.ts
  dto/reset-rounds.dto.ts
backend/src/migrations/
  1795824000000-res-ticket-production-readiness.ts
  1795824000001-res-ticket-expires-backfill.ts
backend/test/support/route-table.ts
backend/test/acceptance/sigterm-phases.ts
backend/test/acceptance/authz-matrix.acc-spec.ts
docs/operations/pre-launch-checklist.md
docs/validation/2026-11-28-production-readiness-test-report.md
```

### Implementation Scope Boundaries

考虑过、但不在本计划构建（理由与改变决定的证据）：

- 运维概览的进程内缓存：只有管理员与审计员访问，查询量低；出现性能问题的证据时再加。
- 关闭时主动释放租约：见 KTD13。
- 被暂停对账的轮次自动解除：暂停通常意味着需要修复的缺陷，自动重试只会重复报错；改为清单里的人工处置步骤（是否改为按失败收尾见 Open Questions）。
- 限制配置类失败返还额度的次数：会改变用户已定的"不消耗申请人重试次数"，交给用户决定（见 Open Questions）；本机对接模拟云，每次重试需要人工操作，并受上游全局限流约束。
- 在前端绕过上游权限类型新增权限码：见 KTD5。
- 通过改 compose 的 `NODE_ENV` 让 api 开启关闭钩子：会改变 env 文件的选择，波及面大；写入清单。

### Evidence & Limitations

- **盘点**：2026-11-28 对 HEAD `ab27242` 的只读盘点，7 个视角，P1/P2 经独立核实者对照源码确认；结论是 advisory 输入，本计划已用下方调研的源码引用重新核对。
- **调研**：同一 HEAD 上 4 个子系统的只读调研与 1 次流程分析。关键引用：对账器 `backend/src/modules/resource-ticket/worker/provision-reconciler.service.ts`（候选查询、只特判 Redis 超时的循环）；执行器 `worker/provision-executor.service.ts`（结果事务先写事件后更新工单）；错误分类 `worker/cloud-provider.client.ts`；轮次判定 `domain/allowed-actions.ts`、`services/ticket-command.service.ts`；唯一键 `uk_res_ticket_execution_round` 与事件外键在 `backend/src/migrations/1795737600000-res-ticket-schema.ts`；公开路由装饰器 `backend/src/modules/auth/decorators/public.decorator.ts`；上游日志 `backend/src/shared/logger/logger.service.ts`；compose 的 mysql、redis 默认口令与 `TMPDIR=/tmp`。
- **外部核实**（2026-11-28，经 `gh api` 查询官方仓库的最新发布）：`actions/checkout` v7.0.1（`3d3c42e5aac5ba805825da76410c181273ba90b1`）、`actions/setup-node` v7.1.0（`949feb2413d6458794dcd2491c4babbbce0c15c1`，支持 `cache: pnpm`）、`pnpm/action-setup` v6.1.1（`73e46992e05b19abd31f2f3c20e0e7370d762115`，支持 `version` 输入）、`actions/upload-artifact` v7.0.2（`cf430e030ddbb5b0abf93d22962f4752f3646cd9`）、`gitleaks/gitleaks-action` v3.0.0（`e0c47f4f8be36e29cdc102c57e68cb5cbf0e8d1e`，个人账号仓库不需要许可证，运行时为 Node 24）。GitHub 托管运行器已于 2026-09-16 移除 Node 20。
- **本地核实**：bull 4.16.5 的 `Job#discard`；`CommonEntity.updatedAt` 是 `@UpdateDateColumn`。
- **文档评审中的核实**（2026-11-28，对照源码）：上游全局鉴权守卫在判断公开路由之前就查询 Redis（`backend/src/modules/auth/guards/jwt-auth.guard.ts`）；对账器在持有行锁的事务内入队（`provision-reconciler.service.ts` 的单行处理），命令侧在提交后入队（`ticket-command.service.ts` 的 `enqueueAfterCommit`）；员工角色没有 `res:ticket:track`（`backend/src/migrations/1795737600001-res-ticket-seed.ts`）；gitleaks-action v3.0.0 在 PR 事件上经 API 读取提交列表并按提交范围扫描（其 `src/gitleaks.js`）。
- **未核实，列入 U1**：死锁窗口能否复现；令牌注销记录的存放位置与 Redis 不可用时的鉴权行为；`pnpm audit` 在官方源下的结果；gitleaks 对全部历史的命中项；项目自有目录作为限定范围 lint 输入时的现状；TypeORM 更新是否总刷新 `updated_at`（读回确认）；Fastify 下 Nest 中间件能否直接结束响应、全局前缀是否作用于中间件路径；api 从启动到健康检查首次通过的耗时。

### System-Wide Impact

- 后端 api（in-scope）：新增重置轮次与运维概览两条路由，以及由中间件响应的 `healthz`、`readyz`；工单视图与 `/meta` 新增字段；命令事务加死锁重试。
- worker（in-scope）：执行器、处理器、对账器、心跳服务的行为变化；启动超时与关闭流程。
- 数据（in-scope）：`res_ticket` 与 `res_ticket_execution` 新增列与索引；一次到期时间回填。
- API 与事件契约（in-scope）：见 Interface Contracts，全部为新增。
- 前端（in-scope）：审批队列、三个列表的到期列、详情页的到期信息、失败提示与新动作。
- 运维与环境（in-scope）：compose 健康检查与宽限期；`scripts/devenv.sh` 新增 `sigterm-test` 与 `redis-fault-test health`，并改为调用共用检查脚本。
- CI（in-scope）：新工作流，消耗私有仓库的 Actions 额度。
- 上游代码（out-of-scope：KTD1）。
- 真实云与公网（out-of-scope：产品定位）。

### Risks & Dependencies

| 风险 | 影响 | 缓解 |
| --- | --- | --- |
| 死锁窗口难以稳定复现 | 修复无法用失败用例证明 | 统一加锁顺序、确定性的重试测试、对锁顺序的等待观察与表征压力测试；报告如实写明 |
| CI 首次运行的环境差异（依赖源、服务容器端口、pnpm 按 `packageManager` 切换版本、husky） | 首次运行变红 | U1 先在隔离环境按 CI 的方式运行；pnpm 版本固定；`backend/.npmrc` 已关闭 `package-manager-strict` |
| 依赖漏洞公告随时间变化 | 与改动无关的 PR 变红 | 基线比较只对基线之外的高危与严重漏洞失败；每周定时作业；失败信息写明处理方式 |
| gitleaks 命中历史里的开发默认口令或测试令牌 | 需要逐条判定 | U1 本机扫描；确认为误报的用配置文件放行并在报告说明；若是真实密钥，按停止条件 4 处理 |
| 轮次额度改变了多个判定点的口径 | 前后端或服务端各处不一致 | U6 汇总全部判定点并逐一测试；前端统一用 `roundLimit` |
| api 健康检查改用 readyz 后，Redis 故障时 api 显示 unhealthy | 等待 api healthy 的脚本超时 | U10 核对 `scripts/devenv.sh` 里等待 api 健康的位置；故障实验在复位后才等待 |
| 探针中间件在 Fastify 下的行为与预期不同 | 探针仍经过鉴权守卫，或响应被重复发送 | U1 只读核实依赖源码，U10 集成测试断言探针请求不经过守卫；不成立时按 KTD12 改用 `HttpAdapterHost` 注册路由 |
| 宿主机负载影响时序类实验 | 结果不可信 | 沿用计划 002 第 4 轮的负载记录与有条件重跑规则 |
| 表结构迁移与回填 | 新旧代码与表结构不匹配，或回填写错存量数据 | 新增列都可空或有默认值，旧代码在新表结构上照常运行；回退走迁移的 down，往返由 U2 的集成测试证明；回填只处理到期时间为空的已开通工单，可重复执行，回退时置空；隔离环境的数据可随时用 `demo --reset` 重建，不涉及生产数据与备份 |

### Open Questions

均为非阻塞，按默认处理：

- 运维概览是否需要前端页面：默认不做（Deferred）。
- 被暂停对账的轮次如何恢复：本计划在清单里写人工处置步骤，管理接口后续再做。是否改为按失败收尾、让申请人能重试或复制再申请，由用户决定；默认维持人工处置（理由见 KTD8）。
- 配置类错误返还额度是否设累计上限（例如单张工单累计返还不超过 `maxRounds` 次，之后需管理员重置）：会改变用户已定的"不消耗申请人重试次数"，由用户决定；默认不设，上线前置清单登记。
- 是否在 GitHub 上设分支保护：属于仓库设置，由用户决定；本计划只保证作业名稳定。

### Sequencing

```mermaid
flowchart TB
  U1 --> U2
  U1 --> U3
  U1 --> U5
  U2 --> U4
  U3 --> U4
  U5 --> U4
  U2 --> U6
  U3 --> U6
  U5 --> U6
  U6 --> U7
  U2 --> U8
  U5 --> U8
  U2 --> U9
  U3 --> U10
  U3 --> U16
  U4 --> U16
  U4 --> U11
  U8 --> U11
  U16 --> U11
  U4 --> U12
  U10 --> U12
  U16 --> U12
  U7 --> U13
  U10 --> U13
  U11 --> U13
  U1 --> U14
  U13 --> U14
  U12 --> U15
  U14 --> U15
```

五个阶段：基础（U1–U3）、恢复健壮性（U5、U4、U6）、业务补强（U7–U9）、可观测与运维（U10、U16、U11、U12）、评测与交付（U13–U15）。U14 可在 U1 之后先搭骨架，最终验证放在 U13 之后。破坏性实验（`crash-test`、`redis-fault-test`、`multi-worker-test`、`sigterm-test`）与其他测试严格串行。

---

## Implementation Units

| U-ID | 标题 | 主要文件 | 依赖 |
| --- | --- | --- | --- |
| U1 | 新分支、基线与执行期核实 | `docs/validation/2026-11-28-production-readiness-test-report.md` | 无 |
| U2 | 数据模型迁移与回退往返测试 | `backend/src/migrations/1795824000000-*.ts`、`1795824000001-*.ts`、两个实体 | U1 |
| U3 | 结构化日志与执行链路日志 | `observability/res-log.ts`、执行器、处理器 | U1 |
| U4 | 对账器健壮性 | `worker/provision-reconciler.service.ts`、`queue/provision-queue.service.ts` | U2、U3、U5 |
| U5 | 加锁顺序与死锁重试 | `utils/transaction-retry.ts`、执行器、命令服务 | U1 |
| U6 | 配置类错误立即失败且不计轮次 | `worker/cloud-provider.client.ts`、执行器、处理器、领域判定、模拟云 | U2、U3、U5 |
| U7 | 复制再申请与管理员重置轮次 | `domain/allowed-actions.ts`、命令服务、控制器、前端动作 | U5、U6 |
| U8 | 到期时间与临近到期提示 | 执行器、视图、导出、前端列与详情 | U2、U5 |
| U9 | 审批队列按等待时长排序 | `services/ticket-query.service.ts`、`approval/index.vue` | U2 |
| U10 | api 存活与就绪检查 | `ops/probe.middleware.ts`、`ops/probe.service.ts`、`docker-compose.yml` | U3 |
| U11 | worker 快照与运维概览 | `ops/ops-summary.service.ts`、`ops/ops.controller.ts`、心跳服务 | U4、U8、U16 |
| U12 | SIGTERM、健康状态与注销令牌实验 | `scripts/devenv.sh`、`test/acceptance/sigterm-phases.ts`、`redis-fault-phases.ts` | U4、U10、U16 |
| U13 | 按路由的越权表测试 | `test/integration/route-table.int-spec.ts`、`test/acceptance/authz-matrix.acc-spec.ts` | U7、U10、U11 |
| U14 | GitHub Actions CI 与共用检查脚本 | `.github/workflows/ci.yml`、`scripts/checks/*` | U1、U13 |
| U15 | 上线前置清单与文档同步 | `docs/operations/pre-launch-checklist.md`、README、架构说明、报告 | U12、U14 |
| U16 | worker 健康状态、启动与关闭兜底 | 心跳服务、`worker/worker-bootstrap.ts`、`worker.ts`、`docker-compose.yml` | U3、U4 |

下文的后端路径如未写全，均相对 `backend/src/modules/resource-ticket/`。

### U1. 新分支、基线与执行期核实

**Goal**：在新分支上记录改动前的基线，并核实执行期才能确认的事实。

**Requirements**：支撑 R1–R15。

**Dependencies**：无。

**Files**：

- 新建：`docs/validation/2026-11-28-production-readiness-test-report.md`（第 1 节）、`docs/validation/2026-11-28-production-readiness-logs/`（输出摘录）

**Approach**：

1. 从 `feat/resource-ticket-mvp`（`ab27242`）拉出 `feat/production-readiness`。
2. 运行 `scripts/devenv.sh test`、`test:int`、`acceptance`、`fe:check` 与全量 lint 基线比较，记录用例数与结果作为回归基线。
3. 核实并记录：`Job#discard` 在类型声明中可用；TypeORM 更新后 `updated_at` 是否刷新（读回确认）；按 CI 的方式只起 mysql 与 redis 时的端口与口令；`/tmp` 在 worker 容器内是本地路径；令牌注销记录的存放位置与 Redis 不可用时鉴权的实际行为（只读上游源码）；Fastify 下 Nest 中间件能否直接结束响应、全局前缀是否作用于中间件路径（只读依赖源码）；api 从启动到健康检查首次通过的耗时（U10 据此定 `start_period`）；以项目自有目录作为限定范围 lint 的输入时的错误数；`pnpm audit --prod` 在官方源下的结果（基线输入）；用固定版本的 gitleaks 镜像扫描全部历史并逐条判定。

**Test expectation**：none -- 基线与核实，不改行为。

**Verification**：报告第 1 节列出基线数字、各项核实结论与 gitleaks 命中项的判定；工作区除报告外无改动。

### U2. 数据模型迁移与回退往返测试

**Goal**：一次性加入本计划需要的列与索引，并让项目自有迁移的回退路径进入自动化回归。

**Requirements**：R1、R2、R9、R10、R11、R12、R14。

**Dependencies**：U1。

**Files**：

- 新建：`backend/src/migrations/1795824000000-res-ticket-production-readiness.ts`（表结构）、`backend/src/migrations/1795824000001-res-ticket-expires-backfill.ts`（回填）
- 修改：`entities/ticket.entity.ts`、`entities/ticket-execution.entity.ts`、`backend/test/support/ticket-fixtures.ts`
- 测试：`backend/test/integration/migrations.int-spec.ts`

**Approach**：

1. 表结构迁移（手写 SQL、显式命名、完整 down）：`res_ticket` 加 `expires_at datetime(3) NULL`、`round_credit int NOT NULL DEFAULT 0`，索引 `idx_res_ticket_dept_status_submitted (applicant_dept_id, status, submitted_at, id)` 与 `idx_res_ticket_status_expires (status, expires_at)`；`res_ticket_execution` 加 `requeue_count`、`reconcile_failures`（int，默认 0）与 `last_reconciled_at datetime(3) NULL`。down 先删索引再删列。
2. 回填迁移：只处理 `status = 'PROVISIONED' AND expires_at IS NULL` 的行，值取 `finished_at` 加 `duration_days` 天，`finished_at` 为空时取该工单 `PROVISIONED` 事件的 `created_at`；可重复执行；down 把这些行的 `expires_at` 置空。
3. 实体同步新列与 `@Index`，避免 `schema:log` 出现差异。

**Patterns to follow**：`backend/src/migrations/1795737600000-res-ticket-schema.ts`（写法与命名）、`1795737600001-res-ticket-seed.ts`（可重复的数据迁移）。

**Test scenarios**：

- 往返：回退本计划两个迁移与计划 001 的两个项目迁移后，`res_*` 与 `mock_cloud_*` 表全部消失，上游表的结构快照（`information_schema` 的列与索引）不变；再全部执行，结构与回退前的快照一致；测试结束前恢复到最新迁移并重新写入演示数据，不影响其他集成测试。
- 回填：开通成功且 `finished_at` 非空、开通成功但 `finished_at` 为空（有开通成功事件）、开通中、开通失败四类工单中，只有前两类得到到期时间，值分别为 `finished_at` 加天数与事件时间加天数；再次执行不改变已有值。
- 默认值：新插入的工单 `round_credit` 为 0；新执行轮次的三列为 0、0、NULL。

**Verification**：`scripts/devenv.sh test:int` 通过；`scripts/devenv.sh migrate` 在开发库执行成功，`demo --reset` 正常。

### U3. 结构化日志与执行链路日志

**Goal**：开通链路的关键节点各输出一条固定字段的日志，队列事件有兜底日志。

**Requirements**：R4、R6。

**Dependencies**：U1。

**Files**：

- 新建：`observability/res-log.ts`、`observability/res-log.spec.ts`
- 修改：`worker/provision-executor.service.ts`、`worker/provision.processor.ts`、`queue/provision-queue.service.ts`（现有日志改用封装）
- 测试：`backend/test/integration/provision-processor.int-spec.ts`

**Approach**（KTD10）：

1. 封装接收事件名与字段对象，输出 `event=attempt.failed ticketId=12 executionId=34 attemptNo=2 errorCode=PROVIDER_TIMEOUT durationMs=5003 final=false` 这样的单行；忽略 `undefined`；只接受白名单字段。
2. 执行器在尝试开始、成功、失败、排定重试、轮次终结处打点，事件名分别为 `attempt.started`、`attempt.succeeded`、`attempt.failed`、`retry.scheduled`、`round.failed` 与 `round.provisioned`。
3. 处理器注册 `@OnQueueError`、`@OnQueueFailed`、`@OnQueueStalled`，分别记录错误类别、`jobId` 与 `executionId`、`attemptsMade` 与是否最终、卡死任务的 `jobId`。

**Patterns to follow**：类内 `private readonly logger = new Logger(Class.name)` 的现有写法。

**Test scenarios**：

- 格式（单测）：固定字段顺序；值含空格或等号时加引号并转义；`undefined` 被忽略；其他字段按字母序附后。
- 白名单（单测）：传入 `purpose`、`password`、`token` 时不出现在输出里。
- 执行链路（集成）：替换 Logger 收集输出，跑一个"失败一次后成功"的轮次，依次出现 `attempt.started`、`attempt.failed`（`final=false`）、`retry.scheduled`、`attempt.started`、`attempt.succeeded`、`round.provisioned`，且都带 `ticketId` 与 `executionId`。
- 队列事件：直接调用三个处理函数断言字段；另用真实的 bull 失败链路覆盖一次失败事件。

**Verification**：单测与集成测试通过；在隔离栈上开通一张工单后，`scripts/devenv.sh logs worker` 能按 `ticketId=<编号>` 过滤出完整链路。

### U4. 对账器健壮性

**Goal**：单条候选的错误不再影响其他候选，补投有上限，候选公平轮转。

**Requirements**：R1、R2、R6。

**Dependencies**：U2、U3、U5。

**Files**：

- 修改：`worker/provision-reconciler.service.ts`、`queue/provision-queue.service.ts`、`queue/redis-timeout.ts`、`utils/mysql-errors.ts`（连接类错误）、`resource-ticket.config.ts`、`resource-ticket.config.spec.ts`
- 测试：`backend/test/integration/provision-reconciler.int-spec.ts`、`backend/test/integration/provision-queue.int-spec.ts`

**Approach**（KTD8）：

1. 队列服务里所有 Redis 操作的失败统一抛 Redis 操作错误（扩展现有 `RedisOpTimeoutError` 体系，超时与非超时可区分）；对账器遇到它结束本次扫描、不计数；数据库连接类错误同样结束本次扫描、不计数（`mysql-errors.ts` 增加识别）。
2. 单行事务遇到死锁或锁等待超时时跳过该行、不计数，不整笔重试（事务内含入队，见 KTD9），下一次扫描再处理。
3. 其他错误回滚该行后，另开短事务执行 `reconcile_failures = reconcile_failures + 1, last_reconciled_at = NOW(3)`（这一步失败只记日志），记录 `reconcile.row_failed` 并继续；计数达到上限时记录 `reconcile.quarantined`。
4. 候选查询增加 `reconcile_failures < 上限`，排序改为 `last_reconciled_at`（空值优先）、`id`；每处理完一行都在该行事务内更新 `last_reconciled_at`，对账成功时清零 `reconcile_failures`。若这次更新同时刷新了 `updated_at`，被检查过的行会在最小年龄窗口内退出候选集，属良性副作用；U1 读回确认后，测试按实际行为断言。
5. 补投前检查 `requeue_count`：达到上限则按 `RECONCILE_REQUEUE_LIMIT` 调用现有失败收尾；否则补投并在同一事务内加 1。
6. 每次扫描结束记录 `reconcile.scan`（scanned、healthy、requeued、failed、quarantined、aborted、durationMs），并保留最近一次扫描与最近一次成功扫描的统计，供 U11 读取。
7. 新增配置 `reconcileFailureLimit` 与 `requeueLimit`（默认 5），在 `assertTimingInvariants` 中校验为正整数。

**Execution note**：先写"编号最小的候选恒定抛错时其余候选仍被处理"的失败用例，再改实现。

**Patterns to follow**：现有的 Redis 超时早退（`reconcile` 循环）、`testConfig(overrides)`、计划 002 用 `performance_schema.data_lock_waits` 观察锁等待的写法。

**Test scenarios**：

- Covers AE7. 编号最小的候选在补投时恒定抛普通错误：同一次扫描里其余候选全部被处理；该行计数加 1；连续 5 次扫描后该行不再是候选，`reconcile.quarantined` 只出现一次。
- 第 k 行抛 Redis 操作错误（超时或非超时）或数据库连接类错误时结束扫描：已处理行的结果保留，任何行的计数都不变。
- 第 k 行抛 1213 或 1205：跳过该行、计数不变，同一次扫描里其余行照常处理，下一次扫描重新处理该行。
- 补投之后、写事件之前注入 1213：该行被跳过、计数不变，队列里只有一个该轮的任务；下一次扫描判为健康（这次补投没有事件，作为已知限制写入报告）。
- Covers AE8. 任务每次补投后都被删除：补投 5 次后，第 6 次对账把轮次置为失败、错误码 `RECONCILE_REQUEUE_LIMIT`，此后不再写补投事件。
- 60 个健康候选加 1 个需要补投的候选（编号最大），单批 50：两次扫描内该候选被补投。
- 失败过 2 次的行随后补投成功：计数回到 0。
- 两个对账器同时处理同一行：`requeue_count` 只加 1。
- 现有对账器用例全部通过（含 Redis 卡住时的有界等待）。

**Verification**：集成测试通过；`redis-fault-test all` 与 `multi-worker-test` 回归通过。

### U5. 加锁顺序与死锁重试

**Goal**：去掉 worker 侧事务的锁升级死锁窗口，并让写事务对死锁与锁等待超时有界重试。

**Requirements**：R3。

**Dependencies**：U1。

**Files**：

- 新建：`utils/transaction-retry.ts`、`utils/transaction-retry.spec.ts`
- 修改：`utils/mysql-errors.ts`、`worker/provision-executor.service.ts`、`worker/provision-reconciler.service.ts`（失败收尾）、`services/ticket-command.service.ts`
- 测试：`backend/test/integration/provision-processor.int-spec.ts`、`backend/test/integration/ticket-command.int-spec.ts`

**Approach**（KTD9）：

1. `mysql-errors.ts` 增加死锁（1213）与锁等待超时（1205）的识别。
2. `withDeadlockRetry`：只对这两类错误整笔重试，至多 2 次，退避 20–100ms 随机；其他错误原样抛出；每次重试记录 `tx.retry`（不含数据）。
3. 开通结果事务与对账器失败收尾：锁定执行轮次后、写任何尝试与事件之前，先锁定工单行。
4. 命令服务的写事务（提交、编辑、撤回、审批、驳回、重试，以及 U7 的重置轮次）与开通结果事务用 `withDeadlockRetry` 包裹；提交时的幂等重放逻辑不变；入队只在最终提交成功后发生一次。对账单行事务不用 `withDeadlockRetry`（见 KTD9）。

**Test scenarios**：

- 重试函数（单测，注入随机数）：第一次抛 1213、第二次成功，返回结果且只多执行一次；连续抛 1205 三次后抛出原错误；其他错误不重试；退避落在给定范围内。
- 锁顺序（集成）：测试连接先锁住工单行，再触发开通结果事务；结果事务在工单行上等待，等待期间该工单的事件数不变（证明事件写在锁之后）。
- 命令重试（集成）：让审批事务第一次提交时抛 1213，最终只有一条审批记录、一条审批事件、一次入队。
- 表征压力（集成）：同一工单的旧轮次孤儿关闭与当前轮次的开通成功并发执行 20 次，最终状态一致，没有未处理的 1213（允许出现重试日志）。

**Verification**：单测与集成测试通过；后端全量回归通过。

### U6. 配置类错误立即失败且不计轮次

**Goal**：配置类错误不再耗尽自动尝试与申请人的轮次，所有轮次判定统一按有效上限。

**Requirements**：R6、R9。

**Dependencies**：U2、U3、U5。

**Files**：

- 修改：`worker/cloud-provider.client.ts`、`worker/provision-executor.service.ts`、`worker/provision.processor.ts`、`domain/retry-policy.ts`、`domain/allowed-actions.ts`、`domain/ticket-state-machine.ts`、`services/ticket-command.service.ts`、`services/ticket-views.ts`、`domain/ticket-status.ts`
- 修改：`backend/src/modules/mock-cloud/mock-cloud.constants.ts`、`backend/src/modules/mock-cloud/mock-cloud.service.ts`、`backend/test/support/mock-mode.ts`、`e2e/support/api.ts`
- 修改：`frontend/src/api/resource-ticket/types.ts`、`frontend/src/views/resource-ticket/components/constants.ts`、`frontend/src/views/resource-ticket/components/ticket-columns.tsx`、`frontend/src/views/resource-ticket/components/useTicketActions.tsx`、`frontend/src/views/resource-ticket/detail/index.vue`
- 测试：`domain/retry-policy.spec.ts`、`domain/allowed-actions.spec.ts`、`domain/ticket-state-machine.spec.ts`、`backend/test/integration/provision-processor.int-spec.ts`、`backend/test/integration/mock-cloud.int-spec.ts`、`frontend/tests/resource-ticket.test.ts`

**Approach**（KTD3、KTD4）：

1. 分类：400、401、403、422 归为 `PROVIDER_CONFIG` 且不可重试；其余不变。
2. 执行器：`PROVIDER_CONFIG` 直接按最终失败收尾；工单置开通失败的同一更新里 `round_credit = round_credit + 1`；`EXECUTION_FAILED` 事件详情加 `countsTowardLimit: false` 与 `httpStatus`。
3. 处理器：遇到最终且不可重试的失败时先 `job.discard()`，记录 `job.discarded`（`ticketId`、`executionId`、`errorCode`、`httpStatus`），再抛出。
4. 轮次判定统一用有效上限：资格函数、重试的条件更新与冲突解释、终态判断；视图新增 `roundLimit`。
5. 模拟云新增 `unauthorized`（401）与 `unprocessable`（422）。
6. 前端：`PROVIDER_CONFIG` 的错误文案；详情页对它提示"云平台配置有误，请联系管理员；本轮不计入重试次数"；读取轮次上限的五处都改用 `roundLimit`：列表的轮次列（`ticket-columns.tsx`）、轮询判断（`constants.ts` 的 `pollIntervalOf`）、详情页头部的"第 x / N 轮"与失败提示的判断和文案（`detail/index.vue`）、重试确认框的"最多 N 轮"（`useTicketActions.tsx`）。失败提示的文案生成抽成 `constants.ts` 里的纯函数，便于单测。

**Execution note**：先补状态码分类的表驱动单测，再改分类。

**Test scenarios**：

- Covers AE1. 分类（单测）：400、401、403、422 为 `PROVIDER_CONFIG` 且不可重试；404、408、409、429、500、503、超时、连接被拒、2xx 缺字段维持原分类且可重试。
- Covers AE1. 集成：模拟云返回 401 时只产生 1 次尝试；轮次失败、工单开通失败、`round_credit` 加 1、事件详情 `countsTowardLimit=false`；bull 任务进入失败且没有第二次处理；日志里出现一次带 `ticketId` 的 `job.discarded`。
- 同一轮先 503 后 401：第二次尝试即最终失败，`failedAttempts=2`，同样返还额度。
- Covers AE2. `fail`（503）模式仍是每轮 3 次尝试，失败的轮次计入上限。
- 资格（单测）：`currentRound=3、maxRounds=3、roundCredit=1` 时仍可重试，`roundCredit=0` 时不可；终态判断同理。
- 模拟云（集成）：两个新模式分别返回 401 与 422；非法模式仍回落 `success`。
- 前端（vitest）：`PROVIDER_CONFIG` 的文案与提示；`pollIntervalOf` 与失败提示都按 `roundLimit` 判断（额度为 1 时仍提示可重试，并显示正确的上限）。

**Verification**：后端单测、集成、验收与 `fe:check` 通过。

### U7. 复制再申请与管理员重置轮次

**Goal**：用尽轮次的失败单有出口，详情页的提示与可用操作一致。

**Requirements**：R10。

**Dependencies**：U5、U6。

**Files**：

- 修改：`domain/allowed-actions.ts`、`domain/ticket-status.ts`（`RESET_ROUNDS`、`ROUNDS_RESET` 与标签）、`services/ticket-command.service.ts`、`ticket.controller.ts`
- 新建：`dto/reset-rounds.dto.ts`
- 修改：`frontend/src/api/resource-ticket/index.ts`、`frontend/src/api/resource-ticket/types.ts`、`frontend/src/views/resource-ticket/components/constants.ts`、`frontend/src/views/resource-ticket/components/useTicketActions.tsx`、`frontend/src/views/resource-ticket/detail/index.vue`
- 测试：`domain/allowed-actions.spec.ts`、`backend/test/integration/ticket-command.int-spec.ts`、`backend/test/acceptance/failure-retry.acc-spec.ts`、`frontend/tests/resource-ticket.test.ts`、`e2e/tests/ticket-flow.spec.ts`

**Approach**（KTD3、KTD5）：

1. 资格：COPY 允许驳回、撤回，以及开通失败且有效轮次已用尽；`RESET_ROUNDS` 只对管理员、开通失败且有效轮次已用尽时可用。
2. 命令：条件更新 `WHERE id AND status = 'PROVISION_FAILED' AND version = :version AND current_round >= :maxRounds + round_credit`，`SET round_credit = current_round, version = version + 1`；影响 0 行时按现有冲突解释返回 2001/2002/2003；写 `ROUNDS_RESET`（操作者、原因、重置前后的 `current_round` 与 `round_credit`）；不入队。
3. 路由 `POST /api/res/tickets/:id/reset-rounds`，权限码 `res:ticket:retry`。
4. 前端：动作出现在追踪页与详情页；确认框要求填写原因，原因输入框有可见标签，校验提示沿用现有表单；请求进行中按钮禁用并沿用 `guarded` 防重复提交；成功后刷新并用现有的消息提示播报结果；业务码沿用现有处理。COPY 沿用"以现有内容预填新建"的流程。轮次用尽时详情页的失败提示按角色区分：管理员追加"可重置轮次"，申请人保留"复制再申请"。

**Patterns to follow**：`transitionTicket` 的条件更新与 `explainConflict`；驳回的必填意见（`dto/decision.dto.ts`）；前端确认类动作的 `guarded` 防重复点击。

**Test scenarios**：

- Covers AE3. 资格（单测）：COPY 对驳回、撤回、开通失败（已用尽）为真，对开通失败（未用尽）、已开通、待审批为假；`RESET_ROUNDS` 只在管理员且已用尽时为真。
- Covers AE4. 集成：用尽后管理员重置，`round_credit = current_round`、版本加 1，事件详情含前后值与原因；随后申请人重试成功，新轮次编号为 `current_round + 1`，没有唯一键冲突。
- 拒绝：主管、申请人调用返回 2004；未用尽或状态不是开通失败返回 2002；旧版本返回 2003；原因过短返回参数校验错误。
- 两个管理员同时重置：恰好一个成功，另一个得到 2003。
- 验收（API）：在运行栈上用 `fail` 模式把一张工单耗尽轮次，管理员重置后申请人重试，切回 `success` 后开通成功。
- 前端（vitest）：新动作的标签、页面白名单与权限映射；轮次用尽时管理员与申请人看到的失败提示不同。
- E2E：管理员在详情页填写原因重置轮次后出现"重试"；申请人对用尽的失败单"复制再申请"并提交成功。

**Verification**：单测、集成、验收、`fe:check` 与 E2E 通过。

### U8. 到期时间与临近到期提示

**Goal**：开通出去的资源何时到期一目了然。

**Requirements**：R11。

**Dependencies**：U2、U5。

**Files**：

- 修改：`worker/provision-executor.service.ts`、`services/ticket-views.ts`、`ticket.controller.ts`（`/meta`）、`resource-ticket.config.ts`、`services/ticket-export.service.ts`、`domain/csv.ts`
- 修改：`frontend/src/api/resource-ticket/types.ts`、`frontend/src/views/resource-ticket/components/constants.ts`、`frontend/src/views/resource-ticket/components/ticket-columns.tsx`、`frontend/src/views/resource-ticket/detail/index.vue`
- 测试：`backend/test/integration/provision-processor.int-spec.ts`、`backend/test/integration/ticket-export.int-spec.ts`、`domain/csv.spec.ts`、`frontend/tests/resource-ticket.test.ts`、`e2e/tests/ticket-flow.spec.ts`

**Approach**（KTD6）：

1. 开通成功的工单更新里写 `finished_at = NOW(3)` 与 `expires_at = DATE_ADD(NOW(3), INTERVAL duration_days DAY)`；失败路径不变。
2. 视图新增 `expiresAt`；`/meta` 新增 `expiryWarningDays`；导出末尾新增"到期时间"列。
3. 前端纯函数：输入 `expiresAt`、`now` 与阈值，输出状态（无、正常、即将到期、已到期）与剩余天数（向上取整）。列表新增"到期"列，只对已开通的工单显示，即将到期用橙色标签、已到期用红色标签；标签带文字（"即将到期""已到期"），不只靠颜色区分，鼠标悬停显示到期的具体时间；详情页的实例信息里显示到期时间与剩余天数。列定义加入共享的 `ticketColumns`，沿用现有的列工厂与状态标签写法。

**Test scenarios**：

- Covers AE5. 执行器（集成）：开通成功后 `expires_at - finished_at` 恰好等于申请天数（同一数据库时钟）；失败与重试路径 `expires_at` 为空；租约丢失被放弃的写入不改 `expires_at`。
- 纯函数（vitest，注入 now）：剩余 7 天、恰好 3 天、3 天加 1 毫秒、1 毫秒、0、负值；`null` 返回"无"；UTC 与 Asia/Shanghai 下结果一致。
- 导出（集成）：末列为到期时间，未开通的行为空；既有列的列头与顺序不变。
- `/meta`：返回 `expiryWarningDays=3`。
- E2E：申请 2 天的工单开通后列表显示"即将到期"；申请 30 天的显示"剩余 30 天"且无标签；详情页显示到期时间。

**Verification**：集成、`fe:check` 与 E2E 通过。

### U9. 审批队列按等待时长排序

**Goal**：主管先看到等得最久的申请，并知道它等了多久。

**Requirements**：R12。

**Dependencies**：U2。

**Files**：

- 修改：`services/ticket-query.service.ts`、`frontend/src/views/resource-ticket/approval/index.vue`、`frontend/src/views/resource-ticket/components/constants.ts`
- 测试：`backend/test/integration/ticket-scope.int-spec.ts`、`frontend/tests/resource-ticket.test.ts`、`e2e/tests/ticket-flow.spec.ts`

**Approach**（KTD7）：分页函数接受排序参数；审批列表在待审批状态下按提交时间升序、编号升序，其他情况不变。审批页新增"已等待"列，只对待审批行显示，按分钟、小时、天显示，其他状态显示"-"；排序完全由服务端决定，前端不在当前页内重排（表格是服务端分页）。

**Test scenarios**：

- Covers AE6. 排序（集成）：同部门 25 条待审批、其中多条提交时间相同，`pageSize=10` 遍历三页，无重复无遗漏，整体按提交时间升序、同时间按编号升序。
- 回归：我的申请与追踪列表仍按编号倒序；审批列表筛选其他状态时仍按编号倒序。
- 索引（表征）：在隔离环境对审批查询执行 `EXPLAIN`，记录是否使用新索引，写入报告，不作断言。
- 纯函数（vitest）：0、59 秒、59 分钟、1 小时、25 小时，以及负值按 0 显示。
- E2E：先后提交 A、B，审批队列里 A 在 B 之前，且都显示已等待时长。

**Verification**：集成、`fe:check` 与 E2E 通过。

### U10. api 存活与就绪检查

**Goal**：api 能否服务请求可被编排层与运维看到，故障时快速给出结论且不泄露细节。

**Requirements**：R8。

**Dependencies**：U3。

**Files**：

- 新建：`ops/probe.middleware.ts`、`ops/probe.service.ts`
- 修改：`resource-ticket.module.ts`（实现 `NestModule` 的 `configure`，为两条路径注册中间件）、`docker-compose.yml`（api 健康检查）
- 测试：`backend/test/integration/probe.int-spec.ts`（新建）、`ops/probe.service.spec.ts`（新建）

**Approach**（KTD12）：

1. 中间件只匹配 `GET /api/healthz` 与 `GET /api/readyz`，直接写 JSON 响应、不调用后续处理，因此不经过全局鉴权守卫、限流、拦截器与异常过滤器。`/api/healthz` 返回存活；`/api/readyz` 并行检查 MySQL 与 Redis，各 2 秒上限，全部正常返回 200，否则 503，响应体只有 `status` 与各依赖 up/down。
2. 探针服务合并并发的在途检查：同一时刻至多一次依赖检查，并发请求共用其结果；不缓存结果，避免故障开始后仍返回旧的 200。
3. 先按 U1 的核实结论确认中间件能直接结束响应、全局前缀作用于中间件路径；不成立时按 KTD12 改用 `HttpAdapterHost` 注册 Fastify 路由，并在报告说明。
4. compose：api 的健康检查改为用 `node -e` 请求 `/api/readyz` 并判断 200；启动容忍从 `retries: 30` 改为 `start_period`（按 U1 实测的启动耗时留余量），`retries` 改为 3，使依赖故障后约 15 秒内显示 unhealthy，而不是现在的约 150 秒。
5. 核对 `scripts/devenv.sh` 中等待 api 健康的位置，确认故障实验在复位之后才等待。

**Patterns to follow**：上游 `backend/src/common/adapters/fastify.adapter.ts` 在 onRequest 钩子里直接回复的写法（备选方案用）。

**Test scenarios**：

- Covers AE9. 两个接口匿名可访问；探针请求不经过全局鉴权守卫（例如监视守卫的调用次数，探针请求期间为 0），也不计入限流。
- Covers AE9. 探针服务的 Redis 不可用时 `/api/readyz` 在 3 秒内返回 503、`checks.redis=down`，响应体不含连接串与错误原文；数据库不可用同理。
- `/api/healthz` 在依赖不可用时仍返回 200。
- 在途合并（单测，注入慢依赖）：同时发起的 10 个就绪检查只触发一次 MySQL 与一次 Redis 检查且结果一致；上一次检查完成后的新请求会重新检查。
- 运行栈：`scripts/devenv.sh up` 后 api 显示 healthy。

**Verification**：单测与集成测试通过；运行栈上 api 为 healthy；Redis 真实故障下探针的表现由 U12 的 `health` 模式证明。

### U16. worker 健康状态、启动与关闭兜底

**Goal**：worker 是否活着可被编排层看到，启动与关闭都有界、有日志。

**Requirements**：R4、R5、R8。

**Dependencies**：U3、U4。

**Files**：

- 修改：`worker/worker-heartbeat.service.ts`、`worker/provision-reconciler.service.ts`（关闭钩子）、`resource-ticket.config.ts`、`backend/src/worker.ts`、`docker-compose.yml`（worker 健康检查与宽限期）
- 新建：`worker/worker-bootstrap.ts`（把启动等待与进程级处理从入口抽出，便于测试）
- 测试：`worker/worker-heartbeat.service.spec.ts`（新建）、`worker/worker-bootstrap.spec.ts`（新建）、`backend/test/integration/provision-reconciler.int-spec.ts`（关闭用例）

**Approach**（KTD12、KTD13）：

1. 心跳服务启动时先删除遗留的心跳文件（同一容器重启后 `/tmp` 仍在）；每次心跳经 Redis 等待上限（沿用 `queue/redis-timeout.ts`），上一次未完成时跳过本次；以 `exec()` 返回的每条结果都没有错误作为写成功（ioredis 在单条命令出错时不会拒绝），成功后才刷新心跳文件，写文件失败只记日志；关闭时删除文件。
2. compose：worker 的健康检查判断心跳文件 30 秒内被更新过（`interval` 5 秒、`timeout` 3 秒、`retries` 2、`start_period` 60 秒，心跳停止后 30–40 秒内转为 unhealthy）；worker 设 `stop_grace_period: 30s`。
3. 启动：60 秒启动超时覆盖从创建应用上下文（含首次心跳）到 `queue.isReady()` 的全过程，超时记录日志并以 1 退出；注册 `unhandledRejection` 与 `uncaughtException`，记录结构化日志后以 1 退出。
4. 对账器关闭：清除定时器，等待进行中的扫描（上限 10 秒），之后不再启动新扫描。

**Test scenarios**：

- 心跳文件：启动时删除遗留文件；写 Redis 成功后文件被刷新；写入失败或 `exec()` 结果含错误时不刷新；Redis 不响应时心跳在等待上限后失败，且不会并发堆积；关闭时删除。
- 启动超时（注入退出函数与时钟）：首次心跳或 `isReady` 永不完成时，都在超时后以 1 退出；正常就绪时不退出。
- 进程级处理（注入）：未处理的拒绝与未捕获异常都产生结构化日志并以 1 退出。
- 对账器关闭：进行中的扫描完成后才返回；关闭后不再启动新扫描。
- 运行栈：`scripts/devenv.sh up` 后 worker 显示 healthy。

**Verification**：单测与集成测试通过；运行栈上 worker 为 healthy；SIGTERM 与健康状态的运行栈证据由 U12 提供。

### U11. worker 快照与运维概览

**Goal**：值班运维不查库就能回答"开通现在健康吗、哪里卡住了"。

**Requirements**：R7。

**Dependencies**：U4、U8、U16。

**Files**：

- 新建：`ops/ops-summary.service.ts`、`ops/ops.controller.ts`
- 修改：`worker/worker-heartbeat.service.ts`、`resource-ticket.constants.ts`、`services/worker-status.service.ts`、`resource-ticket.module.ts`
- 测试：`backend/test/integration/ops-summary.int-spec.ts`（新建）

**Approach**（KTD11）：

1. 快照：心跳时经 Redis 等待上限读取 `getJobCounts()`，连同对账器的最近扫描统计写入快照键；读取队列计数失败时快照的队列部分为空，心跳照常。
2. 数据库部分：各状态工单数；最久待审批时长；各活动状态下最久的执行轮次时长；近 15 分钟失败的轮次数；被暂停对账的轮次（最多 20 个，含执行轮次与工单编号）；即将到期与已到期的已开通工单数。时长一律按数据库时钟计算。
3. Redis 部分：在线 worker 数、各 worker 快照、队列深度（取各快照的最大值）、对账器最近一次成功扫描时间。Redis 部分读取失败或超时时该部分为 `null`，`redisAvailable=false`，接口仍返回 200（Redis 整体不可用时请求在上游鉴权守卫处就失败，见 KTD11）。
4. 权限：控制器 `res:ticket:track`（员工没有，被权限码拦截）；服务层要求数据范围为 ALL，否则 2004（主管）。

**Test scenarios**：

- Covers AE10. 集成：造各状态工单、一个被暂停对账的轮次、一个 2 天后到期与一个已到期的工单，计数与时长正确；响应不含申请人、用途说明与错误原文。
- 权限：管理员与审计员 200；主管 2004；员工被权限码拦截。
- Redis 部分读取失败（服务层注入失败的快照与队列读取，守卫照常通过）：数据库部分正常，`redisAvailable=false`。
- 快照：写入后能读到队列深度与对账统计；队列计数读取失败时心跳仍写入；`/meta` 的 `online/workers/lastSeenAt` 不变。

**Verification**：集成测试通过；运行栈上用管理员调用接口，响应摘录（脱敏）写入报告。

### U12. SIGTERM、健康状态与注销令牌实验

**Goal**：用真实进程与真实故障证明关闭、健康状态与鉴权在故障下的行为。

**Requirements**：R5、R8、R14。

**Dependencies**：U4、U10、U16。

**Files**：

- 修改：`scripts/devenv.sh`（`sigterm-test`、`redis-fault-test health`、帮助文字）、`backend/test/acceptance/redis-fault-phases.ts`
- 新建：`backend/test/acceptance/sigterm-phases.ts`

**Approach**（KTD13、KTD16）：

1. `sigterm-test` 场景一：`timeout` 模式下审批后，在尝试进行中对 worker 执行 `docker kill -s TERM`。场景二：`docker stop -t 1`（宽限不足被强杀）后重新拉起。脚本退出前复位重启策略、模拟云模式与队列，并提供 `reset` 供脚本被强杀后收尾。
2. `redis-fault-test` 的 stop 与 pause 轮：注入前先注销一个令牌，故障期间用它请求工单接口。
3. 新增 `health` 模式：挂起 Redis 60 秒，观察 worker 与 api 的容器健康状态和 `/api/readyz`，恢复后再观察。

**Patterns to follow**：`crash-test`、`redis-fault-test`、`multi-worker-test` 的"宿主机注入、dev 容器内断言、trap 复位"模式。

**Test scenarios**：

- Covers AE11. 场景一：worker 在 30 秒内以 0 退出，心跳键被删除，工单最终开通成功且只有一台模拟云实例。
- Covers AE11. 场景二：工单经租约过期与对账收敛到开通成功，只有一台实例。
- Covers AE13. 故障期间用已注销的令牌请求不返回 2xx。
- Covers AE9. `health` 模式：挂起后 `/api/readyz` 在 3 秒内返回 503，api 容器约 30 秒内显示 unhealthy；worker 在 50 秒内转为 unhealthy（判定 30 秒加两个检查周期，再留 10 秒余量）；恢复后三者在 30 秒内转回正常。

**Verification**：两个子命令在隔离环境通过，输出摘录写入报告，结束后环境复位。

### U13. 按路由的越权表测试

**Goal**：每条路由对未登录、各角色与跨部门访问的预期都有自动化证明，新增路由不会被漏测。

**Requirements**：R14。

**Dependencies**：U7、U10、U11。

**Files**：

- 新建：`backend/test/support/route-table.ts`、`backend/test/integration/route-table.int-spec.ts`、`backend/test/acceptance/authz-matrix.acc-spec.ts`

**Approach**（KTD16）：路由表列出工单、运维与模拟云控制器的每条路由，以及匿名、员工、主管、审计员、管理员各自的预期（放行、被权限码拦截、被领域层拒绝、按范围返回 2001）。探针由中间件响应，不在控制器元数据里，单列在路由表末尾，只由验收测试匿名请求核对。集成测试读取 Nest 控制器元数据，断言路由集合与路由表一致；验收测试对运行中的 api 逐条请求。

**Test scenarios**：

- 完整性（集成）：控制器上的路由与路由表完全一致，多一条或少一条都失败。
- 未登录：除公开路由（`healthz`、`readyz`）与模拟云（独立令牌）外，全部返回 401。
- 角色：每条路由对每个角色的结果与路由表一致；重置轮次对审计员被权限码拦截，对员工、主管被领域层拒绝（2004）；运维概览对员工被权限码拦截，对主管返回 2004。
- 跨部门：主管访问其他部门工单的详情与动作返回 2001。
- 分页参数：`page=0` 与 `pageSize=0` 按上游行为回退为默认值，用例按此断言。

**Verification**：完整性用例在集成测试中通过（CI 会运行）；越权矩阵在本机验收中通过。

### U14. GitHub Actions CI 与共用检查脚本

**Goal**：每次改动都自动经过同一套检查，本机与 CI 的结果可以互相印证。

**Requirements**：R13。

**Dependencies**：U1；最终验证在 U13 之后。

**Files**：

- 新建：`.github/workflows/ci.yml`
- 新建：`scripts/checks/fe-check.sh`、`scripts/checks/be-lint.sh`、`scripts/checks/lint-baseline.sh`、`scripts/checks/audit-baseline.sh`
- 新建：`scripts/checks/baselines/be-lint.txt`、`scripts/checks/baselines/fe-lint.txt`；`scripts/checks/baselines/be-audit.txt`、`scripts/checks/baselines/fe-audit.txt` 仅在 U1 实测已有高危或严重漏洞时创建
- 新建（按 U1 的扫描结果决定）：`.gitleaks.toml`
- 修改：`scripts/devenv.sh`（`fe:check` 改为调用共用脚本；新增 `lint` 与 `audit` 子命令；帮助文字）

**Approach**（KTD14、KTD15）：

1. 检查脚本只依赖当前目录的 node 与 pnpm，本机经 `in_dev` 调用，CI 直接调用；限定范围按项目自有目录；全量 lint 按文件与基线比较，只对基线之外的新问题失败；依赖漏洞只拦截高危与严重，按公告编号与包名与基线比较，没有基线文件时任何高危与严重都失败。lint 基线由计划 002 U1 的基线文件迁入。
2. `backend` 作业：`docker compose up -d --wait mysql redis`；依赖源设为 npm 官方源后 `pnpm install --frozen-lockfile`；类型检查、单测、`be-lint.sh` 与 `lint-baseline.sh`、集成测试（`QY_*` 指向 `127.0.0.1` 的映射端口与 compose 的默认口令）。
3. `frontend` 作业：`HUSKY=0` 安装后运行 `fe-check.sh`；e2e 目录 `npm ci` 后做类型检查。
4. `security` 作业：`audit-baseline.sh`（backend、frontend 各一次）；gitleaks（固定 gitleaks 版本，关闭 PR 评论以保持只读权限）。检出使用 `fetch-depth: 0`，因为 gitleaks-action 按提交范围扫描，需要完整历史；作业权限另加 `pull-requests: read`，因为它在 PR 事件上经 API 读取提交列表。关闭 Action 自带的结果制品上传（`GITLEAKS_ENABLE_UPLOAD_ARTIFACT=false`）：它在命中时上传已脱敏的 SARIF，保留期取仓库默认值，与"制品只保留 7 天"的口径不一致；命中详情看同样脱敏的作业日志。
5. 失败时上传 jest 输出与 `backend/logs`（只含 CI 临时数据库里的测试数据），保留 7 天，不上传任何环境文件。
6. 本机验证：用固定版本的 actionlint 镜像检查工作流；在 dev 容器里依次运行三个作业的检查命令。

**Test scenarios**：

- 基线脚本自测：临时制造一个基线之外的 lint 错误、一条构造的基线之外的高危漏洞记录，脚本以非零退出；正常情况退出 0。
- 工作流静态检查：actionlint 无错误；工作流不引用除 `GITHUB_TOKEN` 外的 `secrets`；security 作业检出完整历史且权限含 `pull-requests: read`，其他作业只有 `contents: read`；gitleaks 步骤关闭了结果制品上传，所有上传的制品都设置了保留期；定时触发时 backend 与 frontend 作业被跳过。
- 本机等价运行：三个作业的检查命令在 dev 容器内依次通过。
- Covers AE12（需推送授权）：首次真实运行三个作业均为绿色；在临时分支上故意让一个集成测试失败，`backend` 作业变红。未获授权时记为 deferred，并写明负责人（用户）与解除条件（推送授权）。

**Verification**：本机部分通过；真实运行按授权情况如实记录。

### U15. 上线前置清单与文档同步

**Goal**：上线前要做的事有据可查，文档与实现一致。

**Requirements**：R15。

**Dependencies**：U12、U14。

**Files**：

- 新建：`docs/operations/pre-launch-checklist.md`
- 修改：`README.md`、`CONTRIBUTING.md`、`docs/architecture/resource-ticket-architecture.md`、`docs/validation/2026-11-28-production-readiness-test-report.md`

**Approach**：

1. 清单每项写现状、风险、建议做法、触发条件与相关文件，至少包含：信任代理头与内存限流、MD5 口令与开放注册、CORS 与安全响应头、Swagger 与演示模式、api 关闭钩子、上游健康检查访问外网、三个既有偏离的上游文件、生产镜像与部署、迁移在部署中的执行与备份、真实云前置条件（幂等键与标签、租约续期与围栏令牌）、指标与告警、unhealthy 容器的自动处置、被暂停对账轮次的巡检与人工处置步骤、Redis 整体故障时运维概览不可用（上游鉴权依赖 Redis）、配置类错误返还额度没有累计上限、公网部署前重新评估探针与运维概览的暴露范围和限流、通知与自动回收、审批催办与超时升级、CI 中的验收与 E2E、E2E 对生产构建运行、依赖漏洞与密钥扫描基线的维护。
2. README：功能、模拟云模式表、命令表（`sigterm-test`、`redis-fault-test health`、`lint`、`audit`）、测试表的数字、边界与已知限制；CI 徽标在首次真实运行后再加。
3. 架构说明：可观测与健康检查、运维概览、对账器隔离、加锁顺序、轮次额度、到期时间。
4. 验证报告：按单元记录实际运行的命令与结果。
5. 审批队列与列表新增了列，README 截图会过时：用演示数据重新生成 `docs/assets/readme/` 下受影响的截图（`e2e/tests/readme-screenshots.spec.ts`）。

**Test expectation**：none -- 文档；用文档检索核对命令名、配置项、接口路径与代码一致。

**Verification**：文档检索核对通过；README 页内锚点与相对链接检查通过。

---

## Verification Contract

**Product Contract 确认状态**：部分确认。四项范围决策（定位、上游文件、CI、业务补强）由用户在 2026-11-28 通过选择题确认；其余产品细节是 Assumptions 中的计划期假设。计划、实现与评审由同一模型族完成，存在共因性局限，主要依靠实际运行的命令作为证据，不宣称独立人工批准。

**最大未证实风险**：死锁窗口（只有静态推断）与 CI 在 GitHub 上的首次运行（需要推送授权）。

**证据性质**：`transcribed` 加 `source-bound`：命令由执行者在隔离环境实际运行，输出摘录与运行时的提交号一并写入验证报告；CI 的真实运行结果以 GitHub 上的运行记录为准。

| 命令（隔离环境，经 `scripts/devenv.sh`） | 适用单元 | 期望证据 |
| --- | --- | --- |
| `scripts/devenv.sh build` | U3–U11、U16 | 退出码 0，api 与 worker 重启后为 healthy |
| `scripts/devenv.sh test` | U3–U8、U16 | 后端单测全部通过（含上游原有规格） |
| `scripts/devenv.sh test:int` | U2–U11、U13、U16 | 集成测试全部通过 |
| `scripts/devenv.sh lint` | 全部后端与前端单元 | 限定范围 lint 为 0；全量 lint 的问题文件集合是基线的子集 |
| `scripts/devenv.sh audit` | U14 | 没有基线之外的高危与严重漏洞 |
| `scripts/devenv.sh fe:check` | U6–U9 | 类型检查、限定范围 lint、vitest、生产构建均通过 |
| `scripts/devenv.sh acceptance` | U6、U7、U13 | API 验收全部通过（含越权矩阵） |
| `scripts/devenv.sh crash-test` 与 `crash-test --with-browser` | U4、U5、U16 | 崩溃恢复回归通过 |
| `scripts/devenv.sh redis-fault-test all` 与 `redis-fault-test health` | U4、U10、U12、U16 | 断言通过；注销令牌在故障期间不返回 2xx；健康状态按预期转换 |
| `scripts/devenv.sh multi-worker-test` | U4、U5、U16 | 对照组与 kill 组通过 |
| `scripts/devenv.sh sigterm-test` | U12、U16 | 两个场景通过 |
| `scripts/devenv.sh e2e` 与 `e2e:cross` | U6–U9 | Chromium 全部通过；三引擎串跑通过（按计划 002 的负载规则记录） |
| actionlint（固定版本镜像）与三个 CI 作业的本机等价运行 | U14 | 无错误；检查命令依次通过 |
| GitHub Actions 真实运行 | U14 | 三个作业为绿色（需推送授权） |
| `bash -n scripts/devenv.sh`、`scripts/devenv.sh help`、`up`、`ps` | U10、U12、U14、U16 | 语法通过；帮助列出新子命令；栈健康；实验后已复位 |
| `scripts/devenv.sh migrate` 与 `demo --reset` | U2、U8 | 开发库迁移成功；演示数据生成成功，已开通工单有到期时间 |
| `scripts/devenv.sh logs worker`（按 `ticketId=<编号>` 过滤） | U3 | 一张工单的完整链路日志依次出现，字段齐全 |
| `scripts/devenv.sh exec` 在开发库执行审批查询的 `EXPLAIN` | U9 | 记录是否使用新索引（表征，不作断言） |
| 运行栈上用管理员调用运维概览（dev 容器内用测试支持代码的接口客户端登录后请求） | U11 | 响应合理，脱敏摘录写入报告 |
| `scripts/devenv.sh exec` 检索文档中的命令名、配置项与接口路径；README 页内锚点与相对链接检查 | U15 | 文档与代码一致，链接无断裂 |
| `demo --reset` 后运行 `e2e/tests/readme-screenshots.spec.ts`（chromium） | U15 | 受影响的 README 截图重新生成 |

U14 之前，限定范围 lint 与全量 lint 基线比较沿用计划 002 留下的脚本（`docs/validation/2026-11-27-hardening-logs/be-lint-scoped.sh`、`lint-baseline-check.sh`）；U14 之后改用 `scripts/devenv.sh lint`。

**涉及文件的既有契约测试**：后端单测 `src/config/security.config.spec.ts`、`src/global/env.spec.ts`、`src/modules/system/task/task.util.spec.ts`、`src/modules/user/demo-admin.util.spec.ts`、`src/modules/user/user.service.spec.ts`，以及资源工单域内 `domain/*.spec.ts`、`queue/redis-timeout.spec.ts`、`resource-ticket.config.spec.ts`；集成测试 `provision-processor`、`provision-reconciler`、`provision-queue`、`ticket-command`、`ticket-export`、`ticket-scope`、`mock-cloud`、`migrations`；验收测试 `full-flow`、`failure-retry`、`cross-dept`、`idempotency`、`duplicate-delivery` 与三个阶段脚本（断言轮次、事件标签与心跳状态）；前端 `frontend/tests/resource-ticket.test.ts`、`resource-ticket-meta.test.ts`（断言动作标签、轮询与 worker 状态）；E2E `e2e/tests/ticket-flow.spec.ts`、`worker-restart.spec.ts` 与 `readme-screenshots.spec.ts`（依赖列表列与页面结构）。

**各类命令的盲区**：

- 单测与集成测试：证明不了真实进程信号、容器健康状态与多进程竞争；死锁只能用注入与表征压力间接覆盖。
- 验收与运行栈实验：只有两副本与单一 Redis 容器；时序结论是单次观测，受宿主机负载影响。
- E2E：跑在 vite 开发服务器上，桌面视口；不覆盖生产构建与移动端。
- CI：首版不运行验收、E2E 与故障注入；服务容器与本机同配置，但运行器的性能与网络不同。
- 全部命令：不产生吞吐与容量结论。

**证明意图对照**：

| 验收示例 | 证明意图 | 证据来源 |
| --- | --- | --- |
| AE1 配置类错误 | required | U6 单测与集成测试 |
| AE2 可重试错误不变 | required | U6 集成测试 |
| AE3 复制再申请 | required | U7 单测与 E2E |
| AE4 重置轮次 | required | U7 集成、验收与 E2E |
| AE5 到期时间 | required | U8 集成、vitest 与 E2E |
| AE6 审批排序 | required | U9 集成与 E2E |
| AE7 单条坏数据 | required | U4 集成测试 |
| AE8 补投上限 | required | U4 集成测试 |
| AE9 健康检查 | required | U10 集成测试、U16 单测与 U12 `health` 模式 |
| AE10 运维概览 | required | U11 集成测试与 U13 路由表 |
| AE11 SIGTERM | required | U12 `sigterm-test`（依赖 U16 的宽限期与关闭钩子） |
| AE12 CI 把关 | required（本机等价运行）；GitHub 真实运行为 deferred，负责人为用户，解除条件为推送授权 | U14 |
| AE13 注销令牌 | required | U12 `redis-fault-test` |

**收尾对账规则**：宣称完成前，逐条把上表的 required 证明意图对应到实际运行结果；任何一条缺失、失败或未运行，只能如实报告为未完成或受限，不得以"其余命令全部通过"替代。

---

## Definition of Done

**全局**：

- 十六个单元的验收均有实际运行记录，验证报告齐全，结论都来自实际观测。
- 限定范围 lint 为 0；全量 lint 的问题文件集合是基线的子集；没有基线之外的高危与严重依赖漏洞；gitleaks 没有未判定的命中项。
- `test`、`test:int`、`acceptance`、`crash-test`、`redis-fault-test`、`multi-worker-test`、`sigterm-test`、`fe:check`、默认 `e2e` 全部通过。
- CI 工作流的本机等价运行通过；GitHub 上的真实运行为绿色，或因未获推送授权如实记为 deferred。
- 上游文件未被修改：提交范围内 `backend/`、`frontend/` 中来自上游的文件没有改动。
- 实验后环境已复位：Redis 运行且未挂起、模拟云为 `success`、恰好一个运行中且 healthy 的 worker、重启策略为 `unless-stopped`。
- 前序计划 001、002 的文件未被修改。
- 清理：失败尝试留下的临时代码、探索性脚本与无调用方的函数已删除。
- 文档：README、贡献指南、架构说明、上线前置清单与验证报告中的命令、配置项、接口路径与代码一致。

**按单元**：

- U1：基线与执行期核实的结论写入报告。
- U2：迁移往返与回填测试通过，开发库迁移成功。
- U3：链路日志可按 `ticketId` 过滤，白名单生效。
- U4：AE7、AE8 通过，既有对账器用例不退化。
- U5：重试与锁顺序测试通过，后端全量回归通过。
- U6：AE1、AE2 通过，所有轮次判定使用有效上限。
- U7：AE3、AE4 通过，详情页的提示与可用操作一致。
- U8：AE5 通过，导出新增末列。
- U9：AE6 通过，其他列表的排序不变。
- U10：AE9 中 api 的集成部分通过，运行栈上 api 为 healthy。
- U11：AE10 通过，响应不含敏感字段。
- U12：AE9 的运行栈部分、AE11、AE13 通过，环境已复位。
- U13：路由表完整性与越权矩阵通过。
- U14：本机部分通过，真实运行按授权情况记录。
- U15：清单与文档完成，检索核对通过，受影响的 README 截图已更新。
- U16：心跳文件、启动超时、进程级处理与对账器关闭的测试通过，运行栈上 worker 为 healthy。
