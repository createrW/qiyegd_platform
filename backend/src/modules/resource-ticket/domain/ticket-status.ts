/**
 * 资源工单领域常量：状态、事件类型与操作者类型。
 * 数据库中以字符串保存，取值即常量值本身。
 */

/** 工单（申请单）状态 */
export enum TicketStatus {
  /** 待审批 */
  PENDING_APPROVAL = 'PENDING_APPROVAL',
  /** 已驳回（终态） */
  REJECTED = 'REJECTED',
  /** 已撤回（终态） */
  WITHDRAWN = 'WITHDRAWN',
  /** 开通中（审批通过或手动重试后，存在一个进行中的执行轮次） */
  PROVISIONING = 'PROVISIONING',
  /** 已开通（终态） */
  PROVISIONED = 'PROVISIONED',
  /** 开通失败（本轮自动尝试耗尽；轮次未达上限时可手动重试） */
  PROVISION_FAILED = 'PROVISION_FAILED',
}

/** 执行轮次状态：审批通过建第 1 轮，每次手动重试新建一轮 */
export enum ExecutionStatus {
  QUEUED = 'QUEUED',
  RUNNING = 'RUNNING',
  RETRY_WAIT = 'RETRY_WAIT',
  SUCCEEDED = 'SUCCEEDED',
  FAILED = 'FAILED',
}

/** 执行尝试状态：worker 每次实际调用开通接口记录一次 */
export enum AttemptStatus {
  RUNNING = 'RUNNING',
  SUCCEEDED = 'SUCCEEDED',
  FAILED = 'FAILED',
  /** 执行者崩溃或被接管，由下一次尝试标记 */
  INTERRUPTED = 'INTERRUPTED',
}

/** 执行轮次触发方式 */
export enum ExecutionTrigger {
  APPROVAL = 'APPROVAL',
  MANUAL_RETRY = 'MANUAL_RETRY',
}

/** 审批结论 */
export enum ApprovalDecision {
  APPROVED = 'APPROVED',
  REJECTED = 'REJECTED',
}

/** 审计事件的操作者类型 */
export enum ActorType {
  USER = 'USER',
  WORKER = 'WORKER',
  SYSTEM = 'SYSTEM',
}

/** 审计事件类型 */
export enum TicketEventType {
  SUBMITTED = 'SUBMITTED',
  UPDATED = 'UPDATED',
  WITHDRAWN = 'WITHDRAWN',
  APPROVED = 'APPROVED',
  REJECTED = 'REJECTED',
  RETRY_REQUESTED = 'RETRY_REQUESTED',
  EXECUTION_QUEUED = 'EXECUTION_QUEUED',
  ENQUEUE_FAILED = 'ENQUEUE_FAILED',
  EXECUTION_REQUEUED = 'EXECUTION_REQUEUED',
  ATTEMPT_STARTED = 'ATTEMPT_STARTED',
  ATTEMPT_INTERRUPTED = 'ATTEMPT_INTERRUPTED',
  ATTEMPT_FAILED = 'ATTEMPT_FAILED',
  RETRY_SCHEDULED = 'RETRY_SCHEDULED',
  ATTEMPT_SUCCEEDED = 'ATTEMPT_SUCCEEDED',
  EXECUTION_FAILED = 'EXECUTION_FAILED',
  PROVISIONED = 'PROVISIONED',
  /** 管理员重置轮次（计划 003 KTD5）：详情含原因与重置前后的 currentRound、roundCredit */
  ROUNDS_RESET = 'ROUNDS_RESET',
}

/** 唯一支持的资源类型：开发测试云主机 */
export const RESOURCE_TYPE_DEV_VM = 'DEV_VM'

/** 规格 */
export enum InstanceSpec {
  SMALL = 'small',
  MEDIUM = 'medium',
  LARGE = 'large',
}

/** 操作系统镜像 */
export enum OsImage {
  UBUNTU_24_04 = 'ubuntu-24.04',
  DEBIAN_12 = 'debian-12',
  ROCKY_9 = 'rocky-9',
}

export const TICKET_STATUS_LABELS: Record<TicketStatus, string> = {
  [TicketStatus.PENDING_APPROVAL]: '待审批',
  [TicketStatus.REJECTED]: '已驳回',
  [TicketStatus.WITHDRAWN]: '已撤回',
  [TicketStatus.PROVISIONING]: '开通中',
  [TicketStatus.PROVISIONED]: '已开通',
  [TicketStatus.PROVISION_FAILED]: '开通失败',
}

export const EXECUTION_STATUS_LABELS: Record<ExecutionStatus, string> = {
  [ExecutionStatus.QUEUED]: '排队中',
  [ExecutionStatus.RUNNING]: '执行中',
  [ExecutionStatus.RETRY_WAIT]: '等待重试',
  [ExecutionStatus.SUCCEEDED]: '成功',
  [ExecutionStatus.FAILED]: '失败',
}

export const ATTEMPT_STATUS_LABELS: Record<AttemptStatus, string> = {
  [AttemptStatus.RUNNING]: '执行中',
  [AttemptStatus.SUCCEEDED]: '成功',
  [AttemptStatus.FAILED]: '失败',
  [AttemptStatus.INTERRUPTED]: '中断',
}

export const EVENT_TYPE_LABELS: Record<TicketEventType, string> = {
  [TicketEventType.SUBMITTED]: '提交申请',
  [TicketEventType.UPDATED]: '修改申请',
  [TicketEventType.WITHDRAWN]: '撤回申请',
  [TicketEventType.APPROVED]: '审批通过',
  [TicketEventType.REJECTED]: '审批驳回',
  [TicketEventType.RETRY_REQUESTED]: '发起重试',
  [TicketEventType.EXECUTION_QUEUED]: '开通任务入队',
  [TicketEventType.ENQUEUE_FAILED]: '入队失败，等待系统对账',
  [TicketEventType.EXECUTION_REQUEUED]: '系统对账补投',
  [TicketEventType.ATTEMPT_STARTED]: '开始尝试开通',
  [TicketEventType.ATTEMPT_INTERRUPTED]: '尝试被中断',
  [TicketEventType.ATTEMPT_FAILED]: '尝试失败',
  [TicketEventType.RETRY_SCHEDULED]: '等待自动重试',
  [TicketEventType.ATTEMPT_SUCCEEDED]: '尝试成功',
  [TicketEventType.EXECUTION_FAILED]: '本轮开通失败',
  [TicketEventType.PROVISIONED]: '开通完成',
  [TicketEventType.ROUNDS_RESET]: '重置轮次',
}

export const SPEC_LABELS: Record<InstanceSpec, string> = {
  [InstanceSpec.SMALL]: '2 核 4G',
  [InstanceSpec.MEDIUM]: '4 核 8G',
  [InstanceSpec.LARGE]: '8 核 16G',
}

export const OS_IMAGE_LABELS: Record<OsImage, string> = {
  [OsImage.UBUNTU_24_04]: 'Ubuntu 24.04',
  [OsImage.DEBIAN_12]: 'Debian 12',
  [OsImage.ROCKY_9]: 'Rocky Linux 9',
}
