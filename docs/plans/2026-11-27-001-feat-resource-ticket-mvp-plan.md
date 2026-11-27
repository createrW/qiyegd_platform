---
title: 企业资源申请与工单中台 MVP - Plan
type: feat
date: 2026-11-27
status: completed
artifact_contract: spec-unified-plan/v1
artifact_readiness: implementation-ready
product_contract_source: spec-plan-bootstrap
execution: code
---

# 企业资源申请与工单中台 MVP - Plan

## Goal Capsule

**目标**：员工能在平台上申请一台开发测试云主机，经本部门主管审批后由后台任务自动（模拟）开通并看到实例信息；审计员能按时间线追踪每一步。跨部门越权在服务端被拒绝；重复提交、并发审批、重复消息和执行器崩溃都不会造成重复开通或状态错乱。

**变化与不变**：新增“资源工单”业务——后端工单模块、独立 worker 进程（开通处理器、对账器、在线心跳）、mock 云接口、前端 4 个页面（申请表单为“我的申请”页内的弹窗）、迁移与演示数据脚本。上游的登录、RBAC 判定逻辑、菜单与用户/部门/角色管理、系统定时任务队列保持原行为；对上游代码的改动只有五处：AppModule 注册新模块（mock 模块受开关控制）、ErrorEnum 追加 2001–2009 码段、限流阈值改为环境变量可配（默认值不变）、前端权限码类型追加、`backend/package.json` 追加脚本（纯增量）。

**推荐方案**：MySQL 作为唯一状态权威，申请、审批记录、执行轮次、执行尝试、审计事件分表持久化，所有状态迁移走“条件更新 + 唯一约束”；复用上游 bull + Redis 新建开通队列，由独立 worker 进程消费；mock 云接口按工单幂等键去重；对账器补偿投递丢失；服务端统一的数据范围解析器服务于列表、详情、修改与导出（KTD2、KTD4、KTD6–KTD10）。

**选择理由**：上游没有部门/审计级数据范围，也没有业务审计日志，现有 ResourceGuard 只校验“本人”且被 admin 短路（KTD1）；“有限重试”与“不重复开通”只有在“至少一次投递 + 幂等消费 + DB 权威”的组合下才能同时成立。

**评审焦点**：KTD2/KTD3（范围与审批资格）、KTD4/KTD5（并发与提交幂等）、KTD8/KTD9（执行租约、处理器内终态回写、对账）、KTD10（mock 超时视为“结果未知”）。

**验收方式**：Verification Contract 中的命令全部在隔离环境实际运行并留存输出——单测、集成测试（真实 MySQL/Redis 上的并发场景）、API 验收（越权矩阵、重复操作、失败重试、重复投递、对账补投）、worker `kill -9` 恢复脚本、Playwright 浏览器全链路与刷新场景。

**最大风险**：worker 崩溃或投递丢失导致工单悬挂，或“结果未知”导致重复开通；由执行租约、mock 幂等键、处理器内终态回写与对账四层共同兜底。

**权威层级**：用户任务说明 > 本计划 Product Contract > 当前源码、测试与运行证据 > 研究结论与模型知识。

**停止条件**：（1）上游实体与种子 SQL 在 `DB_SYNCHRONIZE=false` 下无法对齐，且补充迁移也无法修复；（2）bull 4.16.5 的 jobId 去重、`attemptsMade` 或 stalled 回收行为与 KTD6/KTD8 的假设不符，且无法在队列层修正；（3）某条需求只能靠真实云资源或公网发布才能验证。出现任一情况即停下修订计划。

**执行画像与收尾**：Deep，4 个阶段 15 个单元，全部在隔离环境执行（KTD16）。spec-work 负责实现与验证证据；spec-code-review 独立评审；交付文档与测试报告由 U15 产出。

---

## Product Contract

### Summary

在 nest-admin 底座上新增“开发测试云主机”申请工单：员工提交，本部门主管一级审批，后台队列调用 mock 开通接口，员工查看结果，审计员追踪并导出。MVP 只覆盖一种资源、一级审批和一个 mock 开通接口，重点证明服务端权限范围、事务一致性与异步任务可靠性，并提供可在本地隔离环境完整演示的前端交互。

### Problem Frame

开发资源申请在很多团队里靠聊天或表格流转：审批和开通脱节，开通失败没人知道原因，事后也查不到谁在什么时候批了什么。把它做成工单中台，核心难点不在表单，而在后端：谁能看、谁能批要由服务端按“本人/本部门/审计”范围严格判定；审批通过触发的异步开通要扛得住重复点击、并发审批、消息重复投递和执行器崩溃；失败要能定位、能有限次重试、结果可追溯。

这个 MVP 同时用于展示一套可复用的工程做法：在成熟的开源后台底座上，以最少的上游改动补齐数据范围、状态机、可靠异步执行与审计能力，并用真实运行的测试证明，而不是口头声称。

### Actors

- A1. 员工（申请人）：提交、修改、撤回本人申请，查看结果，对本人失败工单发起重试；角色 `res_employee`。
- A2. 部门主管：审批或驳回本部门他人提交的申请，查看与导出本部门工单，对本部门失败工单发起重试；角色 `res_manager`，部门以 `sys_user.dept_id` 为准。
- A3. 审计员：只读查看全部工单、审批记录、执行尝试与事件时间线，可导出；角色 `res_auditor`。
- A4. 管理员：上游内置 `admin`；可读全部工单、可重试，不参与审批，不能编辑或撤回他人工单。
- A5. 执行器与对账器：独立 worker 进程中的开通处理器与对账任务，作为系统操作者写入执行与事件记录。
- A6. 模拟云厂商：mock 开通接口，模拟成功、失败、超时（结果未知）与抖动，按幂等键保证一单至多一台实例。

### Key Flows

- F1. 提交与修改
  - **Trigger:** A1 打开申请表单（客户端生成幂等键）。
  - **Steps:** 填写规格、镜像、天数、用途并提交 → 工单进入“待审批”；待审批期间可携带版本号修改或撤回。
  - **Outcome:** 工单与提交/修改/撤回事件落库；重复提交返回同一工单。
- F2. 审批
  - **Trigger:** A2 在审批队列看到本部门他人提交的待审批工单。
  - **Steps:** 同意（携带看到的版本号）→ 同一事务内写审批记录、创建第 1 轮执行、工单进入“开通中”→ 事务提交后入队；或驳回（意见必填）→ 终态。
  - **Outcome:** 恰好一条审批记录；同意时恰好一个第 1 轮执行。
- F3. 执行
  - **Trigger:** worker 取到开通任务。
  - **Steps:** 抢占执行租约 → 记录一次尝试 → 用工单幂等键调用 mock → 成功则工单“已开通”并写入实例信息；失败则按退避自动重试；本轮尝试耗尽则工单“开通失败”并记录原因。
  - **Outcome:** 每次尝试都有开始/结束时间、结果、错误码与信息。
- F4. 手动重试
  - **Trigger:** 工单“开通失败”且轮次未达上限，A1/A2/A4 点击重试。
  - **Steps:** 条件更新工单回到“开通中”并创建新一轮执行 → 入队 → 回到 F3。
  - **Outcome:** 并发重试只产生一个新轮次。
- F5. 追踪与导出
  - **Trigger:** A3（或 A2 在本部门范围内）打开工单追踪页。
  - **Steps:** 按状态、申请人（姓名模糊匹配）、时间范围筛选（全局范围的调用者另可按部门筛选），查看详情与时间线，导出 CSV。
  - **Outcome:** 导出内容与列表同范围同筛选，并留下导出日志。
- F6. 恢复
  - **Trigger:** worker 进程崩溃或重启，或任务在事务提交后未能入队。
  - **Steps:** bull stalled 回收或对账器补投 → 新尝试开始时把遗留的“执行中”尝试标记为“中断” → 继续执行直至终态。
  - **Outcome:** 工单最终收敛到“已开通”或“开通失败”，过程写入系统事件。

### Requirements

**流程与状态**

- R1. 员工可提交一种资源（开发测试云主机）的申请，字段为规格、操作系统镜像、使用天数、用途说明；提交后工单进入“待审批”。
- R2. 申请人只在“待审批”状态下可以修改内容或撤回；其他状态不可修改。
- R3. 申请人所在部门的主管可以同意或驳回（驳回必须填写意见）；只有一级审批，审批结论不可更改。
- R4. 审批通过后由后台任务调用 mock 开通接口；开通成功后工单展示实例 ID 与内网 IP。
- R5. 申请、审批记录、执行轮次与执行尝试、审计事件分别持久化；工单、执行轮次、执行尝试各有明确的状态集合与允许的迁移，非法迁移被拒绝。

**数据范围与权限**

- R6. 服务端按“本人 / 本部门 / 全部（审计）”三级范围过滤，覆盖列表、详情（含审批记录、执行轮次、执行尝试、事件）、修改类操作（编辑、撤回、同意、驳回、重试）与导出。
- R7. 部门主管只能审批本部门（以提交时的部门快照为准）且非本人提交的工单；审计员只读并可导出，不能执行任何修改；管理员可读全部、可重试，不参与审批，不能编辑或撤回他人工单。
- R8. 范围外的工单对调用者表现为“不存在或无权访问”；在范围内但无操作资格时返回明确的禁止原因。
- R9. 前端按钮与菜单的显示由服务端返回的“允许操作”驱动并与服务端判定一致；前端隐藏不作为安全边界。

**幂等与并发**

- R10. 同一申请人用同一幂等键重复提交只产生一张工单并返回同一工单；同一幂等键对应不同内容时被拒绝。
- R11. 同一工单的并发同意、驳回、撤回只有一个成功；基于过期版本的审批或修改被拒绝。
- R12. 对同一执行的重复投递、重放或并发处理，不会产生第二台实例，也不会让工单状态回退。
- R13. 同一工单的并发手动重试只产生一个新执行轮次。

**执行、重试与恢复**

- R14. 复用上游 bull + Redis 队列基础设施；每个执行轮次自动尝试最多 3 次并指数退避，每次尝试记录开始/结束时间、结果、错误码与错误信息。
- R15. 自动尝试耗尽后工单进入“开通失败”且失败原因可见；申请人、本部门主管、管理员可手动重试，总轮次上限为 3（首轮 + 2 次手动重试）。
- R16. worker 崩溃或重启后，进行中的任务自动恢复并最终收敛；事务提交后未入队或 Redis 丢失任务能被对账发现并补投；恢复过程写入审计事件。
- R17. mock 开通接口调用超时被视为“结果未知”，后续尝试用同一幂等键确认结果，不会重复开通。

**界面**

- R18. 前端提供申请表单（新建、编辑、复制再申请）、我的申请、审批队列（本部门待审批）、工单追踪（按调用者范围）与导出、工单详情（基本信息、审批记录、执行轮次与尝试、事件时间线、允许的操作）。
- R19. 工单详情在开通进行中自动刷新，到达终态后停止；浏览器刷新后完整状态从服务端恢复。
- R20. 页面展示执行器（worker）在线状态，便于观察 worker 重启。

**审计与导出**

- R21. 审计事件只追加、与业务变更同事务提交、不提供修改或删除接口；每条事件包含操作者类型（用户/执行器/系统）、操作者、时间、前后状态与详情。
- R22. 导出为 CSV（UTF-8 BOM），与列表使用同一范围与筛选，限制最大行数并转义公式注入前缀；每次导出写入导出日志。

**交付**

- R23. 提供数据库迁移（含角色、菜单、参数配置）、仅限非生产环境的演示数据脚本（演示部门与账号）、演示工单生成脚本、启动说明、实际测试结果、架构说明与“上游复用/个人新增”表；全部在隔离环境中运行，不接真实云资源，不发布公网，不虚构性能或完成状态。

### Acceptance Examples

- AE1. 跨部门越权
  - **Covers:** R6, R7, R8, R9
  - **Given:** A 部门主管 `a_mgr`，B 部门员工 `b_emp1` 的待审批工单 T_B。
  - **When:** `a_mgr` 通过页面，或直接调用列表、详情、编辑、撤回、同意、驳回、重试、导出接口访问 T_B。
  - **Then:** 列表与导出不含 T_B；详情与各项操作返回“工单不存在或无权访问”；T_B 的状态、版本与事件均不变；直接打开 T_B 的详情页显示不存在页面。
- AE2. 重复提交
  - **Covers:** R10
  - **Given:** 同一申请人、同一幂等键、同一内容。
  - **When:** 并发提交 20 次。
  - **Then:** 只存在 1 张工单、1 条提交事件，所有成功响应返回同一工单 ID；同一幂等键换内容提交返回幂等冲突。
- AE3. 并发审批
  - **Covers:** R11, R12
  - **Given:** 待审批工单 T。
  - **When:** 并发发出 10 次同意，同时夹杂驳回。
  - **Then:** 恰好 1 次成功，其余返回状态冲突；审批记录 1 条、执行轮次 1 个、mock 实例最多 1 台。
- AE4. 过期版本审批
  - **Covers:** R11
  - **Given:** 主管打开版本 v1 后，申请人把工单修改为 v2。
  - **When:** 主管携带 v1 同意。
  - **Then:** 返回“内容已被更新”；携带 v2 才能同意。
- AE5. 重复消息
  - **Covers:** R12
  - **Given:** 一个已成功开通的执行轮次。
  - **When:** 向队列重复投递该执行（相同 jobId 与不同 jobId 各一次）。
  - **Then:** 不新增执行尝试、不新增 mock 实例，工单状态不变。
- AE6. 失败定位与重试
  - **Covers:** R14, R15, R18
  - **Given:** mock 模式为 fail。
  - **When:** 主管同意申请。
  - **Then:** 第 1 轮 3 次尝试均失败且错误码与信息可见，工单变为“开通失败”；切换为 success 后申请人重试，第 2 轮成功，工单“已开通”，时间线展示两轮完整过程。
- AE7. 重试并发与上限
  - **Covers:** R13, R15
  - **Given:** “开通失败”的工单。
  - **When:** 并发点击重试 5 次；之后让第 2、3 轮继续失败。
  - **Then:** 每次只产生 1 个新轮次；第 3 轮失败后重试入口消失，接口返回“重试次数已达上限”。
