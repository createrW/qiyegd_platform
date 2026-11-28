---
title: 资源工单 MVP 加固与验证（后继计划 002） - Plan
type: feat
date: 2026-11-27
status: completed
artifact_contract: spec-unified-plan/v1
artifact_readiness: implementation-ready
product_contract_source: spec-plan-bootstrap
execution: code
---

# 资源工单 MVP 加固与验证（后继计划 002） - Plan

## Goal Capsule

**目标**：把工单中台 MVP 交付时披露的残留风险中“真实且代价有界”的几项收口，并把三项从未验证的运行形态（Redis 故障、多 worker 副本、非 Chromium 浏览器）变成有实测证据的结论或被如实记录的缺陷。结果是：运维不会因误配把模拟云带进生产（本 MVP 不支持生产运行：生产禁开只保证误配时进程直接拒绝启动，不代表存在可用的生产开通配置，worker 唯一的 `CloudProvider` 实现只调用模拟云；接入真实云时再放开 R1 并实现新的 `CloudProvider`）；Redis 卡顿时入队与对账补投这两处 Redis 调用本身有界，不会长时间占住数据库行锁（整库挂起时请求会先被鉴权层阻塞，不在本计划承诺内，延后项已登记）；主管在“页面元数据”加载失败时能在页内恢复，键盘用户重试后不丢焦点；评审者能分清“已验证”“已验证但有缺陷”“仍未验证”。

**变化与不变**：新增 1 个环境变量（Redis 操作等待上限，默认值不改变现有行为的正确性）、模拟云在 `NODE_ENV=production` 时拒绝启动、`next_retry_at` 改由数据库时间写入、三个页面的元数据恢复交互、3 个 `scripts/devenv.sh` 子命令与 Firefox/WebKit 两个 Playwright project、一份新的加固测试报告以及架构说明与 README 的对齐。工单状态机、权限矩阵、数据模型、HTTP 接口形状、开通幂等语义保持不变；不改动上游（nest-admin / vue3-antdv-admin）原有文件；不接真实云；不下性能或容量结论。

**推荐方案**：每项缺陷用已有边界内的最小改动关闭（在已有的 `ProvisionQueueService` 与对账器上加等待上限，而不是拆事务或改 bull 连接选项；在已有的 `useTicketMeta` 旁加一个薄的恢复组合函数），三项验证用“先观测、后固化”的编排脚本完成，观测到的缺陷按统一判定标准决定“有界修复”或“只记录并立项”（KTD3、KTD5、KTD6）。

**选择理由**：计划 001 的恢复模型靠“数据库为权威 + 对账补投”，Redis 侧的异常只要被限定在有界时间内，数据一致性不依赖 Redis 恢复；拆事务虽更彻底，却改变“补投与事件同事务”的原子性，在没有实测证据前不值得承担。

**评审焦点**：KTD3（等待上限放在调用点而不是连接层，以及“超时即放弃整轮扫描”）、KTD6（故障注入的三种模式与“观测不等于断言”的边界）、KTD7（观测到缺陷后的有界修复判定）、对 001 的勘误与口径声明。

**验收方式**：Verification Contract 中的命令在隔离环境实际运行并留存输出：新增与既有单测、集成测试、API 验收、`crash-test` 回归、`fe:check`、Chromium 回归、Firefox 与 WebKit 各至少两次运行、Redis 三种故障各一轮、多 worker 副本对照组与 `kill -9` 组至少三轮。全量 lint 的上游基线失败是已知事实，验收口径是“限定范围 lint 为 0，且全量 lint 的错误文件集合不新增”。

**最大风险**：Redis 故障注入与多副本实验会暴露本计划未预见的问题；它们只在实测后才知道。每个暴露项必须进入 KTD7 的判定，不允许静默吞掉，也不允许在同一提交里无界扩张。

**权威层级**：本计划 Product Contract > 当前源码、测试与运行证据 > 前序计划 001 与历史报告 > 研究结论与模型知识。

**停止条件**：（1）bull 4.16.5 或 ioredis 在容器内读到的实际默认行为使 KTD3 的“调用点等待上限”无法让对账事务按期回滚；（2）故障注入暴露出会导致重复开通、越权或数据错误的缺陷（按 KTD7 升级为本计划内必修缺陷并停下修订计划）；（3）发现某项验证只能依靠真实云资源或公网发布。

**执行画像与收尾**：Deep，9 个单元，全部在隔离环境执行（colima profile `qiyegd`，经 `scripts/devenv.sh`）。破坏性实验（Redis 停机 / 挂起 / ACL、`kill -9` worker）只在该环境的容器内进行，并保证脚本退出前复位。允许在 `feat/resource-ticket-mvp` 分支本地提交；推送与开 PR 未授权。

**前序计划**：`docs/plans/2026-11-27-001-feat-resource-ticket-mvp-plan.md`（`status: completed`，一字不改）。本计划只承接它交付后的残留风险与未验证项；001 的需求、验收示例与单元编号在本计划中一律写作“计划 001 R14”之类的全称引用，不与本计划的 R-ID 混用。

---

## Product Contract

### Summary

对已完成的资源工单 MVP 做一轮加固与验证：关闭模拟云误入生产、对账器与入队在 Redis 卡顿时无界等待、重试时间基准不一致、审批页缺少元数据恢复入口与重试焦点丢失这几项缺陷，并实测 Redis 故障、多 worker 副本与 Firefox / WebKit 三项此前未验证的运行形态，把结果与对计划 001 的口径勘误写进文档。

### Problem Frame

MVP 交付报告与架构说明如实披露了一批残留风险。它们的价值不同：有的会让生产误配后果严重（模拟云开关），有的只在 Redis 卡顿时出现但机制成立（对账器在行锁内访问 Redis），有的是可访问性缺口，有的是从未被实测证明的能力边界（Redis 故障、多副本、跨浏览器）。如果不分辨，要么全做导致范围失控，要么全不做导致“已披露”变成“被遗忘”。本计划按调研证据分流：真实且改动有界的纳入，已被现有不变量与幂等键排除危害的只补文档，验证类用实验取得证据。

### Actors

- A1. 运维 / 部署者：配置环境变量、启动 api 与 worker，需要误配时进程直接拒绝启动。
- A2. 部门主管：使用审批队列页，需要在元数据失败时仍能审批并能在页内恢复。
- A3. 键盘与读屏用户：点击“重试 / 重新加载”后需要保持焦点位置与状态播报。
- A4. 评审者 / 计划所有者：需要区分已验证、已验证但有缺陷、未验证，并拿到对计划 001 的勘误口径。

### Requirements

**生产防护与时间基准**

- R1. 当 `NODE_ENV` 为 `production` 且 `MOCK_CLOUD_ENABLED` 打开时，api 与 worker 进程都必须拒绝启动，且不提供绕过开关；非生产环境行为不变。本 MVP 不支持生产运行：该规则只保证误配时进程直接拒绝启动，不代表存在可用的生产开通配置；接入真实云时再放开本条并实现新的 `CloudProvider`。保护只对精确的 `NODE_ENV=production`（去空白、不分大小写）生效，未设置或使用 `prod`、`staging` 等别名时不生效，属有意取舍。
- R2. 自动重试时间 `next_retry_at` 由数据库时间写入，使其与对账器使用的 `NOW(3)` 同一时钟；展示给用户的重试提示与事件详情与列值一致。

**Redis 卡顿下的有界行为**

- R3. 对账器在 Redis 调用卡住时，必须在有限时间内结束当前轮次行锁事务并释放行锁；一次扫描遇到 Redis 超时后停止本轮其余候选，由下一个周期重试，不得让对账长期停摆。
- R4. 审批与重试在事务提交后的入队，在 Redis 卡住时必须在有限时间内返回，沿用既有的“入队失败写 ENQUEUE_FAILED 事件、等待对账补投”路径。承诺范围仅限入队与对账补投这两处 Redis 调用本身有界：backend 的 `jwt-auth.guard.ts` 与 auth service 每个请求都会 `await` Redis，整库挂起（pause）时请求先卡在鉴权层、到不了被包装的入队调用，该鉴权层修复已延后（见 Scope Boundaries），不在本计划承诺内。

**前端恢复与可访问性**

- R5. 审批队列页在 `/meta` 加载失败时提供页内重试入口，空态文案不得把“加载失败”误报成“暂无待审批的申请”，且不阻断列表与审批操作。审批列表本身不依赖元数据，元数据只决定空态文案与当前用户是否为部门主管的判断，所以失败态空态文案定为“无法确认审批范围，请重新加载”，入口按钮旁附与“我的申请”页一致的 tooltip 或常驻说明。
- R6. 审批、我的申请、追踪三页的“重试 / 重新加载”在用户点击后：重试期间入口保持存在并显示加载态；结束后键盘焦点落到约定位置（成功到内容区的约定元素，失败回到重试入口）；结果对读屏用户有状态播报。三页统一规则：成功后焦点移到“目标 → 回退 → 不抛错”；成功后聚焦的大容器须有简短可读的 `aria-label`；`aria-live` 播报区常驻挂载在页面根节点、位于任何 `v-if` 之外。首次自动加载不得抢占焦点。

**未验证项的验证**

- R7. 在隔离环境对 Redis 做停机、挂起、脚本权限拒绝三种故障注入，记录入队失败路径、`/meta` 行为、对账补投、对账器持锁时长与进程是否异常退出，并断言最终每张工单恰好一台实例（按工单幂等键）。
- R8. 在两个 worker 副本并存时验证并发审批与 `kill -9` 其一后的最终一致：每张工单恰好一次有效开通、无重复成功尝试、租约释放、队列无残留。
- R9. 在 Firefox 与 WebKit 上运行与 Chromium 相同的浏览器 E2E，记录通过情况，失败项逐条归因；默认 `scripts/devenv.sh e2e` 仍只跑 Chromium。

**文档对齐与诚实记录**

- R10. 把计划 001 中需计划所有者修订的措辞（权限矩阵注脚、判定顺序、每轮自动尝试的计数口径、投递前清理已结束旧 job）以及工单接口限流阈值，写入本计划与架构说明；计划 001 不改。
- R11. 对本轮明确延后的风险（租约不续租、提交后入队前窗口、存活旧 job 的 attempts/backoff、审计只追加仅在应用层、主管双角色绑定、上游全量 lint 基线）在架构说明中写明结论、证据与重新评估的触发条件。
- R12. 所有新增实测结论写入新的加固测试报告，只记录实际观测，不虚构、不下性能或容量结论；观测值标明“单次观测”。

### Acceptance Examples

