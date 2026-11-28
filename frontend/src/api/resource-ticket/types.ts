/**
 * 资源工单接口类型：与后端 backend/src/modules/resource-ticket/services/ticket-views.ts 保持一致。
 * 手写而非放入 openapi 生成目录，避免重新生成时被覆盖（KTD13）。
 */

export type TicketStatus =
  | 'PENDING_APPROVAL'
  | 'REJECTED'
  | 'WITHDRAWN'
  | 'PROVISIONING'
  | 'PROVISIONED'
  | 'PROVISION_FAILED';

export type ExecutionStatus = 'QUEUED' | 'RUNNING' | 'RETRY_WAIT' | 'SUCCEEDED' | 'FAILED';

export type AttemptStatus = 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'INTERRUPTED';

export type TicketAction = 'EDIT' | 'WITHDRAW' | 'APPROVE' | 'REJECT' | 'RETRY' | 'RESET_ROUNDS' | 'COPY';

export type DataScope = 'SELF' | 'DEPT' | 'ALL';

export type InstanceSpec = 'small' | 'medium' | 'large';

export type OsImage = 'ubuntu-24.04' | 'debian-12' | 'rocky-9';

export interface TicketView {
  id: number;
  applicantId: number;
  applicantName: string;
  applicantDeptId: number;
  applicantDeptName: string;
  resourceType: string;
  spec: InstanceSpec;
  osImage: OsImage;
  durationDays: number;
  purpose: string;
  status: TicketStatus;
  version: number;
  currentRound: number;
  /** 配置的轮次上限（含义不变） */
  maxRounds: number;
  /** 有效轮次上限：配置的轮次上限加上配置类错误返还与管理员重置得到的额度；判断还能否重试一律用它 */
  roundLimit: number;
  instanceId: string | null;
  instanceIp: string | null;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  submittedAt: string;
  decidedAt: string | null;
  finishedAt: string | null;
  /** 资源到期时间（开通成功时写入）；剩余天数与是否即将到期按当前时间计算 */
  expiresAt: string | null;
  updatedAt: string;
  terminal: boolean;
  allowedActions: TicketAction[];
}

export interface ApprovalView {
  approverId: number;
  approverName: string;
  decision: 'APPROVED' | 'REJECTED';
  comment: string | null;
  ticketVersion: number;
  createdAt: string;
}

export interface AttemptView {
  id: number;
  attemptNo: number;
  status: AttemptStatus;
  workerId: string;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  errorCode: string | null;
  errorMessage: string | null;
  providerInstanceId: string | null;
}

export interface ExecutionView {
  id: number;
  roundNo: number;
  trigger: 'APPROVAL' | 'MANUAL_RETRY';
  triggeredByName: string;
  status: ExecutionStatus;
  maxAttempts: number;
  failedAttempts: number;
  nextRetryAt: string | null;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  queuedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  attempts: AttemptView[];
}

export interface EventView {
  id: number;
  eventType: string;
  fromStatus: string | null;
  toStatus: string | null;
  actorType: 'USER' | 'WORKER' | 'SYSTEM';
  actorName: string | null;
  executionId: number | null;
  attemptId: number | null;
  detail: Record<string, any> | null;
  createdAt: string;
}

export interface TicketDetail {
  ticket: TicketView;
  approval: ApprovalView | null;
  executions: ExecutionView[];
  events: EventView[];
}

export interface WorkerStatus {
  online: boolean;
  workers: number;
  lastSeenAt: string | null;
}

export interface TicketMeta {
  canSubmit: boolean;
  submitBlockedReason: { code: number; message: string } | null;
  scope: DataScope;
  maxRounds: number;
  /** 剩余天数不超过该值时列表标记“即将到期”（后端配置，缺省 3） */
  expiryWarningDays: number;
  worker: WorkerStatus;
  departments: { id: number; name: string }[];
  labels: Record<string, Record<string, string>>;
}

export interface Paged<T> {
  items: T[];
  meta: {
    totalItems: number;
    itemCount: number;
    itemsPerPage: number;
    totalPages: number;
    currentPage: number;
  };
}

export interface TicketContent {
  spec: InstanceSpec;
  osImage: OsImage;
  durationDays: number;
  purpose: string;
}

export interface CreateTicketBody extends TicketContent {
  clientRequestId: string;
}

export interface SubmitResult {
  ticket: TicketView;
  replayed: boolean;
}

export interface TicketFilters {
  status?: TicketStatus;
  applicant?: string;
  submittedFrom?: string;
  submittedTo?: string;
  deptId?: number;
}

export interface TicketQuery extends TicketFilters {
  page?: number;
  pageSize?: number;
}

export interface ExportLogView {
  id: number;
  userId: number;
  userName: string;
  scope: DataScope;
  filters: Record<string, unknown> | null;
  rowCount: number;
  createdAt: string;
}