- AE8. worker 崩溃恢复
  - **Covers:** R16, R19, R20
  - **Given:** mock 模式为 timeout，使某次尝试正处于执行中。
  - **When:** `kill -9` worker 进程并保持停止超过心跳过期时间，随后重启 worker。
  - **Then:** 被打断的尝试标记为“中断”，任务恢复执行并最终“已开通”，mock 实例为 1 台；worker 在线状态（`/meta` 接口与页面徽标）先离线后恢复；期间刷新浏览器，页面状态与服务端一致。
- AE9. 投递丢失
  - **Covers:** R16
  - **Given:** 审批事务已提交，但对应的 bull 任务缺失（删除任务或清空队列模拟）。
  - **When:** 对账周期到达。
  - **Then:** 执行被补投并完成，事件中出现系统补投记录。
- AE10. 超时即结果未知
  - **Covers:** R17
  - **Given:** mock 模式为 timeout。
  - **When:** 第 1 次尝试超时，而 mock 侧在延迟后已创建实例。
  - **Then:** 下一次尝试用同一幂等键拿到同一实例并判定成功，实例数为 1。
- AE11. 禁止自审
  - **Covers:** R7
  - **Given:** `a_mgr` 本人提交的待审批工单。
  - **When:** `a_mgr` 打开审批队列或直接调用同意接口。
  - **Then:** 该工单不在其审批队列中；接口返回“不能审批本人提交的申请”，工单保持待审批。
- AE12. 审计只读
  - **Covers:** R7, R22
  - **Given:** 审计员 `auditor`。
  - **When:** 调用任意修改接口，并导出全部工单。
  - **Then:** 修改全部被拒绝；导出包含所有部门数据并产生导出日志。
- AE13. 全链路
  - **Covers:** R1, R3, R4, R18, R21
  - **Given:** 演示账号与 mock 模式 success。
  - **When:** `a_emp1` 提交 → `a_mgr` 同意 → worker 开通。
  - **Then:** `a_emp1` 在页面看到“已开通”与实例信息；`auditor` 在追踪页看到完整时间线并成功导出。

### Success Criteria

用户给出的 5 条验收与本计划验收示例的对应关系：

| 用户验收 | 对应示例 | 主要证据 |
| --- | --- | --- |
| A 部门主管不能通过页面或直接 API 操作 B 部门申请 | AE1、AE11 | API 越权矩阵 + 浏览器越权页面 |
| 重复提交和审批只产生一次有效执行 | AE2、AE3、AE5、AE7 | 集成与 API 验收中的并发断言（工单/审批/轮次/实例计数） |
| 模拟执行失败后能定位、重试并查看结果 | AE6、AE10 | API 验收 + 浏览器重试操作 |
| Worker 重启与浏览器刷新后状态仍正确 | AE8、AE9 | 崩溃恢复脚本 + 对账验收 + 浏览器刷新 |
| 完整跑通申请—审批—执行—结果展示 | AE13 | 浏览器 E2E 全链路 |

### Scope Boundaries

- 只支持一种资源（开发测试云主机）、一级审批、一个 mock 开通接口。
- 不接真实云厂商，不发通知（邮件/IM），不做资源释放、到期回收与计费，不做 SSO，不做移动端专门适配，不发布公网，不产出性能压测数据。
- 本部门范围不含子部门（部门树按等值 `dept_id` 判定）。
- 驳回与撤回是终态；“复制再申请”只是用旧工单内容预填新表单，提交后生成新工单。
- “使用天数”只作为申请信息记录与展示，MVP 不据此计算到期时间、不触发回收或提醒，也不参与审批与开通判定。
- 主管本人提交的申请在 MVP 中没有可审批人（禁止自审），作为已知限制写入文档。

#### Deferred to Follow-Up Work

- 审批超时与催办、主管代理与转交、部门调动后的在途工单迁移策略。
- 大数据量异步导出（当前为同步导出 + 行数上限）。
- 多 worker 副本的压测与水平扩展验证（代码按多副本安全设计，但只验证单副本）。
- 用上游 openapi 生成器重新生成前端客户端（当前为手写模块，见 KTD13）。

---

## Planning Contract

本计划的 Product Contract 由 spec-plan 根据用户任务说明直接编写（`product_contract_source: spec-plan-bootstrap`），未经独立 Product Owner 确认；推断部分列在 Assumptions 中。

### Key Technical Decisions

- KTD1. 底座与模块落位：在已固定 commit 的 nest-admin（`backend/`）与 vue3-antdv-admin（`frontend/`）上新增后端模块 `resource-ticket`（工单业务）与 `mock-cloud`（模拟云接口），前端新增 `views/resource-ticket`。架构姿态：认证、RBAC、菜单、用户/部门/角色、bull/Redis、TypeORM、响应/异常/分页约定为 `reuse`；数据范围、工单状态机、可靠执行、审计事件为 `new`。不扩展上游 ResourceGuard：它只校验带 id 请求的“本人归属”、被 admin 短路、批量校验只看是否为空（`backend/src/modules/auth/guards/resource.guard.ts`），扩展会扭曲其契约。
- KTD2. 数据范围解析在服务层统一实施：`TicketActorService` 每次请求从数据库读取调用者当前角色（RbacGuard 已用 DB 角色覆盖 `user.roles`）与 `sys_user.dept_id`，解析出 SELF/DEPT/ALL；列表、详情（含子资源）、修改、导出都经由同一个带范围的查询构造器。`admin` 与 `res_auditor` 为 ALL，`res_manager` 为 DEPT，其余为 SELF。DEPT 以调用者当前 `sys_user.dept_id` 等值比较工单的申请部门快照列 `applicant_dept_id`（不连接申请人当前部门），列表、详情、导出与审批资格（KTD3）共用这一判定；本人提交的工单在任何范围下都可见；调用者无部门时 DEPT 退化为只看本人，绝不放宽。范围外统一返回 2001“工单不存在或无权访问”。理由：上游 JWT 只含 uid/pv/roles，没有部门；实时读库使角色撤销与部门调动立即生效。代价是每次请求多一次查询。
- KTD3. 审批资格不受 RBAC 超管短路影响：接口用 `@Perm('res:ticket:approve')`，服务层再要求调用者持有 `res_manager` 角色、所在部门等于工单的部门快照、且不是申请人。RbacGuard 对 `admin` 的整体放行（`backend/src/modules/auth/guards/rbac.guard.ts` 中 roles 含 admin 即返回 true）只能让 admin 通过 `@Perm`，过不了服务层主管判定。
- KTD4. 状态权威与并发控制：MySQL 是唯一状态权威。所有状态迁移使用条件更新（`WHERE id AND status [AND version]`）并检查影响行数，影响 0 行即回滚并返回冲突；唯一约束兜底：审批 `unique(ticket_id)`、执行轮次 `unique(ticket_id, round_no)`、执行尝试 `unique(execution_id, attempt_no)`、提交 `unique(applicant_id, client_request_id)`。工单的 `version` 在每次写入时递增，编辑、撤回、同意、驳回都必须携带客户端看到的版本。事务内先更新工单行再插入子记录，固定加锁顺序。命令在条件更新之前先完成带范围的可见性判定（范围外 2001）与操作资格判定（KTD2、KTD3）；影响 0 行时只在调用者已确认可见的前提下区分状态冲突、轮次上限与版本冲突，范围外的请求无论携带何种版本都只得到 2001，不暴露工单状态。不使用 TypeORM `@VersionColumn`（其 save 语义不适合条件更新），也不在 HTTP 请求期间持有悲观锁。
- KTD5. 提交幂等以数据库为准：前端在打开表单时生成 `clientRequestId`（UUID），提交失败保留、成功后更换；服务端保存 `client_request_id` 与规范化载荷哈希。唯一键冲突时回读已有工单：哈希相同返回该工单并标记 `replayed`，哈希不同返回 2007 幂等冲突。不挂载上游 `@Idempotence` 拦截器：它基于 60 秒 Redis 窗口且对重放作拒绝处理，与“返回同一工单”的契约冲突，过期后也不再生效。
- KTD6. 队列复用上游基础设施：沿用 `backend/src/modules/system/task/task.module.ts` 的 `BullModule.registerQueueAsync` 写法（Redis 取自 `redis` 配置），新增队列 `res-provision`（prefix `res:provision`），jobId 为 `exec-<executionId>`（非纯数字、无冒号，遵循 `task.util.ts` 的注释约定）。job 选项：attempts 3、指数退避基数 3000ms、`removeOnComplete` 200、`removeOnFail` 500；队列设置：lockDuration 15000ms、stalledInterval 5000ms、maxStalledCount 2。不复用 `system:sys-task` 队列与 TaskModule：其 `onModuleInit` 会清空并重建系统队列，处理器还会吞掉异常导致重试不生效。
- KTD7. 独立 worker 进程：新增 `backend/src/worker.ts`，以 `NestFactory.createApplicationContext(WorkerModule)` 启动。WorkerModule 只导入配置、日志、数据库、Redis、开通队列、工单实体、处理器、对账器与心跳，不导入 AppModule、SharedModule、TaskModule，避免 Cron 清理任务重复执行、系统队列被清空以及 Socket/SSE/Mailer 等副作用。API 进程只投递不消费。compose 中 api 与 worker 都运行一次性 `nest build` 的产物，规避 `nest start -w`（deleteOutDir）与 worker 共用 dist 的冲突。
- KTD8. 执行生命周期与租约：处理器每次运行按以下顺序进行。（1）事务内 `SELECT … FOR UPDATE` 锁住执行轮次；轮次已是终态或工单不在“开通中”时直接跳过（重复消息）。（2）以条件更新抢占租约：条件为 `lease_until IS NULL OR lease_until < now`，抢占时写入本次生成的唯一令牌 `lease_owner`（worker 标识加随机串）与 `lease_until = now + 7000ms`；抢占失败（租约未过期，说明另有执行者在跑）时跳过且不调用 mock；抢占成功后把本轮遗留的“执行中”尝试标记为“中断”，再插入新尝试（`attempt_no` 为当前最大值加 1）。（3）调用 mock，HTTP 超时 5000ms，幂等键为 `ticket-<ticketId>`。（4）成功时同一事务写尝试成功、轮次成功、工单已开通，工单更新附带条件 `status = 开通中 AND current_execution_id = 本轮`；失败时写尝试失败，若本次已是该 job 的最后一次（`attemptsMade + 1 >= attempts`），同一事务把轮次与工单置为失败，否则轮次进入 RETRY_WAIT 并记录 `next_retry_at`，随后抛出错误交给 bull 退避重试。无论成功或失败，写结果的同一事务都把 `lease_owner`、`lease_until` 置空，使退避后的重试能立即抢占。所有结果写入（尝试、轮次、工单、释放租约）的条件更新都附带 `lease_owner = 本次令牌`：执行者因停顿超过租约而被接管时，其结果写入影响 0 行，于是放弃写入、记录日志并正常结束，不影响新持有者；若它的 mock 调用其实已成功，新持有者会用同一幂等键拿到同一实例。终态回写在处理器内部完成，不依赖 `@OnQueueFailed` 事件。worker 标识为“主机名:pid:启动随机串”，只用于尝试记录与心跳，不当作租约持有者。不变量：mock 超时 5000ms < 租约 7000ms < lockDuration/2（7500ms）。以上 bull 行为（attemptsMade 在失败后自增、stalled 回收不计入尝试、同 jobId 重复添加不产生新 job、指数退避公式）已对照已安装的 bull 4.16.5 源码核实。
- KTD9. 事务后入队加对账：命令事务只写数据库（轮次 QUEUED），提交后才 `queue.add`；入队失败不回滚业务，只记日志并尽力写一条“入队失败，等待系统对账”事件。worker 内的 `ProvisionReconciler` 在启动时与每 15 秒扫描 QUEUED、RETRY_WAIT、RUNNING 且超过最小年龄（20 秒）、租约为空或已过期的轮次；年龄以轮次的 `updated_at` 计算，RETRY_WAIT 改以 `next_retry_at` 计算。bull job 处于 waiting/active/delayed 视为健康；缺失或已是 completed/failed 时先删除旧 job，再按剩余自动尝试次数补投（剩余为 0 则直接把轮次与工单置为失败），并写系统事件。剩余次数等于每轮上限减去本轮 FAILED 尝试数，INTERRUPTED 不计入；这与 bull 的口径一致，因为 stalled 回收不增加 attemptsMade。为防止会反复拖垮 worker 的任务被无限补投，本轮 INTERRUPTED 尝试达到 3 次时，对账器不再补投，而是把轮次与工单置为失败（原因“执行器反复中断”）。理由：数据库是权威，队列只是投递机制；`removeOnComplete` 会清理历史 job，jobId 去重不能作为唯一防线。
- KTD10. mock 云接口语义：`MockCloudModule` 运行在 API 进程，只有 `MOCK_CLOUD_ENABLED=true` 时才在 AppModule 中注册（缺省不注册）；开启时 `MOCK_CLOUD_TOKEN` 必须存在且不少于 32 位，否则进程拒绝启动。`POST /api/mock-cloud/v1/instances` 用内部令牌头鉴权（常量时间比较，`@Public` 跳过 JWT，`@SkipThrottle`），并以 `@Bypass` 返回模拟云厂商风格的原始 JSON 与真实 HTTP 状态：令牌无效 401、开通失败 503、成功 200 返回实例。实例表 `mock_cloud_instance` 以 `idempotency_key` 唯一且只在成功时落行；键已存在时立即返回同一实例，不受模式影响；并发插入撞唯一键时回读已有实例。模式取自上游参数配置 `sys_config.res_mock_cloud_mode`（success / fail / timeout / flaky），管理员可在现有“参数配置”页面修改，属于 `reuse`。timeout 模式延迟 6500ms 后仍会创建实例，以模拟“客户端超时但服务端已完成”；flaky 模式让同一个键的前 2 次请求失败。每次请求写入 `mock_cloud_request` 日志，供断言调用次数。worker 通过 `MOCK_CLOUD_BASE_URL`（隔离环境内为 `http://api:7001`）调用。
- KTD11. 错误语义沿用上游：在 `backend/src/constants/error-code.constant.ts` 追加 2001–2009 码段，以 `BusinessException` 抛出（HTTP 200 + 业务码，与上游一致）；前端 request 封装已对非 200 业务码弹出提示，验收断言业务码而非 HTTP 状态。mock 云接口模拟外部系统，不使用业务码（见 KTD10）。
- KTD12. 审计事件与导出日志自建：`res_ticket_event` 只追加、与业务变更同事务，按 `(ticket_id, id)` 排序；`res_export_log` 记录每次导出。尝试与事件中的错误信息截断到 500 字以内，只保存面向排障的摘要，不保存堆栈。上游只有登录、任务、验证码三类日志，`sys_task_log` 只能关联系统任务，不可复用。
- KTD13. 前端落位：页面放在 `frontend/src/views/resource-ticket/**`，菜单由迁移写入 `sys_menu`（component 路径映射到 views）；详情页是隐藏菜单（show=0），通过 query 参数 `id` 定位；API 手写在 `frontend/src/api/resource-ticket/`，不放进 openapi 生成目录以免被覆盖；新权限码同步追加到 `frontend/src/permission/permCode.ts`；表格与表单复用 DynamicTable、SchemaForm、useFormModal。服务端在列表行与详情中返回 `allowedActions`，在 `GET /meta` 中返回 `canSubmit` 与不可提交原因，前端只按它们显示按钮（管理员即使绕过 `@Perm` 也看不到“新建申请”）。导出用带鉴权头的 blob 下载（上游 request 封装不处理 blob）：保存前检查响应类型，不是 CSV 时按业务码提示且不保存文件，下载期间禁用按钮。详情页轮询规则：开通中每 2 秒；待审批与仍可重试的开通失败每 10 秒；驳回、撤回、已开通、重试已达上限视为终态，停止轮询；瞬时错误按退避重试 3 次后暂停并显示“自动刷新已暂停”横幅与手动刷新按钮；收到 2001 展示不存在页面；关闭 keepAlive。worker 状态徽标在详情页与追踪页显示，独立于工单轮询每 5 秒刷新。
- KTD14. 限流阈值可配置：上游全局 ThrottlerGuard 固定为 20 次/60 秒，而 vite 代理让所有浏览器请求来自同一 IP，会打断详情轮询与自动化测试。把 `backend/src/shared/shared.module.ts` 的阈值改为读取 `THROTTLE_LIMIT`、`THROTTLE_TTL_MS`（缺省仍为 20 与 60000），隔离环境设为 600/60 秒；工单控制器另用 `@Throttle` 放宽，mock 控制器 `@SkipThrottle`。
- KTD15. 迁移策略：保持 `DB_SYNCHRONIZE=false`，沿用上游流程（`nest build` 后 `pnpm migration:run`）。新增两份迁移，时间戳大于 `1717007831711`：建表迁移使用单条语句、utf8mb4/InnoDB，不建到 `sys_*` 的外键，改为保存姓名与部门快照；结构性种子迁移只写任何环境都需要的数据——角色（id 100 起）、菜单与按钮（id 200 起）、角色菜单关系、参数配置键——可重复执行，down 逆序删除。演示部门与演示账号不进迁移链，由幂等脚本 `backend/scripts/seed-demo.ts`（`pnpm seed:demo`）写入：只在 `NODE_ENV` 明确为 development 或 test 时执行，其他取值（含 production 与未设置）一律拒绝，隔离环境的 bootstrap 流程调用它。演示密码按上游算法 md5(明文 + psalt) 计算。不修改 `nest_admin.sql` 与 initData。
- KTD16. 隔离运行环境（用户指令）：所有安装、构建、测试与服务运行都在 colima profile `qiyegd` 的 compose 项目中进行，服务包括 mysql、redis、dev（工具箱）、api、worker、web（vite dev，代理到 `api:7001`）以及按需启动的 e2e（Playwright）。`devenv/bootstrap.sh` 在容器内生成被 gitignore 的 `backend/.env.development`（随机 JWT 密钥、mock 令牌）与 `frontend/.env.development.local`。宿主机只编辑文件与运行 git，通过 `scripts/devenv.sh` 调用 `DOCKER_CONTEXT=colima-qiyegd docker compose`，不切换全局 docker context，端口只绑定 127.0.0.1。
- KTD17. 测试分层：单测（ts-jest，纯函数：状态机、范围、允许操作、CSV 转义、重试判定、载荷哈希）→ 集成测试（真实 MySQL `qiyegd_test` 与 Redis 独立 DB：服务层并发、幂等、处理器幂等与对账）→ API 验收（针对运行中的 api + worker + mock：越权矩阵、全链路、失败重试、重复投递、对账补投）→ 崩溃恢复（宿主脚本编排 `kill -9` 与重启）→ 浏览器 E2E（Playwright 容器：全链路、刷新、越权页面、重试按钮）。登录验证码由测试读取 Redis `captcha:img:<id>` 获得，不在产品代码中加入绕过开关。