- AE1. Covers R1. 当 `NODE_ENV=production` 且 `MOCK_CLOUD_ENABLED=true`（令牌合法）时，api 与 worker 启动均失败并给出明确原因；`NODE_ENV=development` 与 `test` 下行为不变。
- AE2. Covers R2. 一次开通失败进入 `RETRY_WAIT` 后，库内 `next_retry_at` 减去写入时刻的 `NOW(3)` 约等于该次退避延迟，与应用进程时钟无关。
- AE3. Covers R3. 对账器的 Redis 调用永不返回时，一次对账在等待上限内结束，随后另一连接对同一执行轮次行 `SELECT ... FOR UPDATE NOWAIT` 立即成功；其余候选在该次扫描中不被处理，下一周期在 Redis 恢复后全部补投。
- AE4. Covers R4. 仅在鉴权已通过的窄窗口下成立（`acl` 模式或队列替身；整库 pause 时请求先被鉴权层阻塞，不适用本例）。Redis 调用卡住时，审批请求在等待上限加少量余量内返回成功，工单进入开通中且存在 ENQUEUE_FAILED 事件；对账器随后补投，最终开通一次。
- AE5. Covers R5. 注入 `/meta` 503 后打开审批队列页：重试入口可见，表格行与同意 / 驳回按钮仍存在，空态显示“无法确认审批范围，请重新加载”而不是“暂无待审批的申请”；恢复接口后点击入口，入口消失，且审批页唯一移焦目标（表格外层容器，`tabindex="-1"`、固定 `data-testid`）`toBeFocused`；仍失败时焦点回到 `meta-reload`。
- AE6. Covers R6. 在追踪页让重试入口获得焦点并点击：重试期间按钮仍在并带加载态；仍失败时焦点回到该按钮，成功时焦点落到内容区约定元素；状态播报区文本随之变化，且播报区在重试全过程中不被卸载。
- AE7. Covers R7. 三种故障各一轮后，每张工单最终已开通、对应模拟云实例数为 1、事件序列可解释、api 与 worker 容器重启计数无异常；输出的恢复时长标注“单次观测”。
- AE8. Covers R8. 两副本下并发审批 N 张工单并 `kill -9` 其中持有执行中尝试的副本后，N 张工单全部到终态、实例总数等于 N、每张工单成功尝试恰好 1 条、被打断的尝试标记为中断。
- AE9. Covers R9. Firefox 与 WebKit 的 E2E 结果（通过或逐条归因的失败）被记录，且 Chromium 回归不退化。

### Success Criteria

- 本轮纳入的每项缺陷有对应的自动化回归（单测、集成测试或 E2E），并在隔离环境实际运行通过。
- 三项验证各自留下可复现的命令、日期与实际输出，且报告明确列出仍未验证的部分。
- 文档中不再有与源码不符的口径；“已知限制”随实测更新，不夸大也不遗漏。

### Scope Boundaries

- 不接真实云资源，不发布公网，不做吞吐、容量或性能结论，不虚构完成状态。
- 不改上游（nest-admin / vue3-antdv-admin）原有文件；确需触碰时必须先在本计划列出并说明理由。
- 不修改计划 001 的任何内容。

#### Deferred for later

见 Planning Contract 的 `### Implementation Scope Boundaries`（延后项与理由集中在该处，避免两处维护）。

---

## Planning Contract

Product Contract 为本计划自行撰写（直接规划，无上游 brainstorm），其中的范围决策来自编排者的“默认纳入 / 默认延后”规则与六组只读调研；没有独立的产品负责人确认记录，见 Verification Contract 的确认状态。

### Key Technical Decisions

- KTD1. 模拟云生产禁开放在 `assertMockCloudConfig` 内，函数增加可注入的环境参数（默认读取 `process.env`），不提供任何覆盖开关。api 侧经 `mock-cloud.settings.ts` 已调用该断言，worker 侧在 `TicketWorkerModule.onModuleInit` 补一次调用。理由：开关打开而令牌合法时，仅有“默认关闭”一道防线；覆盖开关会重新制造同一缺口。含义：本 MVP 不支持生产运行，该断言只保证误配时进程直接拒绝启动，不代表存在可用的生产开通配置（worker 唯一的 `CloudProvider` 实现只调用模拟云），接入真实云时再放开 R1；保护只对精确的 `NODE_ENV=production`（去空白、不分大小写）生效，`prod`、`staging` 等别名或未设置不生效，属有意取舍。姿态：extend（已有断言所有者吸收新规则）。Governs R1。
- KTD2. `next_retry_at` 写入改用数据库表达式 `DATE_ADD(NOW(3), INTERVAL <delay> MICROSECOND)`，与同文件 claim 中的租约写法一致；延迟毫秒仍由 `backoffDelayMs(attemptsMade + 1, backoffMs)` 计算。取数口径：事件详情（如 RETRY_SCHEDULED）里的 `delayMs` 直接取该函数的计算值，`nextRetryAt` 取同一事务内回读的列值，保证与列值一致，失败路径多一次按主键读取；禁止用回读值减应用时钟去推导 `delayMs`。姿态：extend。Governs R2。
- KTD3. Redis 卡顿的有界性放在调用点，不改 bull / ioredis 连接选项：在 `ProvisionQueueService` 的 `enqueue` 与 `ensureRequeued` 外层加一个“等待上限”包装，超时抛出专用错误 `RedisOpTimeoutError`；对账器遇到该错误时回滚当前行事务并结束本次扫描（不再逐行各等一次），`runSafely` 记录后等待下一周期。等待上限由新环境变量 `RES_REDIS_OP_TIMEOUT_MS`（默认 3000，正整数）提供，并纳入时序不变量：拟定小于执行租约，待 U1 核实 MySQL `innodb_lock_wait_timeout` 后确认该约束；依据是持有租约的执行者写结果时更新同一行，可能被对账行锁短暂阻塞，等待上限应短于租约以免拖垮执行者的收尾写入（不是说 claim 会越过租约）。已接受的代价：竞速不会取消底层 Redis 命令，迟到成功的命令会让下一轮对账判为健康，由固定 jobId 与数据库权威保证无害。拒绝的替代：（a）给 bull 的 redis 选项整体加命令超时，会误伤阻塞型客户端；（b）拆成“事务内决策、事务外补投、再短事务写事件”，会改变补投与事件同事务的原子性并引入“已补投但事件未写”的新窗口，本轮延后（见 Scope Boundaries）。姿态：extend。Governs R3、R4。
- KTD4. 入队失败的处理语义不变：`ticket-command.service.ts` 的 `enqueueAfterCommit` 已捕获异常并写 ENQUEUE_FAILED（该事件写入走数据库，不依赖 Redis），因此 R4 只需让 `enqueue` 本身有界，不改命令服务的业务流程。Governs R4。
- KTD5. 前端恢复采用“薄组合”：保持 `useTicketMeta` 的数据语义，仅让 `loadMeta` 返回是否成功（`void` 改为 `boolean`，既有测试不受影响）；新增 `useMetaRecovery` 组合函数，封装“点击重试 → 保持入口 → 结束后按结果移焦 → 更新播报文案”。审批页采用与“我的申请”页一致的工具栏轻量入口，而不是追踪页的整页错误块，因为表格与审批操作不依赖元数据，整页遮罩会阻断可用的审批；追踪页与我的申请页在重试期间保留入口而不是立即卸载。审批列表不依赖元数据，元数据只决定空态文案与是否部门主管的判断，故失败态空态文案定为“无法确认审批范围，请重新加载”。移焦只发生在用户点击触发的重试之后，首次自动加载不移焦；三页统一为“目标 → 回退 → 不抛错”，`aria-live` 播报区常驻页面根节点、位于任何 `v-if` 之外。焦点真实行为以 Playwright 的 `toBeFocused` 为准，happy-dom 单测只覆盖纯逻辑。姿态：compose / thin-glue（胶水只负责时序与焦点，不持有元数据状态，状态仍归 `useTicketMeta`）。Governs R5、R6。
- KTD6. Redis 故障注入形态：`stop`（`docker compose stop/start redis`）、`pause`（`docker compose pause/unpause redis`，TCP 连接保持而命令不返回，最贴近“卡顿”）、`acl`（对 `default` 用户 `-@scripting`，使 bull 的 Lua 入队失败而鉴权所用的 GET 与 SCAN 正常，用于确定性触发 ENQUEUE_FAILED）。`acl` 是测试手段，不代表真实故障形态；其对 bull 的实际影响属执行期未知，首轮实测确认，不成立则降级为文档说明。鉴权守卫（`jwt-auth.guard.ts`）与 auth service 在每个请求里 `await` Redis（令牌黑名单与缓存，已读源码核实），所以整库故障（尤其 `pause`）下审批请求先卡在鉴权层、到不了被包装的入队调用，鉴权层修复已延后，因此 R4 与 AE4 只在鉴权已通过的窄窗口（`acl` 或队列替身）下成立；因此“入队失败由对账补投”的现有口径只覆盖“鉴权通过后到入队前 Redis 才不可用”的窄窗口，实测后必须如实写入限制，不得声称整库故障已覆盖。编排遵循“观测在先、断言在后”：HTTP 状态、`/meta` 耗时、持锁时长、恢复时长只记录不设阈值；断言只设“最终收敛、实例数为 1、故障已复位、进程无异常退出”。`pause` 轮把审批请求在鉴权层的实际耗时作为单次观测写入报告。脚本以 trap 保证退出前 unpause / start Redis、复位 ACL 与模拟云模式；ACL 复位要恢复到注入前读出的完整权限集合，而不是只撤销 `-@scripting`；故障注入脚本与写入报告的输出摘录不得包含 Redis 口令或令牌。姿态：compose（复用 `recovery-phases.ts` 的编排风格与 `test/support` 的 `ApiClient`、`mockCounts`、`openStackDb`、`openProvisionQueue`、`setMockMode`）。Governs R7。
- KTD7. 实验暴露缺陷的判定：同时满足以下条件才在本计划内做有界修复，否则只在加固报告的缺陷清单里记录并写明触发条件与建议归属：（1）会造成重复开通、越权或数据错误者无条件升级为必修，并触发停止条件 2；（2）其余缺陷，改动限于 `resource-ticket` 与 `mock-cloud` 模块、前端 `views/resource-ticket` 与 `api/resource-ticket`、`scripts/devenv.sh`、`e2e/`；（3）不需要迁移或新增持久状态；（4）可用自动化回归证明；（5）不改变既有 HTTP 响应形状（仅允许新增可选字段）；（6）不触碰上游文件。规模闸门：修复需要改动超过约 3 个生产文件，或引入新的持久化表面（新表、新依赖、新公共接口、改上游文件）者，只记录证据并立项延后，不在本计划内修。已预判属于“只记录”的：鉴权守卫对 Redis 的强依赖（上游文件）、对账器事务拆分（改变原子性）。Governs R7、R8、R9。
- KTD8. 多 worker 验证用独立编排函数，不复用单副本假设的 `worker_container` 与 `stop_worker_hard`：用 `docker compose ps -q worker` 取得副本 id 数组，按副本参数化停止与恢复；阶段逻辑放新文件 `backend/test/acceptance/multi-worker-phases.ts`。杀副本前必须确认被杀副本持有执行中尝试（按尝试里记录的 workerId 主机名前缀匹配容器主机名），否则本次实验作废重来；结束时保证恰好一个运行中的 worker 且所有 worker 容器的重启策略恢复为 `unless-stopped`。破坏性实验放在所有回归之后。姿态：compose。Governs R8。
- KTD9. 跨浏览器：`playwright.config.ts` 增加 firefox 与 webkit 两个 project；`scripts/devenv.sh e2e` 在参数里没有 `--project` 时追加 `--project=chromium`，保持默认门禁耗时与行为；新增 `e2e:cross` 依次串行运行三个 project，任一失败即失败，并为非 Chromium 项目使用独立截图目录，避免覆盖已入库的 Chromium 证据。事实：`docker-compose.yml` 中 `E2E_EVIDENCE_DIR` 默认指向 `/workspace/docs/validation/2026-11-27-e2e`，`e2e/support/ui.ts` 的截图文件名不含引擎名，所以直接运行 `--project=firefox` 或 `--project=webkit` 也会覆盖入库证据。做法：在 `scripts/devenv.sh` 的 `e2e_run` 中解析 `--project=<name>`（或 `--project <name>`），project 不是 chromium 且调用方未显式设置 `E2E_EVIDENCE_DIR` 时，自动设为未入库的 `/workspace/e2e/test-results/evidence-<project>`（`.gitignore` 已忽略 `e2e/test-results/`，已核实），`e2e:cross` 复用同一逻辑；`crash-test` 里的观察用例显式固定为 `--project=chromium`。三个引擎必须串行（用例共享模拟云模式等全局状态，`workers: 1` 不得放宽）。镜像是否确含 Firefox 与 WebKit 为执行期未知，首步核实；缺失时的处理见 U7。Governs R9。
- KTD10. 文档策略：计划 001 一字不改；勘误与口径声明落在本计划（见下节）与架构说明；延后项的结论、证据与再评估触发条件写进架构说明已有的“已知限制”一节；实测结论写进新的加固测试报告，对旧报告只在其“盲区与已知限制”一节追加指向新报告的一句话。Governs R10–R12。

