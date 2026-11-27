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