### Assumptions

以下是规划期的推断，用户未逐条确认（范围确认因用户授权自主推进而跳过）：

- 资源字段：规格 small(2C4G) / medium(4C8G) / large(8C16G)，镜像 ubuntu-24.04 / debian-12 / rocky-9，使用天数 1–90，用途说明 5–500 字。
- 部门主管以“`res_manager` 角色 + 同部门”表示，不新增部门负责人字段；本部门不含子部门。
- 禁止自审；主管本人提交的申请为已知限制。
- 管理员可读全部、可重试，不审批，不编辑或撤回他人工单。
- 主管可导出本部门数据，审计员与管理员导出全部，员工不提供导出。
- 手动重试权限：申请人、本部门主管、管理员；总轮次上限 3。
- 驳回意见必填（2–500 字），同意意见可选。
- “复制再申请”只对本人已驳回或已撤回的工单提供：用旧工单的规格、镜像、天数、用途预填新表单并生成新的幂等键，不直接创建工单；新工单的部门快照取提交时的部门。
- 只有持有 `res_employee` 或 `res_manager` 角色的用户可以提交申请；审计员与管理员不显示“新建申请”，服务端也拒绝其提交。
- 菜单按角色分配：员工可见“我的申请”；主管额外可见“审批队列”“工单追踪”（本部门）；审计员可见“工单追踪”（全部，含“导出记录”标签页）；管理员沿用上游行为可见全部菜单，但页面内按钮仍由服务端返回的允许操作控制；所有角色都可访问隐藏的“工单详情”。
- 允许同一申请人同时存在多张在途申请。
- 时间统一按 Asia/Shanghai 存储与展示；事件顺序以自增 id 为准。
- 演示账号统一使用密码 `Qy123456`（满足上游 LoginDto 校验：含数字且不少于 6 位），仅限本地。
- 自动尝试次数、退避、超时、租约、对账周期等取下文参数表的默认值，均可通过环境变量覆盖。

### High-Level Technical Design

#### 组件与部署

```mermaid
flowchart TB
  subgraph host[宿主机：只编辑文件与运行 git]
    browser[浏览器 127.0.0.1:8088]
  end
  subgraph vm[colima profile qiyegd：独立 VM 与 Docker daemon]
    web[web：vite dev server :8088]
    api[api：NestJS HTTP :7001<br/>工单 API + mock 云接口]
    worker[worker：createApplicationContext<br/>开通处理器 + 对账器 + 心跳]
    mysql[(MySQL 8.4：状态权威)]
    redis[(Redis 7.4 AOF：bull 队列/权限缓存/验证码/心跳)]
    dev[dev 工具箱：构建/迁移/测试]
    e2e[e2e：Playwright 按需]
  end
  browser -->|/api 代理| web
  web -->|strip 一层 /api| api
  api -->|事务写入| mysql
  api -->|提交后入队| redis
  worker -->|消费 res-provision| redis
  worker -->|尝试与终态回写| mysql
  worker -->|HTTP 幂等键 ticket-id| api
  dev --> mysql
  dev --> redis
  e2e --> web
  e2e -->|读取验证码| redis
```

#### 数据模型

```mermaid
erDiagram
  res_ticket ||--o| res_ticket_approval : "一单至多一条审批"
  res_ticket ||--o{ res_ticket_execution : "按轮次执行"
  res_ticket_execution ||--o{ res_ticket_attempt : "每次实际尝试"
  res_ticket ||--o{ res_ticket_event : "追加审计事件"
  res_ticket {
    int id PK
    int applicant_id "快照: applicant_name, applicant_dept_id, applicant_dept_name"
    string status
    int version
    string client_request_id "unique(applicant_id, client_request_id)"
    string client_request_hash
    int current_round
    int current_execution_id
    string instance_id
    string instance_ip
    string last_error_code
  }
  res_ticket_approval {
    int id PK
    int ticket_id "unique"
    int approver_id
    string decision
    string comment
    int ticket_version
  }
  res_ticket_execution {
    int id PK
    int ticket_id "unique(ticket_id, round_no)"
    int round_no
    string trigger
    string status
    int failed_attempts
    string lease_owner
    datetime lease_until
    datetime next_retry_at
  }
  res_ticket_attempt {
    int id PK
    int execution_id "unique(execution_id, attempt_no)"
    int attempt_no
    string status
    string worker_id
    string error_code
    string error_message
  }
  res_ticket_event {
    int id PK
    int ticket_id
    string event_type
    string actor_type
    json detail
  }
  mock_cloud_instance {
    int id PK
    string idempotency_key "unique"
    string instance_id "unique"
    string private_ip
  }
  mock_cloud_request {
    int id PK
    string idempotency_key
    string mode
    string outcome
  }
```

另有 `res_export_log`（导出人、范围、筛选条件、行数、时间），与工单无外键关系。

#### 工单状态机

```mermaid
stateDiagram-v2
  [*] --> PENDING_APPROVAL: 提交（幂等键）
  PENDING_APPROVAL --> PENDING_APPROVAL: 申请人修改（version+1）
  PENDING_APPROVAL --> WITHDRAWN: 申请人撤回
  PENDING_APPROVAL --> REJECTED: 本部门主管驳回
  PENDING_APPROVAL --> PROVISIONING: 本部门主管同意（建第1轮）
  PROVISIONING --> PROVISIONED: 本轮尝试成功
  PROVISIONING --> PROVISION_FAILED: 本轮自动尝试耗尽 / 对账判定无剩余次数
  PROVISION_FAILED --> PROVISIONING: 手动重试（轮次 < 3，建新轮）
  WITHDRAWN --> [*]
  REJECTED --> [*]
  PROVISIONED --> [*]
```

`PROVISION_FAILED` 在达到轮次上限后不再允许迁移（停留在该状态）。

#### 执行轮次与执行尝试状态机

```mermaid
stateDiagram-v2
  state 执行轮次 {
    [*] --> QUEUED: 审批/重试事务创建
    QUEUED --> RUNNING: 抢占租约
    RETRY_WAIT --> RUNNING: 退避到期后抢占
    RUNNING --> RUNNING: 租约过期后被新执行者接管
    RUNNING --> RETRY_WAIT: 非最后一次尝试失败
    RUNNING --> SUCCEEDED: 尝试成功
    RUNNING --> FAILED: 最后一次尝试失败
    QUEUED --> FAILED: 对账：无剩余次数
    RETRY_WAIT --> FAILED: 对账：无剩余次数
  }
  state 执行尝试 {
    [*] --> A_RUNNING: 开始
    A_RUNNING --> A_SUCCEEDED: mock 返回实例
    A_RUNNING --> A_FAILED: mock 失败或超时
    A_RUNNING --> A_INTERRUPTED: 执行者崩溃，被下一次尝试接管
  }
```

#### 审批到开通的时序

```mermaid
sequenceDiagram
  autonumber
  participant M as 部门主管
  participant API as api 进程
  participant DB as MySQL
  participant Q as Redis/bull
  participant W as worker
  participant C as mock 云接口
  M->>API: POST /res/tickets/:id/approve {version}
  API->>DB: 事务：条件更新工单→PROVISIONING，写审批、第1轮 QUEUED、事件
  DB-->>API: 提交成功
  API->>Q: add(exec-<id>, attempts=3) 入队失败则仅记录，等待对账
  API-->>M: 成功（工单详情）
  Q->>W: 交付 job
  W->>DB: 事务：FOR UPDATE 轮次，抢占租约，标记中断尝试，插入新尝试
  W->>C: POST instances（幂等键 ticket-<id>，超时 5s）
  alt 成功或键已存在
    C-->>W: 实例
    W->>DB: 事务：尝试成功、轮次成功、工单 PROVISIONED（带条件）
  else 失败或超时，且非最后一次
    W->>DB: 事务：尝试失败、轮次 RETRY_WAIT
    W-->>Q: 抛错，bull 按退避重试
  else 失败且为最后一次
    W->>DB: 事务：尝试失败、轮次 FAILED、工单 PROVISION_FAILED
    W-->>Q: 抛错，job 进入 failed
  end
```

#### 恢复与对账

```mermaid
flowchart TB
  crash[worker 被 kill -9] --> lock[bull 锁 15s 后过期]
  lock --> stalled[stalledInterval 5s 检测到 stalled]
  stalled --> redeliver[job 移回等待并重新交付]
  redeliver --> claim{租约已过期?}
  claim -->|是| interrupt[遗留尝试标记中断，插入新尝试]
  claim -->|否：另一执行者存活| skip[跳过，不调用 mock]
  lost[事务提交后未入队 / Redis 丢任务] --> recon[对账器每 15s 扫描非终态轮次]
  recon --> state{bull job 状态}
  state -->|waiting/active/delayed| healthy[健康，跳过]
  state -->|缺失/completed/failed| remain{剩余自动尝试 > 0?}
  remain -->|是| requeue[删除旧 job，补投，写系统事件]
  remain -->|否| fail[轮次与工单置失败，写系统事件]
```

#### 权限与范围矩阵

| 操作 | 员工 | 部门主管 | 审计员 | 管理员 |
| --- | --- | --- | --- | --- |
| 提交申请 | 是 | 是 | 否 | 否 |
| 列表/详情范围 | 本人 | 本部门（含本人） | 全部 | 全部 |
| 编辑/撤回 | 本人待审批 | 本人待审批 | 否 | 否 |
| 同意/驳回 | 否 | 本部门他人待审批 | 否 | 否 |
| 手动重试 | 本人开通失败 | 本部门开通失败 | 否 | 全部开通失败 |
| 复制再申请 | 本人已驳回/已撤回 | 本人已驳回/已撤回 | 否 | 否 |
| 导出 | 否 | 本部门 | 全部 | 全部 |