### 对计划 001 的勘误与口径声明

以下条目是计划所有者待修订的措辞。计划 001 保持不变；后继实现与测试以此处为准，证据来自当前源码与已有测试。行号取自提交 607105f，仅作定位，不作依据。

| 编号 | 计划 001 原文位置与措辞 | 应有表述 | 源码与测试证据 |
| --- | --- | --- | --- |
| E1 | 权限矩阵注脚：“可见但不可操作即 2004/2005” | 可见但无该操作的身份资格返回 2004（审批本人返回 2005）；身份具备但工单状态不允许返回 2002；重试且轮次已达上限返回 2006 | `backend/src/modules/resource-ticket/domain/allowed-actions.ts` 的 `evaluateAction` 判定顺序；`allowed-actions.spec.ts` 逐条覆盖 |
| E2 | KTD4 与 U5 步骤 1 把 2004/2005 写在条件更新前，把 2002/2006/2003 写在“影响 0 行后”区分 | 命令入口判定顺序为 2001（范围外）→ 2004/2005（身份）→ 2002（状态）→ 2006（轮次上限）→ 条件更新；条件更新影响 0 行（并发落空）后再按 2001 → 2002 → 2006 → 2003 解释 | `services/ticket-command.service.ts` 的 `assertAllowed` 与 `explainConflict`；架构说明第 6 节已是该口径 |
| E3 | R14 “每个执行轮次自动尝试最多 3 次” | 每轮最多 3 次失败尝试（FAILED）；中断（INTERRUPTED，含租约已过期仍为 RUNNING 的尝试）不计入失败次数，但累计 3 次即停止自动补投，轮次与工单置失败，原因 `WORKER_INTERRUPTED_REPEATEDLY`；对账补投时 bull job 的 attempts 取剩余次数，`attemptsMade` 从 0 重新计，以数据库 `failed_attempts` 为权威，因此一轮的尝试记录行数不保证不超过 3 | `domain/retry-policy.ts` 的 `remainingAutoAttempts`；`worker/provision-executor.service.ts` 的最后一次判定；`worker/provision-reconciler.service.ts` 的中断计数 |
| E4 | KTD6、KTD9、U7 只写对账补投前清理已结束的旧 job | 首次投递（命令事务提交后的 `enqueue`）也要清理：同 jobId 的旧 job 若已 completed / failed（执行轮次 id 被复用而 Redis 保留历史 job），先移除并告警再投递；仍在等待 / 执行 / 延迟中的保持原样靠 jobId 去重；`removeOnComplete` 200 与 `removeOnFail` 500 使已结束 job 长期占用 jobId，所以固定 jobId 去重不是唯一防线 | `queue/provision-queue.service.ts` 的 `enqueue` 与 `ensureRequeued`；测试报告第 4 节与提交 a16074a、6c484dc |
| E5 | KTD14 与 U5 步骤 5 只写“工单控制器另用 `@Throttle` 放宽”与缺省 20/60000 | 工单接口限流为 `max(300, THROTTLE_LIMIT)` 次 / 60 秒（按 IP，含前端轮询）；模拟云接口跳过限流；其余沿用全局阈值（缺省 20 次 / 60 秒，隔离环境设为 600） | `ticket.controller.ts` 的 `ticketThrottleLimit`；`mock-cloud.controller.ts` 的 `@SkipThrottle`；`shared.module.ts` 与 `devenv/bootstrap.sh` |

### Assumptions

- 编排者给出的“默认纳入 / 默认延后”规则与六组调研结论被视为本计划 WHAT 的来源；没有独立产品负责人确认。若有人推翻某项纳入或延后，影响见各 KTD 与 Scope Boundaries，不影响其余单元。
- `docker-compose.yml` 中 api 与 worker 的 `NODE_ENV` 均为 `development`（已读取确认），因此生产禁开不会误伤隔离环境；`devenv/bootstrap.sh` 与 `.env` 文件未设置 `NODE_ENV`。失效条件：执行期发现任何环境文件把 `NODE_ENV` 设为 `production`。
- api、worker、MySQL、Redis 同在 colima profile `qiyegd` 的 compose 网络内；`test:int` 使用的 Redis 库与运行栈是否同实例未核实，因此故障注入与 `test:int`、`acceptance`、`crash-test` 一律串行，不并行。
- 全量 lint 基线：后端 17 个错误位于 12 个未改动的上游文件，前端 62 个错误与 26 个警告位于未改动的上游文件（见 `docs/validation/2026-11-27-resource-ticket-mvp-test-report.md` 第 7 节）；前端的具体文件清单报告中只列了示例，U1 在改动前于 HEAD 固化完整清单。

### Interface Contracts

| 接口 / 模式 | 消费者 | 规范产物 | 契约摘要 | 兼容性 | 验证 |
| --- | --- | --- | --- | --- | --- |
| 环境变量 `RES_REDIS_OP_TIMEOUT_MS` / evolution | api、worker 进程；运维；README 环境变量表 | `backend/src/modules/resource-ticket/resource-ticket.config.ts`，owner U3 | 正整数毫秒，默认 3000；非正整数启动即抛错；拟定小于 `RES_PROVISION_LEASE_MS`（待 U1 核实锁等待超时后确认） | 新增且有默认值，向后兼容 | `resource-ticket.config.spec.ts`（U3 新增） |
| `assertMockCloudConfig(cfg, env?)` / evolution | `mock-cloud.settings.ts`、`ticket-worker.module.ts` | 同上，owner U4（依赖 U3 先行修改同一文件） | 开关打开且 `NODE_ENV=production` 抛错；第二参数仅用于测试注入 | 既有调用点不传参数，行为在非生产下不变 | 同上配置单测 |
| `scripts/devenv.sh` 子命令 `redis-fault-test [stop｜pause｜acl｜all]`、`multi-worker-test`、`e2e:cross` / greenfield；`e2e` 默认追加 `--project=chromium` / evolution | 开发者、README、测试报告 | `scripts/devenv.sh`，owners U2、U8、U7 | 见各单元；`usage()` 同步列出；`e2e` 显式传入 `--project` 时原样透传，非 chromium 且未设 `E2E_EVIDENCE_DIR` 时自动改用 `/workspace/e2e/test-results/evidence-<project>` | `e2e` 无 `--project` 时与改动前等价（仅有 chromium 一个 project） | `scripts/devenv.sh exec "bash -n scripts/devenv.sh"`、`scripts/devenv.sh help`、各子命令实际运行 |
| `useTicketMeta().loadMeta` 返回值 / evolution | 追踪、我的申请、审批三页及 `frontend/tests/resource-ticket-meta.test.ts` | `frontend/src/views/resource-ticket/components/useTicketMeta.ts`，owner U6 | `Promise<void>` 改为 `Promise<boolean>`（成功为 true） | 调用方忽略返回值即兼容 | `fe:check` 内的类型检查与既有 vitest |
| `GET /api/res/tickets/meta` 响应 / 无变更 | 前端三页 | `ticket.controller.ts` | 本计划不改形状；仅当 KTD7 判定需要时才允许新增可选字段 | 若新增则为向后兼容的可选字段 | 集成与 E2E |

### High-Level Technical Design

#### 对账器在 Redis 卡顿下的有界流程

```mermaid
flowchart TB
  A[每个对账周期] --> B{上一次扫描仍在运行}
  B -->|是| Z[跳过本周期]
  B -->|否| C[读取候选轮次]
  C --> D[取下一条候选并开启事务锁行]
  D --> E{行锁内复核仍需处理}
  E -->|否| D
  E -->|是| F[带等待上限调用补投]
  F -->|正常返回| G[更新轮次并写事件然后提交]
  G --> D
  F -->|超过等待上限| H[回滚事务并释放行锁]
  H --> I[记录超时并结束本次扫描]
  I --> J[下一周期重试]
```

#### 故障注入实验的编排

```mermaid
sequenceDiagram
  participant H as 宿主脚本
  participant D as dev 容器内阶段脚本
  participant R as Redis 容器
  participant S as api 与 worker
  H->>D: 准备 员工提交工单并记录基线
  H->>R: 注入故障 stop 或 pause 或 acl
  H->>D: 故障期内 主管审批与 meta 计时与持锁采样
  D->>S: 请求 单次观测 不设阈值
  H->>R: 恢复故障并记录恢复时刻
  H->>D: 等待收敛并断言实例数为 1
  D-->>H: 观测值与断言结果
  H->>R: trap 再次确保复位并复位模拟云模式
```

### Implementation Scope Boundaries

**纳入的范围与来源**：C1、C2、C3、C5、C6，以及 C12 的三项验证（Redis 故障注入、多 worker 副本、Firefox 与 WebKit）及其暴露问题的有界修复，C13 与 C10 的文档对齐。C 编号来自计划所有者的原始候选清单，映射如下：

| 编号 | 内容 | 本计划处理 |
| --- | --- | --- |
| C1 | 模拟云开关未禁止在生产环境打开 | 纳入：R1、U4（KTD1） |
| C2 | 审批队列页元数据（`/meta`）加载失败时无重试入口 | 纳入：R5、U6 |
| C3 | 追踪页与“我的申请”页点重试时错误块卸载、键盘焦点丢失 | 纳入：R6、U6 |
| C4 | 执行租约（默认 7 秒）不续租 | 延后：见下方“执行租约不续租（C4）” |
| C5 | `next_retry_at` 由 worker 按应用时间写入、对账器用数据库 `NOW(3)` 比较 | 纳入：R2、U5（KTD2） |
| C6 | 对账器在持有轮次行锁的事务内访问 Redis | 纳入：R3、R4、U3（U2 先做修复前观测，KTD3） |
| C7 | 审批 / 重试事务提交后、入队前的非原子窗口 | 延后：见下方“提交后、入队前的非原子窗口（C7）”；U2 实测佐证，U9 写文档 |
| C8 | 同 jobId 存活旧 job 的 attempts / backoff 选项沿用旧值 | 延后：见下方“存活旧 job 保留原 attempts / backoff（C8）”；U9 补文档 |
| C9 | 审计事件只追加约束只在应用层 | 延后：见下方“审计事件只追加仅在应用层（C9）” |
| C10 | 计划 001 没有写明限流阈值 | 纳入（仅文档）：R10、U9，勘误 E5 |
| C11 | 主管能力依赖“员工 + 部门主管”双角色绑定 | 延后：见下方“主管双角色绑定（C11）” |
| C12 | 未验证 Redis 故障注入、多 worker 副本、非 Chromium 浏览器 | 纳入：R7–R9，U2、U8、U7 |
| C13 | 计划 001 需修订的措辞（权限矩阵注脚、R14 计数口径、KTD6 / KTD9 / U7 未写投递前清理已结束旧 job） | 纳入（仅文档）：R10、U9，勘误 E1–E4 |
| C14 | 前后端全量 lint 因未改动的上游文件失败 | 延后：见下方“全量 lint 的上游基线失败（C14）”，验收口径见 Definition of Done |