“是否可见”由 KTD2 的范围决定（范围外即 2001）；“是否可操作”由状态、角色与上表决定（可见但不可操作即 2004/2005）。

#### 关键参数与不变量

| 参数 | 默认值 | 环境变量 |
| --- | --- | --- |
| 每轮自动尝试次数 | 3 | `RES_PROVISION_ATTEMPTS` |
| 指数退避基数 | 3000ms | `RES_PROVISION_BACKOFF_MS` |
| mock 调用超时 | 5000ms | `RES_PROVIDER_TIMEOUT_MS` |
| 执行租约 | 7000ms | `RES_PROVISION_LEASE_MS` |
| bull lockDuration / stalledInterval / maxStalledCount | 15000ms / 5000ms / 2 | `RES_QUEUE_LOCK_MS`、`RES_QUEUE_STALLED_INTERVAL_MS` |
| 对账周期 / 最小年龄 | 15000ms / 20000ms | `RES_RECONCILE_INTERVAL_MS`、`RES_RECONCILE_MIN_AGE_MS` |
| 总轮次上限 | 3 | `RES_TICKET_MAX_ROUNDS` |
| 导出行数上限 | 5000 | `RES_EXPORT_MAX_ROWS` |
| worker 心跳周期 / 在线键过期 / `last-seen` 键过期 | 5s / 15s / 24h | 无 |
| 崩溃恢复脚本中 worker 保持停止的时长 | 至少 30s | 脚本参数 |
| mock timeout 模式延迟 | 6500ms | `MOCK_CLOUD_TIMEOUT_DELAY_MS` |
| 详情页轮询间隔（开通中 / 待审批与可重试失败） | 2000ms / 10000ms | 前端常量 |
| worker 状态徽标刷新间隔 | 5000ms | 前端常量 |

不变量：mock 超时 < 租约 < lockDuration/2；mock 超时 < mock timeout 模式延迟 < mock 超时 + 指数退避基数（保证超时后的下一次尝试能拿到已建实例）；对账最小年龄 > lockDuration。api 与 worker 启动时校验各自涉及的不变量，不满足即拒绝启动。

### Interface Contracts

| 接口 / 模式 | 消费方 | 规范来源 | 契约摘要 | 兼容性 | 验证 |
| --- | --- | --- | --- | --- | --- |
| 工单 REST API（greenfield） | 前端页面、API 验收、演示脚本 | `backend/src/modules/resource-ticket/ticket.controller.ts` 与 DTO，运行时 Swagger `/api-docs`；U5、U6 创建 | `/api/res/tickets` 下：`GET /mine`、`GET /approvals`、`GET /`（追踪）、`GET /:id`、`POST /`、`PUT /:id`、`POST /:id/withdraw`、`POST /:id/approve`、`POST /:id/reject`、`POST /:id/retry`、`GET /export`、`GET /export-logs`、`GET /meta`（`canSubmit` 及原因、worker 在线状态、轮次上限、枚举标签）；响应为上游 ResOp，错误为 2001–2009 业务码 | 新增，纯增量 | API 验收（U13） |
| mock 云接口（greenfield，内部，受开关控制） | worker 的 `CloudProviderClient` | `backend/src/modules/mock-cloud/mock-cloud.controller.ts`；U8 创建 | `MOCK_CLOUD_ENABLED=true` 时才注册；`POST /api/mock-cloud/v1/instances`，请求头 `x-mock-cloud-token`，体含 `idempotencyKey`、`spec`、`osImage`、`ticketId`；成功 200 返回实例原始 JSON，令牌无效 401，开通失败 503 与错误码；客户端把非 2xx 或缺少实例字段的响应一律视为失败 | 新增 | 集成测试（U8）+ API 验收 |
| 开通队列 job（greenfield） | worker 处理器、对账器 | `backend/src/modules/resource-ticket/resource-ticket.constants.ts`；U7 创建 | 队列 `res-provision`、prefix `res:provision`、job 名 `provision`、数据 `{ executionId }`、jobId `exec-<executionId>` | 新增 | 集成测试（U9、U10） |
| 数据库 schema（greenfield） | 后端全部 | `backend/src/migrations/1795737600000-res-ticket-schema.ts`；U2 创建 | 8 张新表与约束（见数据模型） | 新增；down 可回滚 | migration run/revert + `schema:log`（U2） |
| 前端权限码类型（evolution） | 前端 `hasPermission` / `v-auth` / 表格 actions | `frontend/src/permission/permCode.ts`；U11 修改 | 追加 `res:ticket:*` 字面量 | 纯增量 | `pnpm typecheck` |
| 参数配置键（evolution） | mock 云接口 | `sys_config.res_mock_cloud_mode`；U2 种子写入 | 取值 success / fail / timeout / flaky，非法值按 success 处理并告警 | 纯增量 | 集成测试（U8） |

### Implementation Scope Boundaries

以下关切经过评估，**考虑过但不构建**：

- 部门负责人字段（`sys_dept.leader_user_id`）：角色 + 同部门已足以表达，避免修改上游表结构；若后续出现“一个部门多名主管各管一摊”的需求再引入。
- 在 JWT 中携带部门：会引入缓存一致性问题（调岗后旧 token 仍带旧部门）；改为每次请求读库（KTD2）。
- SSE/WebSocket 推送状态：轮询已满足 R19，且跨 api/worker 进程推送需要额外的 Redis pub/sub 管道；轮询在终态后停止，负载可忽略。
- BullMQ 迁移：上游使用 bull 4，用户要求复用现有队列。
- 产品代码内的验证码绕过开关：测试改为读取 Redis 中的验证码答案（KTD17），避免把安全后门带进产品路径。

### Evidence & Limitations

- 研究来源：本次 spec-plan Phase 1 的 5 个只读研究切片（后端认证与范围、后端基础设施与队列、种子与迁移、前端架构、流程边界分析），每个切片的关键断言都经过独立核查员对照源码复核，核查修正已并入本计划。源码身份：分支 `feat/resource-ticket-mvp`，HEAD `a9726a3`，工作区干净。
- 直接源码依据（节选）：`backend/src/modules/auth/guards/rbac.guard.ts`（admin 短路、`@Perm` 数组 every 语义、权限缓存缺失时回源分支失效）；`backend/src/modules/auth/services/token.service.ts`（token 载荷只有 uid/pv/roles）；`backend/src/modules/system/task/task.module.ts`、`task.processor.ts`（唯一已注册队列、处理器吞异常、stalled 120s）；`backend/src/app.module.ts`（全局 guard/拦截器顺序）；`backend/src/shared/shared.module.ts`（限流 20 次/60 秒硬编码）；`backend/src/config/database.config.ts`（entities 与 migrations 指向 dist、multipleStatements 依赖脚本名）；`frontend/src/router/asyncModules/index.ts`（component 映射）；`frontend/src/utils/request.ts`（业务码解包、10s 超时、不处理 blob）；`backend/src/modules/auth/controllers/captcha.controller.ts`（4 位数字验证码、Redis TTL 300s）。
- bull 行为已核实：在隔离环境中读取已安装的 bull 4.16.5 源码确认——`lib/commands/addJob-6.lua` 对已存在的自定义 jobId 直接返回原 id，不新建 job；`lib/job.js` 的 `moveToFailed` 先通过 `_saveAttempt` 自增 `attemptsMade`，再以 `attemptsMade < attempts` 决定是否重试，因此处理器内“`attemptsMade + 1 >= attempts` 即最后一次”成立；`lib/backoffs.js` 的指数退避为 `round((2^attemptsMade − 1) × delay)`（基数 3000ms 时依次为 3s、9s）；`lib/commands/moveStalledJobsToWait-7.lua` 使用独立的 `stalledCounter`，超过 `maxStalledCount` 时以 “job stalled more than allowable limit” 移入 failed；`lib/queue.js` 默认 lockDuration 30000、lockRenewTime 为其一半、stalledInterval 30000、maxStalledCount 1。U7、U9 仍以集成测试复证。
- 局限二：上游实体与 `nest_admin.sql` + 2.0.0 迁移在 `DB_SYNCHRONIZE=false` 下是否完全对齐未经运行验证；由 U2 用 `schema:log` 核实，差异仅限上游表时以补充对齐迁移处理并记录。
- 局限三：前端 `.env.development.local` 覆盖 `VITE_API_PROXY_TARGET` 的优先级只有静态证据，由 U1 实测确认。
- 局限四：Playwright 镜像版本需在执行时按 npm 上 `@playwright/test` 的最新稳定版选定，二者版本必须一致（U14）。

### System-Wide Impact

- 后端 API：in-scope，新增工单与 mock 接口，不改现有接口。
- 认证与授权：in-scope，新增角色、菜单、按钮权限与服务层范围判定；不修改 JwtAuthGuard、RbacGuard 的逻辑。
- 共享基础设施：in-scope，限流阈值改为可配置（缺省不变）；AppModule 注册两个新模块。
- 数据：in-scope，新增 8 张表；结构性种子迁移向 `sys_role`、`sys_menu`、`sys_role_menus`、`sys_config` 写入固定 id 段数据，down 迁移可删除；`seed:demo` 脚本只在非生产环境另外向 `sys_dept`、`sys_user`、`sys_user_roles` 写入演示数据，并提供清理选项。
- 队列与 Redis：in-scope，新增 `res:provision` 前缀与心跳键；不影响 `system:sys-task` 队列。
- 前端：in-scope，新增 4 个页面、共享组件、API 模块与权限码；不改现有页面。
- 运维形态：in-scope，新增独立 worker 进程与 compose 服务；上游 Dockerfile、ecosystem.config.js 不改（out-of-scope：MVP 只做本地隔离环境）。
- Agent/工具：out-of-scope，本系统没有 agent 交互面。

### Risks & Dependencies

| 风险 | 影响 | 缓解 |
| --- | --- | --- |
| 上游实体与种子 schema 在关闭 synchronize 后不一致 | 上游页面报错，迁移不可信 | U2 运行 `schema:log`；只在上游表有差异时写补充对齐迁移并记录；不开启 synchronize |
| bull 行为与假设不符 | 重试次数或恢复语义错误 | 已对照已安装源码核实（见 Evidence & Limitations）；U7、U9 再以集成测试复证 |
| 权限缓存不随迁移刷新（上游 Redis 缓存无 TTL，缺失时视为无权限） | 迁移后已登录用户看不到新菜单 | 演示与测试在迁移后重新登录；文档注明 |
| 全局限流与代理同 IP | 轮询与测试被 429 打断 | KTD14 |
| 登录强制验证码 | 自动化无法登录 | 测试读取 Redis `captcha:img:<id>`（KTD17） |
| 恢复耗时（锁过期 + stalled 检测） | 演示时等待 | 参数表的取值使恢复在约 20 秒内完成；验收最长等待 90 秒 |
| 同一模型族编写需求、计划、实现与评审 | 共因性错误不易被发现 | 真实运行的测试作为主要证据；spec-code-review 采用多角色并对发现做对抗复核；在验证合同中声明这一局限 |
| Vite+ 工具链较新、Playwright 镜像体积大 | 环境搭建耗时 | 全部在隔离环境内执行，失败时记录并降级为 API 层证据，不宣称浏览器结果 |

### Open Questions

全部为 deferred（不阻塞实现），由对应单元在执行中关闭：

- 上游 schema 与实体是否需要补充对齐迁移（U2，`schema:log`）。
- Playwright 版本选型（U14）。
- 前端 env 覆盖优先级（U1，实测）。

### Output Structure

```text
backend/src/
  worker.ts
  worker.module.ts
  migrations/
    1795737600000-res-ticket-schema.ts
    1795737600001-res-ticket-seed.ts
  modules/resource-ticket/
    resource-ticket.module.ts
    resource-ticket.constants.ts
    resource-ticket.config.ts
    ticket.controller.ts
    domain/        状态机、范围、允许操作、重试判定、CSV、载荷哈希（含 *.spec.ts）
    dto/
    entities/      ticket、ticket-approval、ticket-execution、ticket-attempt、ticket-event、export-log
    services/      ticket-actor、ticket-query、ticket-command、ticket-event、ticket-export、worker-status
    queue/         provision-queue.module.ts、provision-queue.service.ts
    worker/        ticket-worker.module.ts、provision.processor.ts、provision-executor.service.ts、
                   provision-reconciler.service.ts、cloud-provider.client.ts、worker-heartbeat.service.ts
  modules/mock-cloud/
    mock-cloud.module.ts、mock-cloud.controller.ts、mock-cloud.service.ts、entities/、dto/
backend/test/
  jest-integration.json、integration/
  jest-acceptance.json、acceptance/
  support/
backend/scripts/seed-demo.ts
backend/scripts/demo-flow.ts
frontend/src/api/resource-ticket/
frontend/src/views/resource-ticket/
  my/、approval/、track/、detail/、components/
frontend/tests/resource-ticket.test.ts
e2e/
  package.json、playwright.config.ts、tests/、support/
devenv/bootstrap.sh
scripts/devenv.sh
docs/architecture/resource-ticket-architecture.md
docs/validation/2026-11-27-resource-ticket-mvp-test-report.md
README.md
```

### Sequencing

```mermaid
flowchart TB
  subgraph A[阶段 A：地基]
    U1[U1 隔离环境编排]
    U2[U2 数据模型与迁移]
  end
  subgraph B[阶段 B：后端核心]
    U3[U3 领域规则]
    U4[U4 范围与查询]
    U7[U7 开通队列与投递]
    U5[U5 命令服务与工单 API]
    U6[U6 导出与导出日志]
  end
  subgraph C[阶段 C：执行链路]
    U8[U8 mock 云接口]
    U9[U9 worker 与处理器]
    U10[U10 对账器]
  end
  subgraph D[阶段 D：前端、验收与交付]
    U11[U11 前端基础]
    U12[U12 前端页面]
    U13[U13 演示脚本与 API 验收]
    U14[U14 浏览器 E2E]
    U15[U15 文档与测试报告]
  end
  U1 --> U2 --> U3 --> U4 --> U7 --> U5 --> U6
  U5 --> U9
  U7 --> U9 --> U10
  U8 --> U9
  U2 --> U8
  U5 --> U11 --> U12
  U9 --> U13
  U10 --> U13
  U6 --> U13
  U12 --> U14
  U13 --> U15
  U14 --> U15
```

---

## Implementation Units

| U-ID | 标题 | 主要文件 | 依赖 |
| --- | --- | --- | --- |
| U1 | 隔离环境运行编排 | `docker-compose.yml`、`devenv/bootstrap.sh`、`scripts/devenv.sh` | 无 |
| U2 | 数据模型、迁移与种子 | `backend/src/modules/resource-ticket/entities/*`、`backend/src/migrations/*` | U1 |
| U3 | 领域规则（纯函数） | `backend/src/modules/resource-ticket/domain/*` | U2 |
| U4 | 调用者解析、范围与查询服务 | `services/ticket-actor.service.ts`、`services/ticket-query.service.ts` | U3 |
| U5 | 命令服务与工单 API | `services/ticket-command.service.ts`、`ticket.controller.ts` | U4、U7 |
| U6 | 导出与导出日志 | `services/ticket-export.service.ts` | U5 |
| U7 | 开通队列注册与投递 | `queue/*`、`resource-ticket.constants.ts` | U4 |
| U8 | mock 云接口 | `backend/src/modules/mock-cloud/*` | U2 |
| U9 | worker 进程与开通处理器 | `backend/src/worker.ts`、`worker/*` | U5、U7、U8 |
| U10 | 对账器 | `worker/provision-reconciler.service.ts` | U9 |
| U11 | 前端 API、权限码与共享组件 | `frontend/src/api/resource-ticket/*`、`views/resource-ticket/components/*` | U5 |
| U12 | 前端页面 | `frontend/src/views/resource-ticket/{my,approval,track,detail}/index.vue` | U11 |
| U13 | 演示脚本、API 验收与崩溃恢复编排 | `backend/test/acceptance/*`、`backend/scripts/demo-flow.ts` | U6、U9、U10 |
| U14 | 浏览器 E2E | `e2e/*` | U12、U13 |
| U15 | 文档、测试报告与复用清单 | `README.md`、`docs/architecture/*`、`docs/validation/*` | U13、U14 |

### U1. 隔离环境运行编排

**Goal:** 在 colima profile `qiyegd` 中补齐 api、worker、web、e2e 服务与一键脚本，让后续所有构建、迁移、测试与演示都在隔离环境里一条命令完成。

**Requirements:** R23；实现 KTD16、KTD14 的环境部分。

**Dependencies:** 无（基础工具箱、MySQL、Redis 已在 `a9726a3` 建好）。

**Files:**
- 修改 `docker-compose.yml`（新增 api、worker、web、e2e 服务；dev 设置 `TMPDIR`/`NODE_COMPILE_CACHE` 指向容器内 `/tmp`）
- 新建 `devenv/bootstrap.sh`
- 新建 `scripts/devenv.sh`
- 新建 `devenv/git-hooks/pre-commit`（在 dev 容器内运行前后端上游的 lint-staged）
- 修改根 `.gitignore`（compile cache、e2e 报告目录）

**Approach:**
1. api 与 worker 使用同一工具箱镜像，分别运行构建产物 `dist/main.js` 与 `dist/worker.js`，`NODE_ENV=development`，`init: true`，`restart: unless-stopped`；dist 缺失时打印提示并退出。
2. web 运行 `pnpm dev`，通过 `frontend/.env.development.local` 把代理目标指向 `http://api:7001`；端口 8088 绑定 127.0.0.1。
3. e2e 使用 Playwright 官方镜像，放在 compose profile `e2e` 下，只在按需执行时启动。
4. `devenv/bootstrap.sh` 在 dev 容器内幂等地生成被 gitignore 的 `backend/.env.development`（DB/Redis 指向服务名、`DB_SYNCHRONIZE=false`、随机 32 位以上 JWT/刷新密钥、`MOCK_CLOUD_ENABLED=true` 与随机 32 位以上 mock 令牌、`THROTTLE_LIMIT=600`）与 `frontend/.env.development.local`；已存在时不覆盖。
5. `scripts/devenv.sh` 只封装 `DOCKER_CONTEXT=colima-qiyegd docker compose`，提供 up、bootstrap、build、migrate（迁移后执行 `pnpm seed:demo`）、test、acceptance、crash-test、e2e、logs、down 等子命令；绝不执行 `docker context use`。
6. 清理安装时落在工作区的 `backend/node-compile-cache`、`backend/tsx-0`、`frontend/node-compile-cache`。
7. 提交钩子：上游后端的 `simple-git-hooks` 在容器内安装依赖时向 `.git/hooks` 写入了调用宿主机 `pnpm` 的 pre-commit。改为仓库内配置 `core.hooksPath=devenv/git-hooks`，钩子通过 compose 在 dev 容器中运行 lint-staged（环境未启动时给出明确提示并失败）；dev 服务设置 `SKIP_INSTALL_SIMPLE_GIT_HOOKS=1`，防止重新安装覆盖。保留上游的提交前检查，不绕过。

**Patterns to follow:** 现有 `docker-compose.yml` 的命名卷与 127.0.0.1 端口绑定写法；`backend/.env.development.example` 的变量名。

**Test scenarios:**
- Test expectation: none -- 纯环境编排，无业务行为；以运行时冒烟验证。

**Verification:** 在全新卷上执行 bootstrap → build → migrate → up 后，`http://127.0.0.1:8088` 能打开登录页并能用上游 admin 账号登录；`docker compose ps` 中 api、worker、web 均为运行状态；工作区 `git status` 不出现生成的 env 文件与缓存目录。

### U2. 数据模型、迁移与种子

**Goal:** 用 TypeORM 实体与两份迁移落地 8 张新表和结构性种子，用 `seed:demo` 脚本写入演示部门与账号，建立集成测试基建，并确认关闭 synchronize 后整库 schema 与实体一致。

**Requirements:** R5、R21、R22、R23；实现 KTD4 的约束部分、KTD12、KTD15、KTD11。

**Dependencies:** U1。

**Files:**
- 新建 `backend/src/modules/resource-ticket/entities/ticket.entity.ts`、`ticket-approval.entity.ts`、`ticket-execution.entity.ts`、`ticket-attempt.entity.ts`、`ticket-event.entity.ts`、`export-log.entity.ts`
- 新建 `backend/src/modules/resource-ticket/domain/ticket-status.ts`（最小状态常量，供实体引用）
- 新建 `backend/src/modules/mock-cloud/entities/mock-cloud-instance.entity.ts`、`mock-cloud-request.entity.ts`
- 新建 `backend/src/migrations/1795737600000-res-ticket-schema.ts`、`backend/src/migrations/1795737600001-res-ticket-seed.ts`
- 新建 `backend/scripts/seed-demo.ts`
- 修改 `backend/package.json`（追加 `seed:demo` 与 `test:integration` 脚本）
- 修改 `backend/src/constants/error-code.constant.ts`（追加 2001–2009）
- 新建 `backend/test/jest-integration.json`（rootDir 与模块别名沿用上游 jest 配置，匹配 `*.int-spec.ts`，串行执行）
- 新建 `backend/test/support/test-db.ts`（准备 `qiyegd_test` 库并执行迁移、按用例清理业务表）、`backend/test/support/test-redis.ts`（独立 Redis DB 与队列前缀）
- 新建 `backend/test/integration/migrations.int-spec.ts`

**Approach:**
1. 实体继承上游 `CommonEntity`；状态字段用 `domain/ticket-status.ts` 中的字符串枚举常量（U2 建最小集合，U3 扩充标签与事件类型）；时间列精度到毫秒。
2. 建表迁移每条 `queryRunner.query` 只含一条语句（不依赖 multipleStatements），显式 `ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`，建立 KTD4 中的唯一约束与 `res_*` 表之间的外键，不建到 `sys_*` 的外键。
3. 结构性种子迁移：角色 100 `res_employee`、101 `res_manager`、102 `res_auditor`；菜单 200 起：目录“资源工单”、菜单“我的申请/审批队列/工单追踪”、隐藏菜单“工单详情”及按钮权限；角色菜单关系按 Assumptions 中的菜单分配写入；`sys_config` 写入 `res_mock_cloud_mode=success`。全部使用固定 id 并可重复执行；down 先删除引用角色 100–102 的 `sys_user_roles` 绑定（上游该外键对角色不级联），再逆序删除角色菜单关系、菜单、角色与配置键。
4. 演示数据脚本 `seed-demo.ts`（KTD15）：部门 100“资源中台演示”、101“研发一部（A）”、102“研发二部（B）”（mpath 按上游 materialized-path 格式）；用户 200 `a_emp1`、201 `a_emp2`、202 `a_mgr`、203 `b_emp1`、204 `b_mgr`、205 `auditor`（密码 `Qy123456`，md5(明文 + psalt)）；员工绑定 `res_employee`，主管绑定 `res_employee` 与 `res_manager`，审计员绑定 `res_auditor`。必须在结构性种子之后执行；以固定 id 幂等写入；只在 `NODE_ENV` 明确为 development 或 test 时执行，其他取值（含未设置）一律拒绝；`--clean` 选项删除这些演示用户、角色绑定与部门。
5. 集成测试基建：`test:integration` 使用 `backend/test/jest-integration.json`，串行执行（共享测试库与队列）；支持文件负责准备 `qiyegd_test` 库、执行迁移、在用例间清理业务表与测试队列。
6. 错误码：2001 工单不存在或无权访问、2002 工单状态已变化、2003 工单内容已被更新、2004 无权执行该操作、2005 不能审批本人申请、2006 重试次数已达上限、2007 幂等键已用于不同内容、2008 申请人未分配部门、2009 导出数据超过上限。
7. 迁移后运行 `typeorm schema:log`：新表必须无差异；上游表若有差异，记录差异并以单独的对齐迁移处理（不开启 synchronize）。

**Patterns to follow:** `backend/src/migrations/1717007831711-update-table_2_0_0.ts` 的迁移写法；`backend/src/modules/todo/todo.entity.ts` 的实体写法；`backend/src/modules/user/user.service.ts` 中的 md5 加盐算法。

**Test scenarios:**
- 在空的 `qiyegd_test` 库上依次执行全部迁移成功，8 张新表与唯一约束存在。
- 再次执行 `migration:run` 不报错（无待执行迁移）；单独重放结构性种子不产生重复行。
- 只执行迁移时库中不存在任何演示账号与演示部门；执行 `seed:demo` 后存在，重复执行不产生重复行；`NODE_ENV` 为 production 或未设置时 `seed:demo` 拒绝执行且不写库；`seed:demo --clean` 删除全部演示用户、绑定与部门。
- `migration:revert` 回滚结构性种子后，新增角色、菜单、角色菜单关系与配置键全部消失，上游种子数据不受影响；在已执行 `seed:demo` 的库上回滚也不触发外键错误；再次 `migration:run` 可恢复。
- 用演示账号与 `Qy123456` 计算的哈希等于库中 `password` 字段（验证演示密码算法）。
- 唯一约束生效：插入重复的 `(ticket_id, round_no)` 被数据库拒绝。

**Verification:** 迁移在测试库上 run/revert/run 全部成功；`schema:log` 对新表无差异；执行 `seed:demo` 后演示账号能通过上游 `/api/auth/login` 登录，并按角色拉取到对应的“资源工单”菜单。

### U3. 领域规则（纯函数）

**Goal:** 把状态迁移、范围解析、允许操作、重试判定、CSV 转义与载荷哈希写成无 IO 的纯函数，作为服务层唯一的规则来源。

**Requirements:** R5、R6、R7、R8、R9、R15、R22；实现 KTD2、KTD3 的判定部分。

**Dependencies:** U2。

**Files:**
- 修改 `backend/src/modules/resource-ticket/domain/ticket-status.ts`（扩充工单、轮次、尝试、事件类型枚举与中文标签）
- 新建 `backend/src/modules/resource-ticket/domain/ticket-state-machine.ts`
- 新建 `backend/src/modules/resource-ticket/domain/ticket-scope.ts`
- 新建 `backend/src/modules/resource-ticket/domain/allowed-actions.ts`
- 新建 `backend/src/modules/resource-ticket/domain/retry-policy.ts`
- 新建 `backend/src/modules/resource-ticket/domain/csv.ts`
- 新建 `backend/src/modules/resource-ticket/domain/request-hash.ts`
- 新建上述文件同目录的 `*.spec.ts`

**Approach:**
1. 状态机以“迁移表”表达：给定当前状态与动作返回目标状态或非法；服务层在执行条件更新前调用它，条件更新的 WHERE 子句与迁移表来源一致。
2. 范围解析输入为 `{ uid, deptId, roles }`，输出 SELF/DEPT/ALL 与可见性判定函数；提交资格判定输出 `canSubmit` 与原因（只有持有 `res_employee` 或 `res_manager` 角色且有部门才可提交，否则原因码为 2004 或 2008）；允许操作输入为“调用者 + 工单快照 + 轮次上限”，输出操作列表（EDIT、WITHDRAW、APPROVE、REJECT、RETRY、COPY）及不可操作的原因码，其中 COPY 只对申请人本人的已驳回或已撤回工单给出。
3. 重试判定区分“自动尝试是否为最后一次”（基于 bull 的 attemptsMade 与 attempts）与“手动重试是否允许”（状态 + 轮次上限）；退避时刻计算与 bull 指数退避公式一致（实现时以 U9 核实的公式为准）。
4. CSV：字段以双引号包裹并转义内部引号，以 `=`、`+`、`-`、`@`、制表符、回车开头的单元格前置单引号，输出带 UTF-8 BOM。
5. 载荷哈希：对白名单字段按固定顺序规范化后计算 SHA-256。

**Execution note:** 先写规则测试，再实现函数。

**Patterns to follow:** `backend/src/modules/system/task/task.util.spec.ts` 的纯函数测试风格。