**延后项与理由（Deferred to Follow-Up Work）**

- 执行租约不续租（C4）。证据：`timingViolations` 在 api 与 worker 启动时强制“调用超时 < 租约 < lockDuration/2”（默认 5000 < 7000 < 7500）；开通调用的幂等键是 `ticket-<id>`，模拟云对该键有唯一索引，租约过期后两个执行者并发调用也只会产生一台实例，较晚者的结果写入因租约令牌不匹配被整笔放弃（`provision-executor.service.ts`、`mock-cloud.service.ts`）。残留代价只是恢复变慢。动作：U9 在架构说明补充“对接真实云时必须要求厂商支持幂等键，否则先实现续租或围栏令牌”。触发条件：接入真实云或出现重复开通证据。未核实：axios `timeout` 在 Node 适配器下是否覆盖整体耗时（需在容器内读源码），但不影响“不会重复开通”的结论。
- 提交后、入队前的非原子窗口（C7）。证据：属有意设计（计划 001 KTD9），由对账器补投覆盖，上界约为最小年龄 20 秒加对账间隔 15 秒（由默认参数推算，未实测）。动作：U2 的 `acl` 与“故障在入队瞬间”场景实测佐证，U9 在文档写明上界与“至少一个 worker 的对账器在线”的前提。触发条件：实测出现长于推算上界的补投延迟。
- 存活旧 job 保留原 attempts / backoff（C8）。证据：数据库 `res_ticket_execution.max_attempts` 才是自动尝试上限的权威，bull 多重试一次时 claim 因轮次已 FAILED 返回空而跳过，不调用开通接口；`provision-queue.int-spec.ts` 已固化“存活 job 保持原样”。动作：U9 补一句文档。触发条件：出现因该偏差导致的重复调用证据。
- 审计事件只追加仅在应用层（C9）。证据：`ticket-event.service.ts` 只有 `append`，源码中未发现更新或删除事件的路径；数据库层强制需要触发器或账号权限分离，前者需迁移，后者与当前 compose 使用同一高权限账号的现状冲突。本轮未做专项调研。触发条件：出现合规要求或引入第二个写入方。
- 主管“员工 + 部门主管”双角色绑定（C11）。证据：这是计划 001 的设计选择，首次代码评审已核实并记录；只绑 `res_manager` 的账号没有提交与重试权限属已知限制。触发条件：角色模型调整。
- 前后端全量 lint 的上游基线失败（C14）。上游文件不得改动。动作：以“限定范围 lint 为 0 且全量 lint 错误文件集合不新增”作验收口径（见 Definition of Done）。
- 对账器事务拆分（把 Redis I/O 移出行锁）。触发条件：U3 完成后的复测仍显示持锁时长超出等待上限的合理余量。
- 鉴权守卫（`backend/src/modules/auth/guards/jwt-auth.guard.ts`，上游文件）对 Redis 的强依赖与 `/meta` 的 Redis 降级。触发条件：U2 实测证明 `/meta` 在鉴权通过的情况下仍会挂起或报 500，且满足 KTD7 的有界修复条件。
- 移动端视口、真实 Safari 设备、多 worker 之外的吞吐与容量结论。

**考虑后不建设**（附证据与重新考虑的条件）

- 事务性 outbox 或事务内入队：窗口有界且自愈，加入新持久状态与新对账语义得不偿失；若实测补投延迟不可接受再议。
- 租约续租：见上，幂等键已排除重复开通；真实云接入时再议。
- 为 bull 的 redis 选项整体加 `commandTimeout`：会误伤 `BRPOPLPUSH` 等阻塞型客户端；若要做连接层兜底，只能通过 bull 的 `createClient` 对普通客户端设置，且需先在容器内核实 bull 对各类客户端的默认选项，目前没有证据显示调用点上限不够。
- 为 `GET /meta` 加降级字段：在 U2 实测之前没有证据表明鉴权通过后它会独立失败。

### Evidence & Limitations

- 直接读取并核对（提交 607105f，工作区干净）：`backend/src/modules/resource-ticket/resource-ticket.config.ts`、`queue/provision-queue.service.ts`、`worker/provision-reconciler.service.ts`、`worker/provision-executor.service.ts`（claim 与 `recordFailure`）、`worker/ticket-worker.module.ts`、`services/ticket-command.service.ts`（`enqueueAfterCommit`）、`services/worker-status.service.ts`、`ticket.controller.ts`（`/meta`）、`domain/retry-policy.ts`、`backend/test/support/mock-mode.ts`、`backend/test/acceptance/recovery-phases.ts`（阶段名）、`scripts/devenv.sh`、`docker-compose.yml`、前端三个页面与 `useTicketMeta.ts`、`frontend/tests/resource-ticket-meta.test.ts`、`e2e/playwright.config.ts`、`e2e/tests/ticket-flow.spec.ts` 的元数据失败用例、架构说明第 15 节、测试报告第 7、9、10 节。
- 来自六组调研（顾问性，未逐项重读）：鉴权守卫每个请求读 Redis 的行号、`allowed-actions.ts` 与 `ticket-state-machine.ts` 的细节、`mock-cloud.service.ts` 的幂等实现、前端 `useTicketActions` 的权限判断。这些结论只用于范围分流，执行单元的依据须在动手时重新读取。
- 无法在本阶段核实（宿主机无 `backend/node_modules`，规划阶段不运行容器命令）：bull 4.16.5 与 ioredis 对各客户端的默认重试、离线队列与超时行为；axios 的 `timeout` 语义；Playwright 官方镜像是否内置 Firefox 与 WebKit；MySQL `innodb_lock_wait_timeout` 的实际值；`ACTIVE_EXECUTION_STATUSES` 的精确成员；`test:int` 与运行栈是否共用 Redis 实例。上述均为执行期未知，已在对应单元登记。
- 外部研究：未进行（均为内部可核实问题）。

### System-Wide Impact

- 后端服务：`resource-ticket` 配置、队列服务、对账器、执行器；`mock-cloud` 只受启动断言影响（in-scope）。
- 前端：三个页面与一个组合函数（in-scope）。
- API / 事件契约：`/meta` 响应不变；事件详情中的 `nextRetryAt` 数值来源改为数据库读回，字段不变（in-scope）。
- 数据：无迁移，无新增表或列；`next_retry_at` 的写入来源变化（in-scope）。
- 运维 / 发布：新环境变量、生产启动断言、`scripts/devenv.sh` 子命令（in-scope）；compose 与镜像不改。
- 验证 / 测试：新增单测、集成测试、E2E 用例与三个编排脚本；全部串行运行（in-scope）。
- Agent / 工具面：无。out-of-scope: 本功能没有 agent 入口。
- 上游文件：不触碰（out-of-scope: 计划 001 约束）。

### Risks & Dependencies

| 风险 | 缓解 |
| --- | --- |
| 故障注入留下 Redis 暂停、ACL 被改或模拟云模式非 success 的残留状态，污染后续验证 | 每个脚本用 trap 复位；脚本被强杀时的手动恢复命令写入 `usage()`（需带 `DOCKER_CONTEXT=colima-qiyegd`）；每次实验后用 `scripts/devenv.sh ps` 与阶段 `reset-mode` 确认 |
| 修改 Redis ACL 影响同一实例上的其他数据面 | 只在专属 profile 的 Redis 容器内做、结束即复位，并与 `test:int` 等串行 |
| `pause` 下审批请求在客户端超时后仍可能在服务端稍后生效，状态出现歧义 | 恢复后以数据库为准：工单要么仍待审批（再审批一次），要么已审批并最终收敛；两种路径都断言最终实例数为 1 |
| 竞速超时不取消底层命令，迟到命令可能在事务回滚后才成功 | KTD3 已接受并由测试覆盖（迟到成功后下一轮判为健康，不重复补投） |
| 多副本实验的 kill 时机随机，可能杀到空闲副本使验证变弱 | KTD8：杀前确认被杀副本持有执行中尝试，否则作废重来；至少三轮 |
| 三个浏览器串行使 E2E 总耗时约为现在的三倍（估计值，未实测） | 默认只跑 Chromium；`e2e:cross` 显式运行 |
| 并发提交触发限流（工单接口 `max(300, THROTTLE_LIMIT)` 次 / 60 秒，隔离环境 `THROTTLE_LIMIT=600`） | 控制并发规模与账号数，限流配置先读后用 |
| 实验暴露需要大改的缺陷 | KTD7 判定；超出范围只记录 |

### Open Questions

无阻塞问题。以下为延后到执行期的措辞与细节（不阻塞就绪）：审批页失败态空态文案已定为“无法确认审批范围，请重新加载”，仅允许在不改变语义的前提下微调字面；播报区的视觉隐藏实现沿用仓库已有的样式约定（执行期查找，没有则用最小内联样式）。

### Sequencing

```mermaid
flowchart TB
  U1[U1 基线与前置核实] --> U2[U2 故障注入脚本与修复前观测]
  U1 --> U5[U5 重试时间基准]
  U1 --> U6[U6 元数据恢复与焦点]
  U2 --> U3[U3 Redis 操作有界等待]
  U1 --> U4[U4 模拟云生产禁开]
  U3 --> U4
  U6 --> U7[U7 跨浏览器 E2E]
  U3 --> U8[U8 多 worker 副本验证]
  U5 --> U8
  U4 --> U8
  U7 --> U9[U9 文档勘误与加固报告]
  U8 --> U9
```

破坏性实验（U2 的观测轮、U3 的复测、U8）彼此串行，并且都不与 `test:int`、`acceptance`、`crash-test` 并行。

---

## Implementation Units

### U1. 基线与前置核实

**Goal**：在任何改动之前，把后续对比所需的基线与执行期未知项落成记录，并建立新的加固测试报告骨架。

**Requirements**：R12；支撑 R3、R7–R9 的前置事实。

**Dependencies**：无。

**Files**：
- 新增 `docs/validation/2026-11-27-resource-ticket-hardening-test-report.md`（骨架与基线章节；此后各单元追加自己的实测章节）。

**Approach**：
- 在 HEAD 607105f 上，经 `scripts/devenv.sh exec` 运行后端与前端全量 lint，把“错误所在文件集合”与错误 / 警告数量写入报告，作为 C14（全量 lint 上游基线失败，见 Scope Boundaries 映射表）的比较基线；与旧报告第 7 节核对后端 12 个文件与 17 个错误，补全前端文件清单。
- 在容器内核实执行期未知项并记录：bull 4.16.5 `lib/queue.js` 与 ioredis 对各类客户端的默认选项（命令超时、离线队列、`maxRetriesPerRequest`）；axios `timeout` 的 Node 适配器语义；MySQL `innodb_lock_wait_timeout`；`ACTIVE_EXECUTION_STATUSES` 成员；`test:int` 使用的 Redis 库与运行栈是否同实例；e2e 容器内 `/ms-playwright` 是否含 Firefox 与 WebKit；`devenv` 环境文件中的 `NODE_ENV`。
- 登记“实际运行的提交号”写法，供后续证据 source-bound。

**Test scenarios**：Test expectation: none -- 只读核实与文档骨架，无行为变化。

**Verification**：报告骨架存在；基线清单与旧报告第 7 节一致或差异已说明；每个执行期未知项有结论或标明“仍未知及原因”。

### U2. Redis 故障注入脚本与修复前观测

**Goal**：交付 `redis-fault-test` 子命令与阶段脚本，并在 U3 修改任何代码之前，于 HEAD 行为上完成 `stop`、`pause`、`acl` 三种故障各一轮的观测，作为 C6（对账器在行锁内访问 Redis，见 Scope Boundaries 映射表）修复必要性与修复效果的对照基线。

**Requirements**：R7；为 R3、R4 提供证据。

**Dependencies**：U1。

**Files**：
- 新增 `backend/test/acceptance/redis-fault-phases.ts`
- 修改 `scripts/devenv.sh`（新增函数 `redis_fault_test`、子命令 `redis-fault-test [stop|pause|acl|all]`、`usage()` 条目，以及脚本被强杀后的手动恢复提示）
- 修改 `README.md`（子命令列表）
- 修改 `docs/validation/2026-11-27-resource-ticket-hardening-test-report.md`（追加修复前观测章节）

**Approach**：
- 技术形态见 KTD6。阶段脚本在 dev 容器内按阶段运行，复用 `ApiClient`、`waitForTicket`、`setMockMode`、`mockCounts`、`openStackDb`、`openProvisionQueue`；宿主脚本只做 Redis 容器的停止 / 启动 / 暂停 / 恢复与 ACL 变更、计时、容器 `RestartCount` 读取，故障命令的 `DOCKER_CONTEXT` 由脚本已有的导出保证。
- 每轮步骤：准备（api 与 worker 在线、模拟云 success、员工在 Redis 正常时提交工单，令牌已缓存）→ 注入故障 → 故障期内主管审批并计时、对 `/meta` 计时（客户端超时 15 秒以覆盖前端 10 秒口径）、另开 MySQL 连接采样 `information_schema.innodb_trx` 与 `performance_schema.data_locks`（可用性执行期确认）观察对账事务是否长时间持有执行轮次行锁 → 恢复故障并记录恢复时刻 → 等待收敛（上限约 90 秒）→ 断言。
- 重试路径：用 `fail` 模式制造开通失败工单，在故障下触发重试，同样断言恢复后最终一台实例。
- 断言只包括：最终已开通、模拟云实例数为 1、事件序列可解释（含可能出现的 ENQUEUE_FAILED 与 EXECUTION_REQUEUED）、api 与 worker 的重启计数无异常、故障已复位、模拟云模式已复位。其余（HTTP 状态、`/meta` 状态与耗时、持锁时长、恢复到 `/meta` 在线与到工单开通的时长）一律以带前缀的观测行输出，并注明“单次观测，不作性能结论”。
- `pause` 下审批可能在恢复后才生效：恢复后若工单仍待审批则再审批一次并记录，两种路径都断言收敛。整库挂起时请求先卡在鉴权层（`jwt-auth.guard.ts` 每个请求 `await` Redis），因此 `pause` 轮把审批请求在鉴权层的实际耗时作为单次观测写入报告。
- 安全：故障注入脚本与写入报告的输出摘录不得包含 Redis 口令或令牌（摘录前过滤 `AUTH`、`requirepass`、`ACL GETUSER` 的口令哈希与 `Authorization` 头）；ACL 复位要恢复到注入前读出的完整权限集合（注入前保存 `ACL GETUSER default` 的规则并原样还原），而不是只撤销 `-@scripting`。
- 实测不符预期的行为，本单元只记录并按 KTD7 分流，不在本单元大改行为。

**Execution note**：先手工在隔离环境跑一轮并记录实际行为，再把稳定断言固化进脚本；`acl` 对 bull 的影响为推测，首轮确认，不成立则降级为文档说明并在报告写明。

**Patterns to follow**：`scripts/devenv.sh` 的 `crash_test`（宿主编排 + 容器内阶段脚本 + 单次观测输出）与 `backend/test/acceptance/recovery-phases.ts`。

**Test scenarios**：
- stop：Redis 停机期间主管审批——记录请求结果（预期可能在鉴权层失败，实测为准）；Redis 启动后工单收敛，实例数为 1。
- pause：Redis 挂起期间审批与 `/meta` 均计时；采样期内记录对账事务是否持有行锁及时长；恢复后收敛，实例数为 1，且 pause 前后 worker 与 api 的重启计数不变。
- acl：撤销脚本权限后审批返回成功（鉴权通过）、工单进入开通中、存在 ENQUEUE_FAILED 事件且队列中无该 job；复位 ACL 后对账器补投，最终开通一次。
- 重试路径：`fail` 模式失败后在 `acl` 故障下触发重试，复位后最终一台实例。
- 复位保障：脚本中途失败或被信号中断后，Redis 不处于暂停或停止状态，ACL 与模拟云模式均已复位；复位后的 `default` 用户权限集合与注入前读出的完全一致。

**执行期未知**：bull / ioredis 在停机与挂起下命令是排队、报错还是无限挂起；`/meta` 在各故障下的表现；对账器实际持锁时长；worker 因行锁等待是否触发 MySQL 锁等待超时；`performance_schema` 是否可用于采样；`-@scripting` 对 bull 的 `queue.add` 的实际效果。

**Verification**：`scripts/devenv.sh redis-fault-test all` 在 HEAD 上完整运行并输出观测行与断言结果；加固报告新增“修复前观测”章节，含日期、命令、提交号与原样输出摘录；未验证部分（多副本、非 Chromium）按原状标注。

### U3. Redis 操作有界等待

**Goal**：让对账器与入队在 Redis 卡住时于等待上限内放弃，释放行锁并让请求返回，按 KTD3 实现并回归。

**Requirements**：R3、R4（AE3、AE4）。

**Dependencies**：U2（依据修复前观测确认必要性与参数）。

**Files**：
- 修改 `backend/src/modules/resource-ticket/resource-ticket.config.ts`（新增 `redisOpTimeoutMs`、环境变量 `RES_REDIS_OP_TIMEOUT_MS`、时序不变量）
- 新增 `backend/src/modules/resource-ticket/queue/redis-timeout.ts`（等待上限包装与 `RedisOpTimeoutError`）
- 新增 `backend/src/modules/resource-ticket/queue/redis-timeout.spec.ts`
- 新增 `backend/src/modules/resource-ticket/resource-ticket.config.spec.ts`（与 U4 共用；U4 在其后串行扩展同一文件。若本单元按降级路径未创建该规格文件，则由 U4 新建）
- 修改 `backend/src/modules/resource-ticket/queue/provision-queue.service.ts`
- 修改 `backend/src/modules/resource-ticket/worker/provision-reconciler.service.ts`
- 视执行期结论修改 `backend/src/modules/resource-ticket/services/ticket-command.service.ts`（仅当入队路径需要调整，业务流程不变）
- 修改 `backend/test/integration/provision-reconciler.int-spec.ts`、`backend/test/integration/provision-queue.int-spec.ts`、`backend/test/integration/ticket-command.int-spec.ts`
- 修改 `README.md`（环境变量表）、`docs/validation/2026-11-27-resource-ticket-hardening-test-report.md`（修复后复测章节）

**Approach**：
- 包装函数以竞速加定时器清理实现，超时抛 `RedisOpTimeoutError`，并对被放弃的原 promise 挂空拒绝处理器，避免未处理的拒绝；`enqueue` 与 `ensureRequeued` 各自整体包装（含内部多次往返）。
- 对账器在 `reconcile()` 循环中遇到 `RedisOpTimeoutError` 时，结束本次扫描并在报告里标明提前结束与原因；行事务因异常回滚，既有 `runSafely` 的错误日志保持可读。其他错误的处理方式不变。
- 时序不变量：拟定 `redisOpTimeoutMs < leaseMs`，依据是持有租约的执行者写结果时更新同一行，可能被对账行锁短暂阻塞；待 U1 核实 `innodb_lock_wait_timeout` 后确认该约束（同时核实等待上限小于它），并在报告记录。
- 若 U2 观测显示三种故障下对账事务的最长持锁时长都小于默认等待上限（即该上限不构成任何新的约束），则不做代码改动，把本单元改为“文档说明 + 保留新增测试作为回归”，并在报告写明依据。

**Technical design（方向性）**：见 High-Level Technical Design 的对账流程图；包装层只负责计时与错误类型，不持有队列状态。

**Patterns to follow**：`resource-ticket.config.ts` 的 `intEnv` 与 `timingViolations`；`provision-reconciler.int-spec.ts` 现有以 `DATE_SUB(NOW(3), …)` 构造夹具的写法。

**Test scenarios**：
- 单测：包装在上限内返回值时原样返回并清理定时器；永不返回时在上限后抛 `RedisOpTimeoutError`；原 promise 迟到拒绝不产生未处理拒绝。
- 单测（配置）：`RES_REDIS_OP_TIMEOUT_MS` 缺省为 3000；非正整数启动即抛错；不小于租约时 `timingViolations` 报告违例。
- 集成：Covers AE3. 用 `ensureRequeued` 永不返回的队列替身，对账在等待上限内结束，随后另一连接对同一执行轮次行 `SELECT ... FOR UPDATE NOWAIT` 立即成功；该行状态、`job_id` 与事件均未改变。
- 集成：三条候选、首条超时，其余两条在该次扫描中未被访问；队列替身恢复后的下一次扫描全部处理。
- 集成：补投命令在超时后才迟到成功（真实队列加延迟包装），下一次对账判为健康，不重复写 EXECUTION_REQUEUED，队列中恰好一个该 jobId 的 job。已知且可接受的审计空缺：补投超时回滚后，被放弃的补投命令若迟到成功，库内不会有 EXECUTION_REQUEUED 事件，`job_id` 与 `updated_at` 也不刷新；幂等键保证不重复开通，本用例断言处注明这一点。
- 集成：Covers AE4（鉴权已通过的窄窗口，用队列替身而非整库挂起）. `enqueue` 卡住时审批返回成功且在上限加余量内，事件含 ENQUEUE_FAILED，工单状态为开通中；回拨 `updated_at` 后对账补投成功。
- 回归：`provision-reconciler.int-spec.ts` 与 `provision-queue.int-spec.ts` 既有用例（含存活 job 保持原样、已结束旧 job 被清理）全部通过。