**Test scenarios:**
- 迁移表：待审批→同意得到开通中；已驳回→同意为非法；开通失败→重试（轮次 2/3）得到开通中；开通失败→重试（轮次 3/3）为非法。
- 范围：`admin` 与 `res_auditor` 为 ALL；仅 `res_manager` 为 DEPT；无角色为 SELF；同时具有员工与主管角色时取更宽的 DEPT。
- 允许操作：申请人在待审批得到 EDIT/WITHDRAW；同部门主管对他人待审批得到 APPROVE/REJECT；主管对本人工单不得 APPROVE（原因 2005）；他部门主管什么也得不到（不可见）；审计员对任何状态都没有修改类操作；管理员对开通失败得到 RETRY 但永远没有 APPROVE；轮次达上限时 RETRY 消失；申请人对本人已驳回、已撤回工单得到 COPY，对已开通工单没有 COPY。
- 提交资格：员工与主管 `canSubmit` 为真；审计员、管理员为假（原因 2004）；无部门的员工为假（原因 2008）。
- 重试判定：attempts=3 时 attemptsMade 为 0、1 不是最后一次，为 2 是最后一次；退避时刻随 attemptsMade 递增。
- CSV：`=SUM(A1)`、`+1`、`-1`、`@x` 被前置单引号；含逗号、换行、双引号的字段被正确包裹；输出以 BOM 开头。
- 载荷哈希：字段顺序不同但值相同得到同一哈希；任一字段变化得到不同哈希；白名单外字段不影响哈希。

**Verification:** `pnpm test` 中新增规格全部通过，上游原有 5 个规格仍通过。

### U4. 调用者解析、范围与查询服务

**Goal:** 提供实时读取调用者角色与部门的解析服务，以及统一带范围的列表、详情与导出行查询，使任何读取入口都无法绕过范围。

**Requirements:** R6、R8、R9、R18；实现 KTD2。

**Dependencies:** U3。

**Files:**
- 新建 `backend/src/modules/resource-ticket/services/ticket-actor.service.ts`
- 新建 `backend/src/modules/resource-ticket/services/ticket-query.service.ts`
- 新建 `backend/src/modules/resource-ticket/services/ticket-event.service.ts`（事件追加写，供 U5 命令服务与 U9、U10 的 worker 共用）
- 新建 `backend/src/modules/resource-ticket/dto/ticket-query.dto.ts`
- 新建 `backend/test/integration/ticket-scope.int-spec.ts`

**Approach:**
1. 调用者解析：由 uid 查询 `sys_user` 的状态、昵称与 `dept_id`，角色取自请求上下文中 RbacGuard 写入的 DB 角色（缺失时回查 `sys_user_roles`）；输出 `{ uid, name, deptId, deptName, roles, scope }`。
2. 查询服务只暴露带调用者参数的方法：`listMine`、`listApprovals`（本部门、待审批、排除本人；调用者没有 `res_manager` 角色时返回空列表）、`listTrack`（调用者范围内）、`getDetail`（范围外抛 2001；返回工单、审批记录、执行轮次及尝试、按 id 升序的事件、`allowedActions`）、`findExportRows`。追踪列表与导出共用同一个筛选 DTO：状态、申请人（姓名模糊匹配）、提交时间范围；部门筛选只对 ALL 范围调用者生效，其他范围传入时忽略。
3. 分页沿用上游 `paginate(queryBuilder, { page, pageSize })` 与 `Pagination{ items, meta }` 结构；列表行同样附带 `allowedActions`。

**Patterns to follow:** `backend/src/helper/paginate/index.ts`；`backend/src/modules/user/user.service.ts` 中 `leftJoinAndSelect('user.dept', 'dept')` 的查法。

**Test scenarios:**
- Covers AE1. 预置 A、B 两部门各若干工单：A 主管的 `listTrack` 只含 A 部门工单，`listApprovals` 只含 A 部门他人的待审批工单；B 员工的 `listMine` 只含本人工单；审计员的 `listTrack` 含两部门全部工单。
- Covers AE1. A 主管对 B 部门工单调用 `getDetail` 抛 2001；B 员工对同部门他人工单调用 `getDetail` 抛 2001。
- Covers AE11. A 主管本人提交的待审批工单不出现在其 `listApprovals` 中。
- 部门快照：员工提交后把其 `dept_id` 改到 B，A 主管仍能看到该工单，B 主管看不到。
- 角色实时生效：把 A 主管的 `res_manager` 角色撤销后，同一会话再次查询时范围立刻退化为 SELF。
- 无部门的主管（`dept_id` 为空）：追踪列表与导出只含本人工单，审批队列为空，他人工单详情返回 2001。
- 详情中的事件严格按 id 升序；子资源只在工单可见时返回。

**Verification:** `pnpm test:integration` 中范围用例全部通过。

### U5. 命令服务与工单 API

**Goal:** 实现提交、修改、撤回、同意、驳回、手动重试六个命令及其 HTTP 接口，保证事务一致、并发安全、事件同步落库，并在提交后投递开通任务。

**Requirements:** R1、R2、R3、R5、R7、R8、R10、R11、R13、R15、R21；实现 KTD3、KTD4、KTD5、KTD9（入队部分）、KTD11、KTD14。

**Dependencies:** U4、U7。

**Files:**
- 新建 `backend/src/modules/resource-ticket/services/ticket-command.service.ts`
- 新建 `backend/src/modules/resource-ticket/services/worker-status.service.ts`
- 新建 `backend/src/modules/resource-ticket/dto/create-ticket.dto.ts`、`update-ticket.dto.ts`、`decision.dto.ts`、`version.dto.ts`（撤回用，只含 version）、`retry.dto.ts`
- 新建 `backend/src/modules/resource-ticket/ticket.controller.ts`
- 新建 `backend/src/modules/resource-ticket/resource-ticket.module.ts`
- 修改 `backend/src/app.module.ts`（注册 ResourceTicketModule）
- 修改 `backend/src/shared/shared.module.ts`（限流阈值读取环境变量）
- 新建 `backend/test/integration/ticket-command.int-spec.ts`

**Approach:**
1. 每个命令先经 U4 的带范围读取判定可见性（范围外抛 2001），再按 U3 判定操作资格（不具备时抛 2004、2005 等），然后在 `entityManager.transaction` 内按 KTD4 条件更新工单行（含 version）；影响 0 行时重读工单，区分状态冲突（2002）、轮次上限（2006）与版本冲突（2003）并抛对应业务码；再写审批、执行轮次、事件。
2. 提交：先用 U3 的提交资格判定，不具备者抛 2004（审计员、管理员）或 2008（无部门）；部门快照取自调用者解析结果（客户端传入的部门、状态、申请人等字段被 DTO 白名单剔除）；唯一键冲突按 KTD5 回读。
3. 同意与重试在事务内创建执行轮次（同意建第 1 轮，重试建 `current_round + 1` 轮，`trigger` 分别为 APPROVAL、MANUAL_RETRY），提交后调用 U7 的投递服务；重试请求携带 `expectedRound` 作为条件，防止并发重试。
4. 控制器路由前缀 `res/tickets`，用 `definePermission('res:ticket', …)` 声明 list、create、update、read、approval、approve、retry、track、export 权限，每个接口单一权限字符串（上游数组语义为全部满足）；控制器加 `@Throttle` 放宽；`GET /meta` 只需登录，返回调用者的 `canSubmit` 与原因、worker 在线状态（在线与否以带过期时间的心跳键是否存在判定，最近心跳时间取自 `res:worker:last-seen`）、轮次上限与枚举标签；调用者范围为 ALL 时另返回部门选项（id 与名称，取自 `sys_dept`），供追踪页部门筛选使用，不为审计员授予上游部门接口权限。撤回请求体必须携带 version（KTD4）。
5. 限流：`SharedModule` 的 ThrottlerModule 改为读取 `THROTTLE_LIMIT`、`THROTTLE_TTL_MS`，缺省保持 20 与 60000。

**Execution note:** 先写并发与冲突的集成测试，再实现命令服务。

**Patterns to follow:** `backend/src/modules/user/user.service.ts` 的 `entityManager.transaction` 用法；`backend/src/modules/todo/todo.controller.ts` 的 `definePermission` 与 `@Perm` 用法；`backend/src/common/decorators/api-result.decorator.ts`。

**Test scenarios:**
- Covers AE2. 同一申请人、同一幂等键、同一内容并发 20 次提交：库中 1 张工单、1 条 SUBMITTED 事件，所有返回值的工单 id 相同；同键不同内容返回 2007。
- Covers AE3. 待审批工单并发 10 次同意（来自同部门两名主管）夹杂 2 次驳回：恰好 1 次成功；审批记录 1 条；若同意成功则执行轮次恰好 1 个；其余请求返回 2002；失败的事务不残留审批或事件。
- Covers AE4. 携带过期 version 的同意返回 2003，携带最新 version 成功。
- 同意与撤回并发：二者只有一个成功，不出现“已撤回却有执行轮次”。
- Covers AE11. 主管同意本人工单返回 2005，工单保持待审批。
- Covers AE12. 审计员调用提交、编辑、撤回、同意、驳回、重试全部被拒（无权限或 2004），状态与事件不变；管理员调用提交返回 2004，即使其账号带有部门。
- 撤回携带过期 version 返回 2003；不携带 version 被 DTO 校验拒绝。
- Covers AE1. A 主管对 B 部门工单调用编辑、撤回、同意、驳回、重试全部返回 2001，B 工单 version 与事件不变；携带过期 version 或 expectedRound 时同样只返回 2001。
- Covers AE7. 开通失败的工单并发 5 次重试只产生 1 个新轮次；达到轮次上限后重试返回 2006；工单不在开通失败时重试返回 2002。
- 驳回意见为空或超过 500 字被 DTO 校验拒绝；提交时附带 `status`、`applicantDeptId` 等受保护字段被忽略，部门取自服务端。
- 入队失败（让投递服务抛错）时命令仍返回成功，轮次保持 QUEUED，并留下一条入队失败事件。

**Verification:** `pnpm test:integration` 命令类用例全部通过；Swagger 中出现全部工单接口。

### U6. 导出与导出日志

**Goal:** 提供与追踪列表同范围、同筛选的 CSV 导出，并记录每次导出。

**Requirements:** R6、R22；实现 KTD12 的导出日志部分。

**Dependencies:** U5。

**Files:**
- 新建 `backend/src/modules/resource-ticket/services/ticket-export.service.ts`
- 修改 `backend/src/modules/resource-ticket/ticket.controller.ts`（`GET /export`、`GET /export-logs`）
- 新建 `backend/test/integration/ticket-export.int-spec.ts`

**Approach:**
1. 导出复用 U4 的 `findExportRows`，行数超过上限抛 2009；用 U3 的 CSV 函数生成内容，以 `@Bypass` 跳过上游响应包装，设置 `text/csv; charset=utf-8` 与附件文件名。
2. 写 `res_export_log`（导出人、范围、筛选条件、行数）；`GET /export-logs` 只对 ALL 范围调用者开放。

**Patterns to follow:** 上游 `@Bypass` 装饰器的用法（`backend/src/common/interceptors/transform.interceptor.ts`）。

**Test scenarios:**
- Covers AE1. A 主管导出的 CSV 只含 A 部门工单；审计员导出含两部门工单。
- Covers AE12. 每次导出都新增一条导出日志，行数与 CSV 数据行一致；员工调用导出被拒。
- 筛选条件（状态、时间范围）与追踪列表结果一致。
- 含公式前缀、逗号、换行的用途说明在 CSV 中被正确转义。
- 超过行数上限时返回 2009 且不写导出日志。

**Verification:** 集成测试通过；用 curl 携带主管 token 下载的文件可被表格软件正确识别为 UTF-8。

### U7. 开通队列注册与投递

**Goal:** 以上游写法注册 `res-provision` 队列，提供 API 与 worker 共用的队列模块和事务后投递服务。

**Requirements:** R12、R14；实现 KTD6、KTD9（投递部分）。

**Dependencies:** U4（队列模块与投递服务只依赖常量与配置，U5 在其之上调用投递服务）。

**Files:**
- 新建 `backend/src/modules/resource-ticket/resource-ticket.constants.ts`
- 新建 `backend/src/modules/resource-ticket/resource-ticket.config.ts`（参数表中的环境变量读取与不变量校验，供 api 与 worker 共用）
- 新建 `backend/src/modules/resource-ticket/queue/provision-queue.module.ts`
- 新建 `backend/src/modules/resource-ticket/queue/provision-queue.service.ts`
- 新建 `backend/test/integration/provision-queue.int-spec.ts`

**Approach:**
1. 队列模块用 `BullModule.registerQueueAsync`，Redis 连接取自 `redis` 配置，设置 prefix 与 KTD6 的队列参数；API 模块与 worker 模块都导入它，处理器只在 worker 模块中提供。
2. 投递服务 `enqueue(executionId, attempts)` 使用固定 jobId 与 job 选项；`ensureRequeued` 供对账器使用（先删除 completed/failed 的同名 job 再添加）。
3. 以集成测试复证已核实的 bull 行为（同 jobId 去重、attemptsMade 计数、指数退避，见 Evidence & Limitations），并把这些依赖写进代码注释。

**Patterns to follow:** `backend/src/modules/system/task/task.module.ts`、`task.util.ts`（jobId 约定）。

**Test scenarios:**
- 同一 executionId 连续 enqueue 两次，队列中只有 1 个 job。
- job 选项包含 attempts、退避与保留策略，jobId 为 `exec-<id>`。
- 用必定抛错的测试处理器消费 attempts=3 的 job：每次失败后 `attemptsMade` 依次为 1、2、3，两次重试的延迟约为 3 秒与 9 秒，第 3 次失败后 job 进入 failed（经由真实 bull 失败链路复证“最后一次”判定）。
- `ensureRequeued` 在 job 已 completed 时能删除旧 job 并重新加入，在 job 处于 waiting 时不重复加入。

**Verification:** 集成测试通过，复证结果与已核实的源码行为一致（不一致则触发停止条件）。

### U8. mock 云接口

**Goal:** 提供有幂等保证、可切换失败模式的模拟开通接口及其调用日志。

**Requirements:** R4、R12、R17；实现 KTD10。

**Dependencies:** U2。

**Files:**
- 新建 `backend/src/modules/mock-cloud/mock-cloud.module.ts`、`mock-cloud.controller.ts`、`mock-cloud.service.ts`、`dto/create-instance.dto.ts`
- 修改 `backend/src/app.module.ts`（`MOCK_CLOUD_ENABLED=true` 时注册 MockCloudModule）
- 新建 `backend/test/integration/mock-cloud.int-spec.ts`