**执行期未知**：bull 各客户端默认选项是否已使超时前就报错（决定是否降级为文档说明）；等待上限与 MySQL 锁等待超时的关系；`reconcile()` 报告结构的最小改动方式（不得破坏既有调用方）。

**Verification**：`scripts/devenv.sh build`、`test`、`test:int`、`acceptance`、`crash-test` 全部通过；用 U2 的脚本复测 `pause` 与 `stop`，持锁时长的观测值落在“等待上限加少量余量”内并写入报告；若复测仍超出，按 KTD7 与 Scope Boundaries 的触发条件记录，不在本单元拆事务。

### U4. 模拟云生产环境禁开

**Goal**：开关打开且运行在生产环境时，api 与 worker 都拒绝启动，按 KTD1 实现。

**Requirements**：R1（AE1）。

**Dependencies**：U1、U3（U3 与本单元都修改 `resource-ticket.config.ts` 与其规格文件，串行执行）。

**Files**：
- 修改 `backend/src/modules/resource-ticket/resource-ticket.config.ts`（`assertMockCloudConfig` 定义于此；`mock-cloud/mock-cloud.settings.ts` 只调用它，无需改动）
- 修改 `backend/src/modules/resource-ticket/worker/ticket-worker.module.ts`
- 修改 `backend/src/modules/resource-ticket/resource-ticket.config.spec.ts`（U3 新增，本单元扩展；若 U3 按降级路径未创建，则本单元新建）
- 修改 `README.md`（`MOCK_CLOUD_ENABLED` 行，可引用 `seed:demo` 仅在开发与测试环境执行的先例）
- 修改 `docs/architecture/resource-ticket-architecture.md`（运行拓扑、接口清单、已知限制中对应表述）

**Approach**：
- `assertMockCloudConfig` 在令牌校验之外，当开关打开且 `NODE_ENV` 去空白并转小写后等于 `production` 时抛错，信息说明原因与处理方式；不提供覆盖变量。含义：本 MVP 不支持生产运行，这是误配时的拒绝启动保护，并非存在可用的生产开通配置（worker 唯一的 `CloudProvider` 实现只调用模拟云）；保护只对精确的 `NODE_ENV=production` 取值生效，未设置或使用 `prod`、`staging` 等别名时不生效，属有意取舍，README 与架构说明如实写明。
- worker 在 `onModuleInit` 增补同一断言。执行期先确认 worker 的环境与 api 共用 `runtime-env`，开启开关时同样带有合法令牌，否则回退为只在 api 侧断言并在报告说明。

**Patterns to follow**：既有令牌长度断言与 `mock-cloud.settings.ts` 的工厂校验；`README.md` 中 `seed:demo` 的环境判断先例。

**Test scenarios**：
- Covers AE1. `production` 且开关打开且令牌合法：抛错，信息含 `NODE_ENV` 与 `MOCK_CLOUD_ENABLED`。
- `production` 且开关关闭：不抛错。
- `development`、`test`、未设置 `NODE_ENV`：开关打开且令牌合法时不抛错。
- 大小写与空白变体（`Production`、` production `）同样拒绝。
- 别名（`prod`、`staging`）不拒绝，用例注明这是有意取舍而非遗漏。
- 开关打开但令牌过短：沿用既有错误，与环境无关。
- 集成回归：隔离环境栈（`NODE_ENV=development`）`scripts/devenv.sh build` 后 api 与 worker 正常启动，`acceptance` 通过。

**Verification**：`scripts/devenv.sh test` 通过且新增规格覆盖上述场景；`scripts/devenv.sh build` 后 `scripts/devenv.sh ps` 显示 api 与 worker 运行中；`scripts/devenv.sh logs worker` 无启动断言错误。

### U5. 重试时间基准改为数据库时间

**Goal**：`next_retry_at` 与对账器同用数据库时钟，按 KTD2 实现。

**Requirements**：R2（AE2）。

**Dependencies**：U1。

**Files**：
- 修改 `backend/src/modules/resource-ticket/worker/provision-executor.service.ts`（`recordFailure`）
- 修改 `backend/src/modules/resource-ticket/domain/retry-policy.ts` 与 `retry-policy.spec.ts`（若 `nextRetryAt` 不再有生产调用方，则与其用例一并删除，避免遗留死代码；否则保持不变）
- 修改 `backend/test/integration/provision-processor.int-spec.ts`
- 修改 `docs/architecture/resource-ticket-architecture.md`（第 15 节限制与第 8、9 节涉及时间基准的句子）、`docs/validation/2026-11-27-resource-ticket-hardening-test-report.md`

**Approach**：
- `releaseExecution` 的补丁里 `nextRetryAt` 在非最终失败时用数据库表达式，最终失败仍为空；延迟由 `backoffDelayMs` 给出。
- 同一事务内回读 `next_retry_at`，事件详情（RETRY_SCHEDULED 等）中的 `nextRetryAt` 取回读的列值，`delayMs` 直接取 `backoffDelayMs(attemptsMade + 1, backoffMs)` 的计算值，使事件与列值一致；禁止用回读值减应用时钟推导 `delayMs`。`finishedAt` 等其他应用时间不在本单元范围。
- 前端展示与 `ticket-views.ts` 的读取路径不变；执行期确认前端与测试没有依赖“应用时间近似值”的假设。

**Patterns to follow**：同文件 claim 中租约写入 `DATE_ADD(NOW(3), INTERVAL … MICROSECOND)` 的写法。

**Test scenarios**：
- Covers AE2. 失败重试用例：失败后在库内用 `TIMESTAMPDIFF` 比较 `next_retry_at` 与 `NOW(3)`，约等于 1 × `backoffMs`（容差内，不引入应用时间）。
- 最终失败（最后一次尝试）时 `next_retry_at` 为空。
- 第二次失败的退避为 3 × `backoffMs`（指数退避，`attemptsMade` 口径）。
- RETRY_SCHEDULED 事件详情的 `nextRetryAt` 与库内列值相等；事件的 `delayMs` 等于 1 倍退避配置值（第二次失败为 3 倍），与应用进程时钟无关。
- 时钟偏移：隔离环境里应用与数据库同机、时钟几乎一致，集成测试须人为给应用侧 `Date` 加固定偏移（例如 jest 只伪造 `Date`，或 `jest.useFakeTimers` 配合 `doNotFake` 保留定时器，再 `setSystemTime(真实时间 + 10 分钟)`），使旧实现（应用时间写入）必然失败、新实现（数据库时间写入）通过。若该做法在执行期证明会干扰数据库驱动，允许改为直接断言写入 SQL 使用 `NOW(3)` 的替代证据，并在报告写明其覆盖范围（只证明写入来源，不证明端到端时钟无关）。
- 回归：`provision-reconciler.int-spec.ts` 的 RETRY_WAIT 候选用例不变并通过；对账器仍以 `next_retry_at` 比较。

**执行期未知**：TypeORM 回读 Date 与连接时区的一致性（该列与其他 `datetime(3)` 列同路径，预期无新增偏移）；回读是否需要独立的原生查询。

**Verification**：`scripts/devenv.sh test`、`test:int`、`acceptance` 通过；报告记录一次失败重试的库内差值观测。

### U6. 元数据失败恢复与焦点保持

**Goal**：审批页新增元数据恢复入口并修正空态，三页的重试保持入口、移焦与播报，按 KTD5 实现。

**Requirements**：R5、R6（AE5、AE6）。

**Dependencies**：U1。

**Files**：
- 修改 `frontend/src/views/resource-ticket/components/useTicketMeta.ts`（`loadMeta` 返回 `boolean`）
- 新增 `frontend/src/views/resource-ticket/components/useMetaRecovery.ts`
- 视需要新增 `frontend/src/views/resource-ticket/components/approval-empty-text.ts`（空态文案纯函数，便于不挂载页面直接单测）
- 修改 `frontend/src/views/resource-ticket/approval/index.vue`、`my/index.vue`、`track/index.vue`
- 修改 `frontend/tests/resource-ticket-meta.test.ts`（既有 lint 范围内，新增用例；如新建测试文件则同步把路径加入 `scripts/devenv.sh` 的 `fe:check` lint 列表）
- 修改 `e2e/tests/ticket-flow.spec.ts`（扩展“页面元数据加载失败”用例，沿用 `page.route` 注入 503 与 `page.unroute` 恢复的写法）
- 修改 `docs/architecture/resource-ticket-architecture.md`（第 12 节三页元数据失败处理一致）、`docs/validation/2026-11-27-resource-ticket-hardening-test-report.md`

**Approach**：
- 组件边界：`useTicketMeta` 仍是元数据状态的唯一所有者；`useMetaRecovery` 只接收其 `loadMeta`、`metaError`、`metaLoading` 与两个元素引用（重试入口、成功后的目标元素），提供用户触发的 `retry()` 与播报文案状态。
- 状态矩阵：初始加载中（骨架，不移焦）→ 失败（入口可见）→ 重试中（入口保留并带加载态，重复点击被 `loadMeta` 内部守卫挡住）→ 成功（入口卸载，焦点落到目标）/ 再失败（入口保留，焦点回到入口）。成功后的目标（三页统一“目标 → 回退 → 不抛错”）：追踪页取当前激活页签或容器内标题（具体元素在 ant-design-vue 4.2 的实际 DOM 上确认，避免聚焦整个 `a-tabs` 使读屏读出整块内容），我的申请页取“新建申请”按钮（不可用时取表格标题），审批页取唯一目标：给 `DynamicTable` 外包一层容器，加 `tabindex="-1"`、固定 `data-testid`（如 `approval-table-region`）与简短 `aria-label`（如“审批队列”）；成功后聚焦的大容器都要有可读的简短 `aria-label`。目标缺失时回退到标题，再缺失则不抛错。
- 追踪页错误块的显示条件改为“无元数据且（失败或正在由用户触发重试）”；我的申请页工具栏同理；审批页在 `DynamicTable` 的工具栏插槽放“重新加载”入口，沿用 `data-testid="meta-reload"`，旁加与“我的申请”页一致的 tooltip 或常驻说明。审批列表不依赖元数据，元数据只决定空态文案与是否部门主管的判断，所以失败态空态文案定为“无法确认审批范围，请重新加载”（由 `approval-empty-text` 纯函数产出）。
- 播报：页面根节点内一个 `aria-live="polite"` 的视觉隐藏区，文案为“正在重新加载 / 页面信息已加载 / 重新加载失败”；它必须常驻挂载，位于任何 `v-if` 之外（审批与我的申请页需在 `DynamicTable` 外加根容器承载）；首次自动加载不写入播报，也不移焦。读屏器的真实播报无法自动验证，只靠该结构保证。
- 键盘与语义：入口是原生按钮，保持 Tab 顺序不变；不引入新的颜色或动效；响应式沿用各页现有布局，1440 宽视口之外不新增断点（移动视口不在范围）。
- 不改上游文件；不触碰 `detail` 页。

**Patterns to follow**：`my/index.vue` 现有 `meta-reload` 工具栏入口与 tooltip；`resource-ticket-meta.test.ts` 的 `mountMeta` 手法；`ticket-flow.spec.ts` 现有元数据失败用例的路由注入。

**Test scenarios**：
- 单测：`loadMeta` 成功返回 true、失败返回 false，既有“失败后可重试 / 重复触发不重复请求”断言不变。
- 单测：移焦逻辑接收元素引用，在挂到 `document.body` 的 happy-dom 中，成功路径后 `document.activeElement` 为目标，失败路径为重试入口；目标缺失时不抛错。
- 单测：`approval-empty-text` 纯函数覆盖四种组合（有 / 无元数据、范围 `DEPT` / 其他、失败态），并固定失败态文案为“无法确认审批范围，请重新加载”。
- Covers AE5. E2E（主管账号）：注入 503 后打开审批页，`meta-reload` 可见，表格行与同意按钮仍在，空态为“无法确认审批范围，请重新加载”而不是“暂无待审批的申请”；仍失败时点击，焦点回到 `meta-reload`；`page.unroute` 后点击，`meta-reload` 数量为 0 且审批页移焦目标（表格外层容器）`toBeFocused`。
- Covers AE6. E2E：追踪页先让 `meta-retry` 获得焦点再点击，保持 503 时 `meta-retry` 仍在且 `toBeFocused`；恢复后点击，内容区目标（当前激活页签或容器内标题）`toBeFocused`；播报区文本随之变化，且断言播报区元素在重试全过程中始终存在、未被卸载（结构保证，读屏真实播报不可自动验证）；用延迟的 `route.fulfill` 断言重试中入口带 `ant-btn-loading`。
- E2E：我的申请页同样的失败 / 成功路径，成功后“新建申请”获得焦点。
- E2E 回归：既有元数据失败用例中“恢复后 `meta-error` 数量为 0”的断言继续成立。
- 边界：首次进入页面（元数据成功）时焦点不被抢占；快速双击重试只发一次请求。

**执行期未知**：a-tabs 成功后首个合适的聚焦元素；播报区视觉隐藏的现有样式约定；`DynamicTable` 工具栏插槽无按钮时是否占位；happy-dom 对 `focus()` 的支持程度（以 E2E 为准）；读屏器的真实播报效果无法自动验证，只断言 `aria-live` 文本。

**Verification**：`scripts/devenv.sh fe:check` 通过（类型检查、限定范围 lint 为 0、全部 vitest、构建）；`scripts/devenv.sh e2e --grep "页面元数据加载失败"` 通过；Chromium 全量 `scripts/devenv.sh e2e` 不退化。

### U7. 跨浏览器 E2E（Firefox 与 WebKit）

**Goal**：新增 Firefox 与 WebKit 两个 project 并实测，默认门禁行为不变，按 KTD9 实现。

**Requirements**：R9（AE9）。

**Dependencies**：U6（对已扩展的用例集合运行）。

**Files**：
- 修改 `e2e/playwright.config.ts`
- 修改 `scripts/devenv.sh`（`e2e_run` 追加默认 project、新增 `e2e:cross`、`crash_test` 观察用例固定 chromium、`usage()`）
- 视首跑结果修改 `e2e/support/ui.ts` 或 `e2e/tests/*.spec.ts`（只改用例与选择器的脆弱处）
- 修改 `README.md`
- 修改 `docs/validation/2026-11-27-resource-ticket-hardening-test-report.md`

**Approach**：
- 新增 `firefox` 与 `webkit` 两个 project，视口沿用 1440 × 900；`workers: 1` 与串行不变，不启用 project 并行或依赖之外的并行。
- 首步在 e2e 容器内核实 `/ms-playwright` 是否含两个引擎。若缺失：先在 e2e 容器内尝试 `npx playwright install firefox webkit`，评估是否与隔离环境规则一致（在容器内、不触碰宿主机）且网络可用；如不可用，如实记录“受限未验证”，不勉强，不改变其余单元。
- 非 Chromium 项目的截图目录隔离（KTD9）：`e2e_run` 解析 `--project=<name>` 或 `--project <name>`，project 不是 chromium 且调用方未显式设置 `E2E_EVIDENCE_DIR` 时，自动设为未入库的 `/workspace/e2e/test-results/evidence-<project>`（`.gitignore` 已忽略 `e2e/test-results/`，已核实）；`e2e:cross` 复用同一逻辑。Chromium 目录（`docs/validation/2026-11-27-e2e`）与命名保持不变。
- 首次运行失败时逐条归因：浏览器行为差异、用例脆弱、`resource-ticket` 视图的真实兼容缺陷（在 KTD7 条件内修复）、上游组件缺陷（只记录，不改上游）。

**Patterns to follow**：既有 `e2e_run` 参数透传方式；`crash_test` 对 E2E 容器的调用方式。

**Test scenarios**：
- `scripts/devenv.sh e2e --list` 只列出 chromium 项目的用例（默认追加生效）；显式 `--project=firefox`、`--project=webkit` 原样透传。
- 与 Chromium 相同的用例集在 Firefox、WebKit 上各至少运行两次，记录通过数与失败项，评估稳定性。
- 重点关注：CSV 下载的 `suggestedFilename` 与 BOM 处理、`.ant-modal-confirm` 的点击时机、刷新后状态徽标与时间线断言、并发表单快速双击对禁用按钮的处理、U6 新增的焦点断言在各引擎的行为。
- 回归：Chromium 全量不退化；`crash-test --with-browser` 的观察用例仍只在 chromium 运行一次。
- 截图证据：运行 `e2e:cross` 后 Chromium 证据目录未被其他引擎覆盖；直接运行 `scripts/devenv.sh e2e --project=firefox`（及 `--project webkit` 的空格写法）后，`git status` 中 `docs/validation/2026-11-27-e2e` 无改动，非 Chromium 截图落在 `e2e/test-results/evidence-<project>`。显式设置 `E2E_EVIDENCE_DIR` 时不被覆盖。

**执行期未知**：镜像是否含两个引擎与其目录；各引擎下的失败集合；总耗时（估计约为现在的三倍，未实测）；`E2E_EVIDENCE_DIR` 经 compose `run -e` 传入的方式（compose 中该变量带默认值，宿主脚本需显式导出才能覆盖）。

**Verification**：`scripts/devenv.sh e2e`（默认 Chromium）、`scripts/devenv.sh e2e --project=firefox`、`scripts/devenv.sh e2e --project=webkit`、`scripts/devenv.sh e2e:cross` 实际运行并记录；`scripts/devenv.sh exec "bash -n scripts/devenv.sh"` 通过；`scripts/devenv.sh crash-test --with-browser` 回归通过。

### U8. 多 worker 副本验证

**Goal**：两副本并存时验证并发审批与 `kill -9` 其一后的最终一致，按 KTD8 实现并实测。

**Requirements**：R8（AE8）。

**Dependencies**：U3、U4、U5（后端最终形态之后做破坏性实验）。

**Files**：
- 新增 `backend/test/acceptance/multi-worker-phases.ts`
- 修改 `scripts/devenv.sh`（新增函数与子命令 `multi-worker-test`、`usage()`）
- 视需要修改 `backend/test/support/mock-mode.ts`（新增按幂等键统计实例或队列计数的助手）
- 修改 `README.md`、`docs/validation/2026-11-27-resource-ticket-hardening-test-report.md`

**Approach**：
- 宿主脚本：`docker compose up -d --scale worker=2` → 经 `docker compose ps -q worker` 取得副本 id 数组 → 阶段 `assert-worker-count 2`（轮询 `/meta` 的 `worker.workers`）→ 阶段 `prepare-multi`：模拟云切到 `timeout` 模式使尝试停留在执行中（时间预算：该模式下每次尝试约 5 秒超时（`providerTimeoutMs` 默认 5000），默认退避 3000ms 基数的 1 倍与 3 倍即 3 秒与 9 秒，约 27 秒耗尽 3 次尝试；因此审批后必须在约 15 秒内完成杀副本并切回 `success`，否则本轮作废重来，避免把自然耗尽误判为多副本缺陷），多个员工账号并发提交 N 张工单（默认 12，注意工单接口限流），各部门主管并发审批 → 等待至少一个副本持有执行中尝试且两个 workerId 都出现 → 确认被杀副本持有执行中尝试后，对其 `docker update --restart=no` 并 `kill -9` worker 进程 → 模拟云切回 `success` → 等待收敛（约 60 秒上限）→ 阶段 `verify-multi`。
- `verify-multi` 断言：全部工单到终态已开通；实例总数等于 N，每张工单按幂等键恰好一台；每个轮次租约已释放；成功尝试每张恰好一条，被打断的尝试为中断；无重复的开通事件；`/meta` 显示 workers 从 2 降到 1 且在线；队列无等待或执行中的残留。
- 对照组：先在两副本下不杀进程跑一遍，确认并发无重复；并检查 worker 日志里“抢不到租约而跳过”的记录，证明两副本确有竞争。
- 收尾：`docker compose up -d --scale worker=1`，显式确认留下的是一个运行中的 worker，并把所有 worker 容器的重启策略恢复为 `unless-stopped`，模拟云复位为 `success`。
- 不修改 `worker_container`、`stop_worker_hard` 与 `crash_test`。

**Patterns to follow**：`crash_test` 与 `recovery-phases.ts`；`backend/test/support` 的现有工具。

**Test scenarios**：
- 对照组（无 kill）：N 张工单并发审批，全部开通，实例数等于 N，无重复事件。
- Covers AE8. kill 组至少三轮（覆盖 kill 发生在不同阶段）：全部工单收敛，满足上述全部断言。
- 对账器在两副本下各 15 秒扫描同一批候选，行锁串行化，不产生重复补投事件。
- 杀到空闲副本的情形被识别并作废重来，而不是计入通过。
- 收尾状态断言：恰好一个运行中的 worker，重启策略已恢复。

**执行期未知**：`timeout` 模式能否让两个副本同时持有执行中尝试（不足时调整并发数或模式使用方式，仍不够则记录限制）；`--scale` 缩回 1 时 compose 移除哪个容器；并发提交是否触发限流；workerId 与容器主机名前缀的匹配是否稳定。

**Verification**：`scripts/devenv.sh multi-worker-test` 对照组与 kill 组实际运行并记录输出；`scripts/devenv.sh ps` 确认收尾状态；加固报告新增多副本章节，只记录实际观测并标注“未做吞吐与容量结论”。

### U9. 文档勘误、已知限制更新与加固报告收尾

**Goal**：让文档与源码、实测一致，对计划 001 的口径勘误与延后项结论落到架构说明，加固报告成型。

**Requirements**：R10、R11、R12。

**Dependencies**：U7、U8（并依赖其前序单元的结论）。

**Files**：
- 修改 `docs/architecture/resource-ticket-architecture.md`
- 修改 `README.md`
- 修改 `docs/validation/2026-11-27-resource-ticket-hardening-test-report.md`
- 修改 `docs/validation/2026-11-27-resource-ticket-mvp-test-report.md`（仅在第 10 节追加指向新报告的一句话，不改其证据内容）