**Approach:**
1. 模块注册与令牌按 KTD10：开关关闭时不注册；开关打开但令牌缺失或短于 32 位时启动失败；控制器 `@Public` + `@SkipThrottle` + `@Bypass`，用常量时间比较校验请求头令牌，不一致返回 HTTP 401。
2. 服务先查 `idempotency_key`：已存在直接返回同一实例并累计请求次数，记录 outcome=EXISTING；否则读取 `sys_config.res_mock_cloud_mode`（经上游 ParamConfigService）：success 创建并返回；fail 返回 HTTP 503 与错误码；flaky 对同一个键前 2 次返回失败；timeout 延迟 6500ms 后创建实例再返回。创建依靠唯一约束防止并发重复，冲突时回读。
3. 每次请求写 `mock_cloud_request`（键、模式、结果、耗时）。

**Patterns to follow:** `backend/src/modules/system/param-config/param-config.service.ts` 的 `findValueByKey`。

**Test scenarios:**
- Covers AE10. timeout 模式下客户端在 5 秒放弃，6.5 秒后实例行存在；随后同键请求立即返回同一实例。
- 同一个键并发 10 次成功模式请求，只产生 1 个实例行，10 条请求日志。
- fail 模式返回 503 且不产生实例行；flaky 模式同一个键第 3 次成功。
- 缺少或错误的令牌返回 HTTP 401，不写实例。
- `MOCK_CLOUD_ENABLED` 未开启时该路由不存在；开启但令牌缺失或过短时应用启动失败并给出明确错误。
- 配置值非法时按 success 处理并输出告警日志。

**Verification:** 集成测试通过；mock 接口不在前端菜单与普通用户可调用范围内（无令牌即拒绝）。

### U9. worker 进程与开通处理器

**Goal:** 建立独立 worker 进程，实现带租约、终态回写与中断识别的开通处理器，以及心跳与 provider 客户端。

**Requirements:** R4、R12、R14、R15、R16、R17、R20；实现 KTD7、KTD8。

**Dependencies:** U5（事件与状态写入约定）、U7、U8。

**Files:**
- 新建 `backend/src/worker.ts`、`backend/src/worker.module.ts`
- 新建 `backend/src/modules/resource-ticket/worker/ticket-worker.module.ts`、`provision.processor.ts`、`provision-executor.service.ts`、`cloud-provider.client.ts`、`worker-heartbeat.service.ts`
- 修改 `backend/package.json`（新增 `start:worker` 脚本）
- 新建 `backend/test/integration/provision-processor.int-spec.ts`

**Approach:**
1. worker 入口启用 shutdown hooks 与 winston 日志；WorkerModule 按 KTD7 精简导入；启动时校验参数不变量。
2. 处理器只负责把 job 交给执行服务；执行服务按 KTD8 运行（每次抢占生成唯一租约令牌，写结果的同一事务释放租约）；worker 标识为“主机名:pid:启动随机串”。provider 客户端用 axios（上游已有依赖）设置超时：超时映射为 PROVIDER_TIMEOUT，连接失败与 5xx 映射为 PROVIDER_UNAVAILABLE，其他非 2xx（含 401）或响应体缺少实例字段映射为 PROVIDER_REJECTED，三者都按失败处理并进入重试；错误信息按 KTD12 截断后入库。
3. 每个关键步骤写事件：ATTEMPT_STARTED、ATTEMPT_INTERRUPTED、ATTEMPT_FAILED、RETRY_SCHEDULED、ATTEMPT_SUCCEEDED、EXECUTION_FAILED、PROVISIONED；操作者类型为 WORKER。
4. 心跳每 5 秒写 Redis 键 `res:worker:heartbeat:<workerId>`（15 秒过期，用于判定在线），同时写 `res:worker:last-seen`（24 小时过期，值为最近心跳时间戳，供离线时展示）。

**Execution note:** 先写“重复投递”和“最后一次尝试失败”的集成测试，再实现执行服务。

**Patterns to follow:** `backend/src/modules/system/task/task.processor.ts` 的 `@Processor`/`@Process` 写法（但失败必须向外抛出）；`backend/src/shared/logger/logger.service.ts`。

**Test scenarios:**
- 成功路径：处理一个 QUEUED 轮次后，尝试 1 条成功，轮次成功，工单已开通并写入实例 ID 与 IP，事件顺序完整。
- Covers AE6. mock 为 fail：同一 job 连续运行 3 次，产生 3 条失败尝试，前两次后轮次为 RETRY_WAIT 且有 `next_retry_at`，第 3 次后轮次失败、工单开通失败、`last_error_code` 可见。
- Covers AE5. 轮次已成功时再次处理（同 jobId 与不同 jobId 的 job 各一次）：不新增尝试、不调用 mock（以请求日志计数断言）、工单不变。
- 并发处理同一轮次（同一进程内两个执行服务实例同时运行）：两者的租约令牌不同，只有一个抢到租约并调用 mock，另一个跳过（以 mock 请求日志计数断言）。
- 失败尝试写结果时释放租约：失败后立即再次处理同一轮次能马上抢占成功，不会因 7 秒租约未过期而被跳过。
- 遗留 RUNNING 尝试且租约已过期时，新尝试把它标记为 INTERRUPTED 并以 `attempt_no + 1` 开始。
- mock 返回 401 或缺少实例字段的 200 响应时，尝试记为 PROVIDER_REJECTED 失败，不会被当成成功。
- 租约被另一执行者接管后（把 `lease_until` 人为改到过去再让第二个执行者抢占），原执行者的结果写入影响 0 行而被放弃，新持有者的租约与轮次状态不受影响。
- 工单已不在开通中（例如被人为改动）时处理器跳过并记录日志，不调用 mock。
- Covers AE10. timeout 模式：第 1 次尝试记为 PROVIDER_TIMEOUT 失败，第 2 次尝试拿到同一实例而成功，实例数为 1。

**Verification:** 集成测试通过；在隔离环境中启动 worker 后，日志显示队列连接成功且心跳键存在。

### U10. 对账器

**Goal:** 让投递丢失、bull 放弃（stalled 超限）或 Redis 丢任务的执行轮次能被自动发现并补投或置失败。

**Requirements:** R16；实现 KTD9 的对账部分。

**Dependencies:** U9。

**Files:**
- 新建 `backend/src/modules/resource-ticket/worker/provision-reconciler.service.ts`
- 修改 `backend/src/modules/resource-ticket/worker/ticket-worker.module.ts`
- 新建 `backend/test/integration/provision-reconciler.int-spec.ts`

**Approach:**
1. 启动时执行一次，之后按周期执行；单次扫描设置批量上限，防止积压时一次补投过多。
2. 候选条件、年龄计算基准（`updated_at`，RETRY_WAIT 用 `next_retry_at`）与剩余次数口径按 KTD9；补投写 EXECUTION_REQUEUED 事件，置失败写 EXECUTION_FAILED 事件，操作者类型为 SYSTEM。

**Patterns to follow:** 上游对 `@nestjs/schedule` 的使用（worker 中单独 `ScheduleModule.forRoot()`，不引入 CronService）。

**Test scenarios:**
- Covers AE9. QUEUED 轮次超过最小年龄且队列中没有对应 job：扫描后队列中出现 job，事件中出现系统补投。
- 队列中 job 处于 waiting 或 delayed：扫描不做任何事。
- 轮次已有 2 次失败尝试且 job 处于 failed：补投时 attempts 为 1。
- 轮次已有 3 次失败尝试且 job 缺失：轮次与工单被置为失败，不再补投。
- 轮次已有 3 次中断尝试且 job 处于 failed：轮次与工单被置为失败，原因为“执行器反复中断”，不再补投。
- 年龄小于阈值或租约未过期的轮次不被处理。

**Verification:** 集成测试通过。

### U11. 前端 API、权限码与共享组件

**Goal:** 为四个页面提供类型化 API、权限码以及状态标签、时间线、执行轮次、worker 状态与操作弹窗等共享部件。

**Requirements:** R9、R18、R19、R20；实现 KTD13。

**Dependencies:** U5。

**Files:**
- 新建 `frontend/src/api/resource-ticket/index.ts`、`frontend/src/api/resource-ticket/types.ts`
- 修改 `frontend/src/permission/permCode.ts`
- 新建 `frontend/src/views/resource-ticket/components/constants.ts`、`TicketStatusTag.vue`、`TicketTimeline.vue`、`ExecutionRounds.vue`、`WorkerStatusBadge.vue`、`ticket-form-schemas.ts`、`ticket-columns.tsx`、`useTicketActions.tsx`
- 新建 `frontend/tests/resource-ticket.test.ts`

**Approach:**
1. API 函数沿用生成客户端的风格（路径带 `/api`、`request<T>()`、末参 `options`）。导出接口单独使用带鉴权头的 blob 请求：保存前检查响应类型，是 CSV 才用 file-saver 保存，否则把 blob 解析为 JSON 并按业务码提示；下载期间按钮禁用并显示加载态。
2. 共享操作弹窗：同意/驳回（携带 version，驳回意见必填）、编辑（携带 version）、撤回（二次确认并携带 version）、重试（二次确认并携带 expectedRound）；提交表单在打开时生成 `clientRequestId`，失败保留、成功更换；“复制再申请”用旧工单内容预填同一表单并生成新的 `clientRequestId`。
3. 业务码到界面反应的统一映射：2001 提示后关闭弹窗并刷新列表（详情页展示不存在页面）；2002、2003、2006 提示并刷新当前数据；2004、2005 提示且保持当前状态；2007 提示“内容与上次提交不一致”，更换 `clientRequestId` 后由用户重新提交；2008 由 `GET /meta` 的 `canSubmit` 预先禁用“新建申请”并显示原因；2009 提示缩小筛选范围。`canSubmit` 为假时按原因区分：原因 2004（审计员、管理员）隐藏“新建申请”，原因 2008（无部门）显示禁用按钮与原因提示。
4. 状态用“颜色 + 文字”表达；时间线按事件 id 顺序，区分用户、执行器与系统事件，失败项展示错误码与信息。
5. worker 状态徽标独立于工单轮询，每 5 秒请求 `GET /meta`：在线显示绿色“执行器在线”，离线显示橙色“执行器离线”与最近心跳时间；离线且工单在开通中时提示“开通将在执行器恢复后继续”。

**Patterns to follow:** `frontend/src/views/system/user/columns.tsx`、`formSchemas.tsx`；`frontend/src/hooks/useModal/useFormModal.tsx`；`frontend/src/api/backend/api/account.ts` 的函数风格。

**Test scenarios:**
- 状态到标签与颜色的映射覆盖全部工单状态。
- 轮询间隔判定：开通中为 2 秒；待审批与仍可重试的开通失败为 10 秒；驳回、撤回、已开通、重试已达上限时不再轮询。
- allowedActions 到按钮的映射：无 RETRY 时不显示重试按钮；有 COPY 时显示“复制再申请”。
- 时间线条目排序以 id 为准，同一时间戳的事件不乱序。
- 导出响应判定：`text/csv` 视为文件；`application/json` 的 blob 解析出业务码 2009 时返回“缩小筛选范围”提示且不保存。
- worker 徽标映射：在线与离线两种状态都渲染出正确的文案与颜色。

**Verification:** `pnpm typecheck`、`pnpm lint`、`vp test` 通过。

### U12. 前端页面

**Goal:** 交付我的申请、审批队列、工单追踪与工单详情四个页面，覆盖完整交互与状态。

**Requirements:** R1、R2、R3、R9、R15、R18、R19、R20、R22。

**Dependencies:** U11。

**Files:**
- 新建 `frontend/src/views/resource-ticket/my/index.vue`
- 新建 `frontend/src/views/resource-ticket/approval/index.vue`
- 新建 `frontend/src/views/resource-ticket/track/index.vue`
- 新建 `frontend/src/views/resource-ticket/detail/index.vue`

**Approach:**
1. 我的申请：DynamicTable 列表 + 工具栏“新建申请”（由 `canSubmit` 控制显示与禁用原因）；行操作按 allowedActions 显示详情、编辑、撤回、重试、复制再申请。申请表单：规格与镜像用下拉选择，天数用数字输入（1–90），用途用多行文本（5–500 字）；提交成功后留在列表、提示成功并提供“查看详情”链接。
2. 审批队列：本部门待审批列表，每行展示申请人、规格、镜像、天数、用途摘要与提交时间，使主管不进详情也能判断；行内同意/驳回；为空时显示空状态说明，调用者没有 `res_manager` 角色（例如管理员）时空状态文案为“仅部门主管有审批待办”。
3. 工单追踪：按调用者范围的列表，筛选项按 U4 的统一筛选 DTO，部门下拉框的选项来自 `GET /meta` 返回的部门列表且只对 ALL 范围显示；工具栏导出 CSV；审计员与管理员可见“导出记录”标签页；页头显示 worker 状态徽标。
4. 工单详情：基本信息、实例信息、审批记录、执行轮次与尝试、事件时间线、可用操作与 worker 状态徽标；轮询按 KTD13 的规则；瞬时错误退避重试 3 次后暂停，页头显示“自动刷新已暂停”横幅与手动刷新按钮；收到 2001 时展示“工单不存在或无权访问”结果页；keepAlive 关闭。
5. 每个页面 `defineOptions({ name })`；加载、空、错误、无权限、提交中、冲突等状态都有可见反馈；按钮在请求期间禁用以防重复点击。

**Patterns to follow:** `frontend/src/views/system/user/index.vue`、`frontend/src/views/system/schedule/task/index.vue`。

**Test scenarios:**
- Test expectation: 页面行为由 U14 的浏览器 E2E 覆盖；本单元以 typecheck、lint 与构建为门禁。

**Verification:** `pnpm typecheck`、`pnpm lint`、`pnpm build` 通过；在隔离环境中以各演示账号登录，四个页面按角色显示，详情页在开通过程中自动刷新。

### U13. 演示脚本、API 验收与崩溃恢复编排

**Goal:** 针对运行中的完整栈（api + worker + mock）用真实 HTTP 证明全部验收示例，并提供生成演示工单的脚本和 worker `kill -9` 恢复编排。

**Requirements:** R6–R17、R21、R22、R23。

**Dependencies:** U6、U9、U10。

**Files:**
- 新建 `backend/test/jest-acceptance.json`（串行执行）
- 修改 `backend/package.json`（新增 `test:acceptance` 脚本）
- 新建 `backend/test/support/api-client.ts`（登录：取验证码 id → 读 Redis 答案 → 登录）、`backend/test/support/mock-mode.ts`（切换并复位 mock 模式、按日志计数断言）
- 新建 `backend/test/acceptance/cross-dept.acc-spec.ts`、`idempotency.acc-spec.ts`、`failure-retry.acc-spec.ts`、`duplicate-delivery.acc-spec.ts`、`full-flow.acc-spec.ts`
- 新建 `backend/test/acceptance/recovery-phases.ts`（崩溃恢复与投递丢失的分阶段步骤，由宿主脚本按阶段调用）
- 新建 `backend/scripts/demo-flow.ts`
- 修改 `scripts/devenv.sh`（`acceptance`、`crash-test`、`demo` 子命令）

**Approach:**
1. 验收在 dev 容器内运行，通过服务名访问 api；每个用例使用独立的新建工单。mock 模式是全局状态，因此验收串行执行，每个切换模式的用例在结束时把模式复位为 success。
2. 宿主脚本 `crash-test` 编排两个需要停启 worker 的场景，停止 worker 的方法固定为：先执行 `docker update --restart=no` 关闭该容器的自动重启，再对 worker 进程执行 `kill -9`；恢复时先恢复重启策略再启动容器。
   - 崩溃恢复（AE8）：prepare 阶段把 mock 设为 timeout、提交并同意一张工单、等待尝试进入执行中并输出工单 id；随后杀死 worker 并保持停止至少 30 秒（心跳过期时间加两个徽标刷新周期），断言 `GET /meta` 显示离线；再启动 worker 并断言恢复在线；verify 阶段等待最长 90 秒直至工单已开通，并断言被打断的尝试为 INTERRUPTED、mock 实例为 1、事件完整。脚本记录从启动 worker 到工单已开通的实测耗时。
   - 投递丢失（AE9）：先停止 worker，再提交并同意一张工单，确认队列中出现对应 job 后将其删除，等待超过对账最小年龄后启动 worker，断言出现 EXECUTION_REQUEUED 系统事件、工单最终已开通且 mock 实例为 1。
3. 演示脚本以真实 API 生成一组状态各异的工单（待审批、已驳回、已开通、开通失败），切换 mock 模式时使用管理员调用上游参数配置接口，结束时复位为 success。

**Test scenarios:**
- Covers AE1. 越权矩阵：A 主管对 B 部门工单的列表、详情、编辑、撤回、同意、驳回、重试、导出共 8 个入口全部拒绝或不含，B 工单无任何变化；同样的请求由 B 主管发出则成功。
- Covers AE2、AE3. HTTP 层并发提交与并发审批的计数断言（工单、审批、轮次、job、实例）。
- Covers AE5. 直接向 Redis 队列重复投递同一执行（同 jobId 与不同 jobId），实例与尝试数不变。
- Covers AE6、AE7. 失败三次 → 开通失败 → 切换 success → 重试成功；重试上限与并发重试。
- Covers AE8. 崩溃恢复脚本通过：`/meta` 先报告离线、启动后恢复在线；被打断的尝试为 INTERRUPTED；最终已开通且 mock 实例为 1。
- Covers AE9. worker 停止期间删除已同意工单的 bull job，启动 worker 后由对账器补投并完成开通（由 `crash-test` 编排）。
- Covers AE12. 审计员写操作全部被拒、导出成功并有导出日志。
- Covers AE13. 全链路成功，员工可见实例信息。

**Verification:** `scripts/devenv.sh acceptance` 与 `scripts/devenv.sh crash-test` 全部通过并保存输出。

### U14. 浏览器 E2E

**Goal:** 在 Playwright 容器中用真实浏览器证明全链路、刷新一致性、越权页面与重试操作。

**Requirements:** R6、R9、R18、R19、R20。

**Dependencies:** U12、U13（复用崩溃恢复脚本编排浏览器观察用例）。

**Files:**
- 新建 `e2e/package.json`、`e2e/playwright.config.ts`
- 新建 `e2e/support/login.ts`（拦截验证码接口取 id，读 Redis 答案）、`e2e/support/redis.ts`
- 新建 `e2e/tests/ticket-flow.spec.ts`
- 新建 `e2e/tests/worker-restart.spec.ts`（浏览器观察者，由崩溃恢复脚本在后台启动）
- 修改 `docker-compose.yml`（e2e 服务）
- 修改 `scripts/devenv.sh`（`crash-test --with-browser`：先运行 U13 的 prepare 阶段取得工单 id，再带该 id 在后台启动观察用例，然后执行 kill、保持停止与重启步骤）

**Approach:**
1. 选定 `@playwright/test` 最新稳定版并使用同版本官方镜像；baseURL 为 `http://web:8088`；失败时保留截图与 trace。
2. 用例使用新建工单，结束后不依赖清理；Playwright 使用单 worker 串行执行，切换 mock 模式的用例结束时复位为 success。
3. 观察用例打开一张开通中的工单详情页，依次等待 worker 徽标变为“离线”再变回“在线”，期间刷新一次页面并核对状态与时间线和 API 一致，最后等待工单“已开通”。

**Test scenarios:**
- Covers AE13. `a_emp1` 在表单提交 → `a_mgr` 在审批队列同意 → 详情页时间线自动推进到“已开通”并显示实例信息。
- Covers AE8（刷新部分）. 开通进行中刷新详情页，页面状态与时间线与 API 返回一致；终态后刷新仍一致。
- Covers AE8（在线状态部分）. 崩溃恢复期间，详情页 worker 徽标先显示“离线”，重启后显示“在线”，工单最终“已开通”。
- 主管在追踪页导出 CSV 成功下载，文件内容只含本部门工单。
- Covers AE1. `a_mgr` 的审批队列与追踪页看不到 B 部门工单；直接访问 B 工单详情 URL 显示“工单不存在或无权访问”。
- Covers AE6. mock 设为 fail 后同意，详情页显示失败原因与重试按钮；切回 success 点击重试，最终“已开通”。
- 表单重复快速点击提交只生成 1 张工单。

**Verification:** `scripts/devenv.sh e2e` 与 `scripts/devenv.sh crash-test --with-browser` 通过，截图保存到 `docs/validation/` 下的证据目录。

### U15. 文档、测试报告与复用清单

**Goal:** 交付启动说明、架构说明、实际测试结果与“上游复用/个人新增”表。

**Requirements:** R23。

**Dependencies:** U13、U14。

**Files:**
- 新建 `README.md`（根目录：概览、环境准备、一键启动、演示账号、测试命令、已知限制）
- 新建 `docs/architecture/resource-ticket-architecture.md`
- 新建 `docs/validation/2026-11-27-resource-ticket-mvp-test-report.md`

**Approach:**
1. 架构说明复用本计划的图并更新为实现后的实际情况，补充接口清单与参数表。
2. 测试报告只记录实际执行的命令、时间、退出码、通过/失败数与关键输出片段；未执行或失败的项如实标注。崩溃恢复的单次实测耗时作为观测值如实记录并注明测量条件；不写吞吐、并发容量等性能压测数字，也不据此下性能结论。
3. “上游复用/个人新增”表基于 `git diff main...feat/resource-ticket-mvp --stat` 与本计划 KTD 的姿态分类逐项列出。

**Test scenarios:**
- Test expectation: none -- 文档单元；以“按 README 从零启动可复现”作为验证。

**Verification:** 在清空卷后按 README 执行，能完成启动、迁移、登录与全链路演示；测试报告中的每一项都能对应到实际运行输出。

---

## Verification Contract

**Product Contract 确认状态**：`unconfirmed`。Product Contract 由 spec-plan 依据用户任务说明编写，同一模型族负责需求、计划、实现与评审，存在共因性局限；以真实运行的测试作为主要证据，并由 spec-code-review 多角色评审加对抗复核来部分弥补，不宣称独立人工批准。

**最大未证实风险**：真实进程被杀死时的“恰好一次开通”与恢复时延——只能由 U13 的崩溃恢复脚本在真实 compose 栈上证明，单测与集成测试都无法替代。

**证据性质**：所有命令由执行者在隔离环境实际运行，输出记录到测试报告（transcribed + source-bound，即注明运行时的 git 提交）；不存在 provider-confirmed 的外部执行回执。

| 命令（均在隔离环境，经 `scripts/devenv.sh` 调用） | 适用单元 | 期望证据 |
| --- | --- | --- |
| `cd backend && pnpm build` | U2–U10 | 退出码 0 |
| `cd backend && pnpm lint` | U2–U10、U13 | 新增文件无 ESLint 错误 |
| `cd backend && pnpm test` | U3（含上游原有 5 个规格） | 全部通过 |
| `cd backend && pnpm migration:run`，随后 `typeorm schema:log` | U2 | 迁移成功；新表无差异 |
| `cd backend && pnpm test:integration` | U2、U4–U10 | 全部通过 |
| `scripts/devenv.sh acceptance` | U13 | 全部通过 |
| `scripts/devenv.sh crash-test` | U13 | 崩溃恢复与投递丢失两个场景均通过，并记录单次实测的恢复耗时（观测值） |
| `scripts/devenv.sh crash-test --with-browser` | U14 | 通过，浏览器观察用例看到徽标离线后恢复在线 |
| `cd frontend && pnpm typecheck && pnpm lint && pnpm build` | U11、U12 | 退出码 0 |
| `cd frontend && vp test` | U11（含上游原有 4 个测试） | 全部通过 |
| `scripts/devenv.sh e2e` | U14 | 全部通过，保留截图 |

**涉及文件的既有契约测试**：后端 `src/config/security.config.spec.ts`、`src/global/env.spec.ts`、`src/modules/system/task/task.util.spec.ts`、`src/modules/user/demo-admin.util.spec.ts`、`src/modules/user/user.service.spec.ts`（由 `pnpm test` 覆盖，修改 `shared.module.ts`、`app.module.ts`、错误码后必须仍通过）；前端 `tests/` 下 4 个 vitest 测试（由 `vp test` 覆盖，修改 `permCode.ts` 后必须仍通过）。

**各类命令的盲区**：

- 单测：证明不了数据库并发、唯一约束与事务回滚。
- 集成测试：证明不了 HTTP 守卫链、限流、序列化与真实进程崩溃。
- API 验收：证明不了页面按钮显示与浏览器状态管理。
- 崩溃恢复脚本：只验证单副本 worker，证明不了多副本竞争下的时延。
- 浏览器 E2E：只覆盖 Chromium，证明不了其他浏览器与移动端布局。
- 全部命令：不产生吞吐、并发容量等性能数字与性能结论；崩溃恢复耗时只是单次观测值，不代表典型或上限。

**证明意图对照**：

| 验收示例 | 证明意图 | 证据来源 |
| --- | --- | --- |
| AE1 跨部门越权 | required | U4、U5 集成测试 + U13 越权矩阵 + U14 越权页面 |
| AE2 重复提交 | required | U5 集成测试 + U13 |
| AE3 并发审批 | required | U5 集成测试 + U13 |
| AE4 过期版本 | required | U5 集成测试 |
| AE5 重复消息 | required | U9 集成测试 + U13 |
| AE6 失败与重试 | required | U9 集成测试 + U13 + U14 |
| AE7 重试并发与上限 | required | U5 集成测试 + U13 |
| AE8 worker 崩溃恢复 | required | U13 崩溃恢复脚本（含 `/meta` 离线与恢复断言）+ U14 浏览器观察用例与刷新 |
| AE9 投递丢失 | required | U10 集成测试 + U13 |
| AE10 超时即结果未知 | required | U8、U9 集成测试 |
| AE11 禁止自审 | required | U4、U5 集成测试 |
| AE12 审计只读 | required | U5、U6 集成测试 + U13 |
| AE13 全链路 | required | U13 + U14 |

**收尾对账规则**：宣称完成前，逐条把上表的 required 证明意图对应到实际运行结果；任何一条缺失、失败或未运行，都只能如实报告为未完成或受限，不得以“其余命令全部通过”替代。

---

## Definition of Done

**全局**

- 15 个单元的验证项全部满足，Verification Contract 中所有命令在隔离环境实际运行通过，输出写入测试报告。
- 用户给出的 5 条验收全部有对应的通过证据（见 Success Criteria 与证明意图对照）。
- 上游原有测试仍全部通过；对上游代码的修改仅限 Goal Capsule 列出的五处，并在复用清单中逐项说明。
- 只执行迁移的库中不存在演示账号；演示账号只由 `seed:demo` 在非生产环境写入。
- 宿主机没有新增全局安装；所有生成的 env 文件、缓存与报告目录都被 gitignore。
- 清理完成：实现过程中放弃的尝试代码、调试输出与临时脚本已从 diff 中移除。
- 文档齐全：README（启动说明与演示账号）、架构说明、测试报告、上游复用/个人新增表。

**分单元**

| 单元 | 完成信号 |
| --- | --- |
| U1 | 从空卷一键启动，登录页可用，api/worker/web 运行 |
| U2 | 迁移 run/revert/run 成功，新表 `schema:log` 无差异，只迁移时无演示账号，`seed:demo` 后演示账号可登录 |
| U3 | 规则单测全部通过 |
| U4 | 范围集成测试全部通过 |
| U5 | 命令与并发集成测试全部通过，Swagger 可见全部接口 |
| U6 | 导出集成测试通过，CSV 编码正确 |
| U7 | 队列测试通过，bull 源码核实结论与计划一致 |
| U8 | mock 接口集成测试通过 |
| U9 | 处理器集成测试通过，worker 心跳可见 |
| U10 | 对账集成测试通过 |
| U11 | typecheck、lint、vitest 通过 |
| U12 | typecheck、lint、构建通过，四个页面按角色可用 |
| U13 | API 验收与崩溃恢复脚本通过 |
| U14 | 浏览器 E2E 与带浏览器的崩溃恢复均通过，并留存截图 |
| U15 | 按 README 可从零复现；测试报告与实际输出一致 |