**Approach**：
- 架构说明：核对第 6 节与第 7–9 节已是勘误 E1–E4 的正确口径（通常无需改，仅在差异时改）；第 14.2 或第 15 节与 README 环境变量表补充工单接口限流口径（E5）；第 15 节按实测更新：删除已关闭的限制（重试时间基准、对账器持锁，视复测结果而定），补充 C4（租约不续租）、C7（提交后入队前窗口）、C8（存活旧 job 选项沿用）的结论、证据与触发条件（C 编号含义见 Scope Boundaries 映射表，文档正文用内容描述），补充“鉴权层依赖 Redis，整库故障下接口整体不可用，入队失败补投口径仅覆盖鉴权通过后的窄窗口”（若实测证实），补充多副本与跨浏览器的实测范围与仍未验证部分。
- 生产禁开对齐（C1 的文档部分）：README 与架构说明都写明“本 MVP 不支持生产运行；生产禁开只保证误配时进程直接拒绝启动，不代表存在可用的生产开通配置（worker 唯一的 `CloudProvider` 实现只调用模拟云）；接入真实云时再放开 R1 并实现新的 `CloudProvider`”，并在已知限制中写明保护只对精确的 `NODE_ENV=production` 取值生效，未设置或使用 `prod`、`staging` 等别名时不生效，属有意取舍。
- 架构说明另补：整库 Redis 挂起时请求先被鉴权层阻塞，R4 的有界承诺仅限入队与对账补投两处 Redis 调用（引用 U2 `pause` 轮的鉴权层耗时单次观测）；C 编号只出现在本计划与加固报告中，架构说明与 README 用内容描述，不引用 C 编号。
- README：子命令列表（三个新子命令与 `e2e` 的默认行为，含非 Chromium 项目自动改用 `e2e/test-results/evidence-<project>`）、环境变量表（`RES_REDIS_OP_TIMEOUT_MS`、`MOCK_CLOUD_ENABLED` 的生产禁开、限流口径）。
- 加固报告：汇总各单元实测，含日期、提交号、命令与原样输出摘录；缺陷清单按 KTD7 分流并写明归属与触发条件；全量 lint 与基线的比较结果；仍未验证项。

**Test scenarios**：Test expectation: none -- 文档单元，无行为变化。以全文检索核对文档中的数字、环境变量名、子命令名与源码一致。

**Verification**：`scripts/devenv.sh exec "grep -rn 'RES_REDIS_OP_TIMEOUT_MS' README.md docs backend/src"` 能在代码、README、文档三处一致命中；文档中提及的每个子命令都出现在 `scripts/devenv.sh help` 输出中；加固报告中没有未经实际运行的结论。

---

## Verification Contract

**Product Contract 确认状态**：`inherited`。范围来自编排者的纳入 / 延后规则与六组调研，没有独立产品负责人确认记录；计划、实现与评审由同一模型族完成，存在共因性局限，主要依靠实际运行的命令作为证据，不宣称独立人工批准。

**最大未证实风险**：Redis 卡顿与多副本 `kill -9` 下的“恰好一次开通”与行锁时长——只能由 U2、U3 复测与 U8 的真实栈实验证明，单测与集成测试都无法替代。

**证据性质**：`transcribed` 加 `source-bound`（命令由执行者在隔离环境实际运行，输出摘录与运行时的 git 提交号一并写入加固报告）；不存在 provider-confirmed 的外部回执。

| 命令（隔离环境，经 `scripts/devenv.sh`） | 适用单元 | 期望证据 |
| --- | --- | --- |
| `scripts/devenv.sh build` | U3、U4、U5 | 退出码 0，api 与 worker 随后正常重启 |
| `scripts/devenv.sh test` | U3、U4、U5 | 后端单测全部通过（含上游原有 5 个规格） |
| `scripts/devenv.sh test:int` | U3、U5 | 集成测试全部通过；与故障注入、验收、崩溃脚本串行 |
| `scripts/devenv.sh exec "cd backend && pnpm exec eslint <本计划新增与修改的后端文件>"` | U3–U5、U2、U8 | 限定范围 lint 错误为 0、警告为 0 |
| `scripts/devenv.sh exec "cd backend && pnpm lint"` | 全部后端单元 | 错误所在文件集合是 U1 基线的子集（旧报告记录的 12 个上游文件），无新增文件名 |
| `scripts/devenv.sh fe:check` | U6 | typecheck、限定范围 lint 为 0、全部 vitest、构建均通过 |
| `scripts/devenv.sh exec "cd frontend && pnpm lint"` | U6 | 错误与警告所在文件集合是 U1 基线的子集，`resource-ticket` 范围出现次数为 0 |
| `scripts/devenv.sh acceptance` | U3、U4、U5、U8 | API 验收全部通过 |
| `scripts/devenv.sh crash-test` 与 `crash-test --with-browser` | U3、U5、U7 | 崩溃恢复与投递丢失通过；观察用例只在 chromium 运行 |
| `scripts/devenv.sh e2e` | U6、U7 | 默认只跑 Chromium，全部通过 |
| `scripts/devenv.sh e2e --grep "页面元数据加载失败"` | U6 | 通过 |
| `scripts/devenv.sh e2e --project=firefox`、`e2e --project=webkit`、`e2e:cross` | U7 | 各至少运行两次，结果与失败归因入报告；运行后 `git status` 显示 `docs/validation/2026-11-27-e2e` 无改动（截图落在未入库的 `e2e/test-results/evidence-<project>`） |
| `scripts/devenv.sh redis-fault-test stop`、`pause`、`acl`、`all` | U2、U3 | 断言通过，观测行入报告；U3 前后各一轮对照 |
| `scripts/devenv.sh multi-worker-test` | U8 | 对照组与 kill 组（至少三轮）断言通过 |
| `scripts/devenv.sh exec "bash -n scripts/devenv.sh"`、`scripts/devenv.sh help` | U2、U7、U8 | 语法检查通过，`usage()` 列出全部新子命令 |
| `scripts/devenv.sh up`、`ps`、`logs worker` | U4、U8 | 栈状态与启动日志无断言错误；实验后状态已复位 |

**涉及文件的既有契约测试**：`pnpm test` 覆盖的后端规格 `src/config/security.config.spec.ts`、`src/global/env.spec.ts`、`src/modules/system/task/task.util.spec.ts`、`src/modules/user/demo-admin.util.spec.ts`、`src/modules/user/user.service.spec.ts`；资源工单域内 `domain/*.spec.ts`（含 `retry-policy.spec.ts`）；集成测试 `provision-processor.int-spec.ts`、`provision-reconciler.int-spec.ts`、`provision-queue.int-spec.ts`、`ticket-command.int-spec.ts`、`mock-cloud.int-spec.ts`；前端 `tests/` 下全部 vitest（含 `resource-ticket-meta.test.ts`）。U1 与每个单元收尾时用 `scripts/devenv.sh exec "grep -rln '<被改文件基名>' backend/test backend/src frontend/tests e2e"` 再核对一次，把新发现的断言文件并入上表。

**各类命令的盲区**：

- 单测与集成测试：证明不了真实进程暂停、网络黑洞与多进程竞争。
- 故障注入脚本：`acl` 是测试手段不是真实故障形态；`pause` 与 `stop` 只覆盖单一 Redis 容器；整库故障下鉴权层先失败，难以经 HTTP 复现入队失败路径；单次观测不构成统计结论。
- 多副本验证：只有两副本与固定并发规模；不覆盖更多副本、跨主机时钟偏移与吞吐。
- 浏览器 E2E：桌面视口，三个引擎；不覆盖移动视口与真实 Safari 设备；读屏器真实播报无法自动验证，焦点行为以 Playwright 为准；E2E 目录的 TypeScript 类型检查仅由 Playwright 转译体现，没有对应的 `devenv.sh` 子命令。
- 全部命令：不产生吞吐、容量等性能数字与结论；恢复时长与持锁时长只是单次观测值。

**证明意图对照**：

| 验收示例 | 证明意图 | 证据来源 |
| --- | --- | --- |
| AE1 生产禁开 | required | U4 单测与隔离栈启动回归 |
| AE2 重试时间基准 | required | U5 集成测试 |
| AE3 对账有界释放行锁 | required | U3 集成测试 + U2 / U3 `pause` 复测的持锁观测 |
| AE4 入队有界（仅鉴权已通过的窄窗口） | required | U3 集成测试 + `acl` 故障轮；整库 `pause` 轮只记录鉴权层耗时观测 |
| AE5 审批页元数据恢复 | required | U6 E2E |
| AE6 重试焦点与播报 | required | U6 E2E（权威）+ 单测（逻辑） |
| AE7 Redis 故障收敛 | required | U2 / U3 `redis-fault-test` 三种故障 |
| AE8 多副本 kill 一致 | required | U8 `multi-worker-test` |
| AE9 跨浏览器 | required（受镜像可用性限制，缺失时按 U7 记录为 deferred 并写明原因） | U7 |

**收尾对账规则**：宣称完成前，逐条把上表的 required 证明意图对应到实际运行结果；任何一条缺失、失败或未运行，只能如实报告为未完成或受限，不得以“其余命令全部通过”替代。

---

## Definition of Done

**全局**：

- 九个单元的验收均有实际运行记录，加固报告齐全，且所有结论来自实际观测。
- 限定范围 lint 为 0：本计划新增与修改的后端文件经 `eslint` 无错误与警告；`scripts/devenv.sh fe:check` 内的限定范围 lint 为 0。
- 全量 lint 不新增：后端与前端全量 lint 的错误（及前端警告）所在文件集合是 U1 基线的子集，`resource-ticket` 范围出现次数为 0。上游基线失败本身是已知事实，不要求“全部通过”，也不修改上游文件。
- `scripts/devenv.sh test`、`test:int`、`acceptance`、`crash-test`、`fe:check`、默认 `e2e`（Chromium）全部通过；Chromium 用例数与结果不退化。
- 三项验证（Redis 故障、多 worker、Firefox 与 WebKit）各有记录：通过，或失败 / 受限项逐条归因并标明归属与触发条件；暴露缺陷已按 KTD7 分流，会造成重复开通、越权或数据错误者已修复。
- 实验后环境已复位：Redis 运行且未暂停、ACL 已复位、模拟云为 `success`、恰好一个运行中的 worker 且重启策略为 `unless-stopped`。
- 计划 001 文件未被修改（`git diff` 对该文件为空）；上游文件未被修改（提交范围内的 `git diff --stat` 无上游原有文件，或已在报告列出并说明）。
- 清理：失败实验留下的临时代码、探索性脚本与无调用方的函数已删除；`retry-policy.ts` 中若 `nextRetryAt` 已无生产调用方则已移除。
- 文档：README、架构说明与加固报告中的环境变量、子命令名与行为和代码一致；延后项各有结论、证据与触发条件。

**按单元**：

- U1：基线清单与执行期未知项结论已落报告。
- U2：`redis-fault-test` 三种模式可运行，修复前观测章节已写入。
- U3：新增测试全部通过，`pause` 与 `stop` 复测的持锁时长落在等待上限加少量余量内，或已按触发条件记录。
- U4：AE1 的全部场景通过，隔离栈启动不受影响；README 与架构说明已写明“不支持生产运行”及精确取值限制。
- U5：AE2 通过，事件详情与列值一致。
- U6：AE5、AE6 的 E2E 通过，三页行为一致。
- U7：默认 `e2e` 行为不变；两个新引擎各至少两次运行并记录，或因镜像缺少引擎而按 U7 记录为“受限未验证”并写明原因（与 AE9 一致）。
- U8：对照组与至少三轮 kill 组通过，收尾状态正确。
- U9：勘误 E1–E5 与延后项结论落入架构说明与 README，文档检索核对通过。
