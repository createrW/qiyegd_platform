/**
 * 资源工单页面的展示常量与纯函数（状态标签、轮询间隔、操作映射、业务码反应、执行器徽标）。
 * 不依赖组件运行时，供页面与单元测试共用。
 */
import type {
  AttemptStatus,
  EventView,
  ExecutionStatus,
  ExportOutcome,
  InstanceSpec,
  OsImage,
  TicketAction,
  TicketContent,
  TicketStatus,
  TicketView,
  WorkerStatus,
} from '@/api/resource-ticket';
import type { PermissionType } from '@/permission/permCode';
import { formatToDateTime } from '@/utils/dateUtil';

export interface TagMeta {
  label: string;
  /** ant-design-vue Tag / Badge 的颜色或状态名 */
  color: string;
}

/** 状态用“颜色 + 文字”表达，不只靠颜色区分 */
export const TICKET_STATUS_META: Record<TicketStatus, TagMeta> = {
  PENDING_APPROVAL: { label: 'Pending Approval', color: 'blue' },
  REJECTED: { label: 'Rejected', color: 'red' },
  WITHDRAWN: { label: 'Withdrawn', color: 'default' },
  PROVISIONING: { label: 'Provisioning', color: 'processing' },
  PROVISIONED: { label: 'Provisioned', color: 'success' },
  PROVISION_FAILED: { label: 'Provisioning Failed', color: 'error' },
};

export const EXECUTION_STATUS_META: Record<ExecutionStatus, TagMeta> = {
  QUEUED: { label: 'Queued', color: 'default' },
  RUNNING: { label: 'Running', color: 'processing' },
  RETRY_WAIT: { label: 'Retry Scheduled', color: 'warning' },
  SUCCEEDED: { label: 'Succeeded', color: 'success' },
  FAILED: { label: 'Failed', color: 'error' },
};

export const ATTEMPT_STATUS_META: Record<AttemptStatus, TagMeta> = {
  RUNNING: { label: 'Running', color: 'processing' },
  SUCCEEDED: { label: 'Succeeded', color: 'success' },
  FAILED: { label: 'Failed', color: 'error' },
  INTERRUPTED: { label: 'Interrupted', color: 'warning' },
};

const UNKNOWN_META: TagMeta = { label: 'Unknown', color: 'default' };

export function ticketStatusMeta(status: string): TagMeta {
  return TICKET_STATUS_META[status as TicketStatus] ?? { ...UNKNOWN_META, label: status };
}

export function executionStatusMeta(status: string): TagMeta {
  return EXECUTION_STATUS_META[status as ExecutionStatus] ?? { ...UNKNOWN_META, label: status };
}

export function attemptStatusMeta(status: string): TagMeta {
  return ATTEMPT_STATUS_META[status as AttemptStatus] ?? { ...UNKNOWN_META, label: status };
}

export const SPEC_OPTIONS: { label: string; value: InstanceSpec }[] = [
  { label: '2 vCPU / 4 GiB', value: 'small' },
  { label: '4 vCPU / 8 GiB', value: 'medium' },
  { label: '8 vCPU / 16 GiB', value: 'large' },
];

export const OS_IMAGE_OPTIONS: { label: string; value: OsImage }[] = [
  { label: 'Ubuntu 24.04', value: 'ubuntu-24.04' },
  { label: 'Debian 12', value: 'debian-12' },
  { label: 'Rocky Linux 9', value: 'rocky-9' },
];

export const TICKET_STATUS_OPTIONS = (Object.keys(TICKET_STATUS_META) as TicketStatus[]).map(
  (value) => ({ label: TICKET_STATUS_META[value].label, value }),
);

export function specLabel(value: string): string {
  return SPEC_OPTIONS.find((option) => option.value === value)?.label ?? value;
}

export function osImageLabel(value: string): string {
  return OS_IMAGE_OPTIONS.find((option) => option.value === value)?.label ?? value;
}

export const EVENT_TYPE_LABELS: Record<string, string> = {
  SUBMITTED: 'Request Submitted',
  UPDATED: 'Request Updated',
  WITHDRAWN: 'Request Withdrawn',
  APPROVED: 'Request Approved',
  REJECTED: 'Request Rejected',
  RETRY_REQUESTED: 'Retry Requested',
  EXECUTION_QUEUED: 'Provisioning Queued',
  ENQUEUE_FAILED: 'Enqueue Failed (Awaiting Reconciliation)',
  EXECUTION_REQUEUED: 'Requeued by Reconciler',
  ATTEMPT_STARTED: 'Attempt Started',
  ATTEMPT_INTERRUPTED: 'Attempt Interrupted',
  ATTEMPT_FAILED: 'Attempt Failed',
  RETRY_SCHEDULED: 'Auto-Retry Scheduled',
  ATTEMPT_SUCCEEDED: 'Attempt Succeeded',
  EXECUTION_FAILED: 'Round Failed',
  PROVISIONED: 'Instance Provisioned',
  ROUNDS_RESET: 'Retry Quota Reset',
};

export const ACTOR_TYPE_META: Record<EventView['actorType'], TagMeta> = {
  USER: { label: 'User', color: 'blue' },
  WORKER: { label: 'Worker', color: 'purple' },
  SYSTEM: { label: 'System', color: 'orange' },
};

const FAILURE_EVENTS = new Set([
  'ATTEMPT_FAILED',
  'ATTEMPT_INTERRUPTED',
  'EXECUTION_FAILED',
  'ENQUEUE_FAILED',
]);
const SUCCESS_EVENTS = new Set(['APPROVED', 'ATTEMPT_SUCCEEDED', 'PROVISIONED']);

/** 时间线圆点颜色：失败红、成功绿、驳回与撤回灰、其他蓝 */
export function eventColor(eventType: string): string {
  if (FAILURE_EVENTS.has(eventType)) return 'red';
  if (SUCCESS_EVENTS.has(eventType)) return 'green';
  if (eventType === 'REJECTED' || eventType === 'WITHDRAWN') return 'gray';
  return 'blue';
}

/** 时间线以事件 id 为序：同一毫秒写入的事件也不会乱序 */
export function sortEvents(events: EventView[]): EventView[] {
  return [...events].sort((a, b) => a.id - b.id);
}

/** 轮询间隔（KTD13）：开通中 2 秒；待审批与仍可重试的开通失败 10 秒；终态停止 */
export const POLL_PROVISIONING_MS = 2000;
export const POLL_IDLE_MS = 10_000;

export function pollIntervalOf(
  ticket: Pick<TicketView, 'status' | 'currentRound' | 'roundLimit' | 'terminal'>,
): number | null {
  if (ticket.terminal) return null;
  switch (ticket.status) {
    case 'PROVISIONING':
      return POLL_PROVISIONING_MS;
    case 'PENDING_APPROVAL':
      return POLL_IDLE_MS;
    case 'PROVISION_FAILED':
      return ticket.currentRound < ticket.roundLimit ? POLL_IDLE_MS : null;
    default:
      return null;
  }
}

/** 云厂商的配置类错误（HTTP 400/401/403/422）：立即失败，本轮不计入轮次上限（计划 003 KTD4） */
export const PROVIDER_CONFIG_ERROR = 'PROVIDER_CONFIG';

type FailureTicket = Pick<
  TicketView,
  'lastErrorCode' | 'lastErrorMessage' | 'currentRound' | 'roundLimit' | 'allowedActions'
>;

/**
 * 失败后的下一步，按当前用户实际可用的操作给出（计划 003 U7：提示与可用操作一致）：
 * 还能重试时给出轮次；用尽后管理员提示"重置轮次"，申请人提示"复制再申请"。
 */
function nextStepHint(ticket: FailureTicket): string {
  if (ticket.currentRound < ticket.roundLimit) {
    const round = `round ${ticket.currentRound + 1} (up to ${ticket.roundLimit} rounds)`;
    return ticket.allowedActions.includes('RETRY')
      ? `Click "Retry Provisioning" to start ${round}.`
      : `The requester, department manager, or administrator can start ${round}.`;
  }
  const hints = ['Maximum retry rounds reached'];
  if (ticket.allowedActions.includes('RESET_ROUNDS'))
    hints.push('once the underlying issue is resolved, click "Reset Rounds" with a reason to restore retries');
  if (ticket.allowedActions.includes('COPY')) hints.push('use "Duplicate as New" if you still need this VM');
  return `${hints.join('; ')}.`;
}

export function failureDescriptionOf(ticket: FailureTicket): string {
  const configHint =
    ticket.lastErrorCode === PROVIDER_CONFIG_ERROR
      ? 'Cloud provider configuration error — please contact an administrator; this round does not count toward the retry limit.'
      : '';
  return [ticket.lastErrorMessage ?? '', configHint, nextStepHint(ticket)].filter(Boolean).join(' ');
}

/** 元数据尚未加载时使用的到期提醒天数，与后端缺省值一致 */
export const DEFAULT_EXPIRY_WARNING_DAYS = 3;

const DAY_MS = 86_400_000;

export type ExpiryState = 'none' | 'normal' | 'soon' | 'expired';

export interface ExpiryInfo {
  state: ExpiryState;
  /** 剩余天数（向上取整）；已到期为 0，没有到期时间为 null */
  daysLeft: number | null;
}

/**
 * 到期状态（计划 003 KTD6）：按到期时间与当前时间的差计算，剩余不超过 warningDays 天为“即将到期”，
 * 到期时刻及之后为“已到期”。只依赖时间戳之差，结果与浏览器时区无关。
 */
export function expiryOf(expiresAt: string | null | undefined, now: number, warningDays: number): ExpiryInfo {
  const expiresAtMs = expiresAt ? Date.parse(expiresAt) : Number.NaN;
  if (Number.isNaN(expiresAtMs)) return { state: 'none', daysLeft: null };
  const remainingMs = expiresAtMs - now;
  if (remainingMs <= 0) return { state: 'expired', daysLeft: 0 };
  return {
    state: remainingMs <= warningDays * DAY_MS ? 'soon' : 'normal',
    daysLeft: Math.ceil(remainingMs / DAY_MS),
  };
}

export const EXPIRY_TAG_META: Record<'soon' | 'expired', TagMeta> = {
  soon: { label: 'Expiring Soon', color: 'orange' },
  expired: { label: 'Expired', color: 'red' },
};

export function expiryText(info: ExpiryInfo): string {
  if (info.state === 'none') return '-';
  if (info.state === 'expired') return 'Expired';
  return `${info.daysLeft}d left`;
}

export function waitingDurationText(submittedAt: string, now: number): string {
  const submittedAtMs = Date.parse(submittedAt);
  if (Number.isNaN(submittedAtMs)) return '-';
  const waitedMs = Math.max(0, now - submittedAtMs);
  const minutes = Math.floor(waitedMs / 60_000);
  if (minutes < 1) return '< 1m';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  const restHours = hours % 24;
  return restHours ? `${days}d ${restHours}h` : `${days}d`;
}

/** 瞬时错误的退避重试：最多 3 次，之后暂停自动刷新 */
export const POLL_ERROR_RETRY_LIMIT = 3;

export function pollBackoffMs(failures: number): number {
  return Math.min(2000 * 2 ** Math.max(0, failures - 1), 8000);
}

/** 每个操作对应的按钮权限（与后端 @Perm 一致） */
export const ACTION_PERMS: Record<TicketAction, PermissionType> = {
  EDIT: 'res:ticket:update',
  WITHDRAW: 'res:ticket:update',
  APPROVE: 'res:ticket:approve',
  REJECT: 'res:ticket:approve',
  RETRY: 'res:ticket:retry',
  // 复用重试的权限码（计划 003 KTD5），真正只放行管理员的限定在服务端
  RESET_ROUNDS: 'res:ticket:retry',
  COPY: 'res:ticket:create',
};

export const ACTION_LABELS: Record<TicketAction, string> = {
  EDIT: 'Edit',
  WITHDRAW: 'Withdraw',
  APPROVE: 'Approve',
  REJECT: 'Reject',
  RETRY: 'Retry Provisioning',
  RESET_ROUNDS: 'Reset Rounds',
  COPY: 'Duplicate as New',
};

/** 各页面展示的操作范围；最终仍以服务端返回的 allowedActions 为准 */
export const PAGE_ACTIONS = {
  mine: ['EDIT', 'WITHDRAW', 'RETRY', 'COPY'],
  approval: ['APPROVE', 'REJECT'],
  track: ['APPROVE', 'REJECT', 'RETRY', 'RESET_ROUNDS'],
  detail: ['APPROVE', 'REJECT', 'EDIT', 'WITHDRAW', 'RETRY', 'RESET_ROUNDS', 'COPY'],
} satisfies Record<string, TicketAction[]>;

export type ActionPage = keyof typeof PAGE_ACTIONS;

/** 只显示服务端允许、且属于当前页面的操作，顺序按页面定义 */
export function visibleActions(allowed: TicketAction[], page: ActionPage): TicketAction[] {
  const allowedSet = new Set(allowed);
  return (PAGE_ACTIONS[page] as TicketAction[]).filter((action) => allowedSet.has(action));
}

export function contentOf(ticket: TicketContent): TicketContent {
  return {
    spec: ticket.spec,
    osImage: ticket.osImage,
    durationDays: ticket.durationDays,
    purpose: ticket.purpose,
  };
}

/** 提交幂等键：打开表单时生成，失败重试保留，成功或内容冲突后更换 */
export function newClientRequestId(): string {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi?.randomUUID) return cryptoApi.randomUUID();
  const bytes = new Uint8Array(16);
  cryptoApi.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** 业务码到界面反应的统一映射（U11）；后端信息已由请求封装弹出，这里只决定后续动作与补充提示 */
export interface BusinessReaction {
  /** 刷新当前数据（列表或详情） */
  refresh: boolean;
  /** 关闭当前弹窗 */
  closeModal: boolean;
  /** 更换提交幂等键 */
  renewRequestId: boolean;
  /** 工单已不可见：详情页展示不存在页面 */
  notFound: boolean;
  /** 补充提示 */
  hint?: string;
}

const KEEP: BusinessReaction = { refresh: false, closeModal: false, renewRequestId: false, notFound: false };

export function businessReaction(code: unknown): BusinessReaction {
  switch (Number(code)) {
    case 2001:
      return { ...KEEP, refresh: true, closeModal: true, notFound: true };
    case 2002:
    case 2003:
    case 2006:
      return { ...KEEP, refresh: true, closeModal: true };
    case 2004:
    case 2005:
      return { ...KEEP, closeModal: true };
    case 2007:
      return {
        ...KEEP,
        renewRequestId: true,
        hint: 'Request payload differs from the previous submission. A new request ID has been generated — please verify and resubmit.',
      };
    case 2009:
      return { ...KEEP, hint: 'Export exceeds the maximum row limit. Narrow your filters and try again.' };
    default:
      // 参数校验失败（422）或网络错误：保留弹窗，便于修改后重试
      return KEEP;
  }
}

/** 导出失败时给用户的提示；2009 统一提示缩小筛选范围 */
export function exportFailureMessage(outcome: Extract<ExportOutcome, { kind: 'error' }>): string {
  return businessReaction(outcome.code).hint ?? outcome.message;
}

export interface WorkerBadge {
  color: string;
  text: string;
  detail?: string;
}

export function workerBadgeOf(worker: WorkerStatus | null | undefined): WorkerBadge {
  if (!worker) return { color: 'default', text: 'Worker Status Unknown' };
  if (worker.online) return { color: 'green', text: 'Worker Online' };
  return {
    color: 'orange',
    text: 'Worker Offline',
    detail: worker.lastSeenAt
      ? `Last heartbeat ${formatToDateTime(worker.lastSeenAt)}`
      : 'No heartbeat recorded',
  };
}

export const WORKER_OFFLINE_PROVISIONING_HINT = 'Provisioning will resume once a worker is back online';

export function formatTimeOrDash(value: string | null | undefined): string {
  return value ? formatToDateTime(value) : '-';
}

const ROUND_TRIGGER_LABELS: Record<string, string> = {
  APPROVAL: 'Triggered on approval',
  MANUAL_RETRY: 'Triggered by manual retry',
};

export function triggerLabel(trigger: string): string {
  return ROUND_TRIGGER_LABELS[trigger] ?? trigger;
}

export function eventLabel(eventType: string): string {
  return EVENT_TYPE_LABELS[eventType] ?? eventType;
}

export function describeEvent(event: EventView): string {
  const detail = (event.detail ?? {}) as Record<string, any>;
  switch (event.eventType) {
    case 'ATTEMPT_FAILED':
      return [detail.errorCode, detail.errorMessage].filter(Boolean).join(': ');
    case 'EXECUTION_FAILED': {
      const reason = [detail.errorCode, detail.errorMessage].filter(Boolean).join(': ');
      return detail.countsTowardLimit === false ? `${reason} (not counted toward retry limit)` : reason;
    }
    case 'ENQUEUE_FAILED':
      return detail.message ? `Reason: ${detail.message}` : '';
    case 'ATTEMPT_STARTED':
      return `Round ${detail.roundNo ?? '-'}, Attempt #${detail.attemptNo ?? '-'}`;
    case 'ATTEMPT_INTERRUPTED':
      return `Attempt #${detail.attemptNo ?? '-'} outcome unknown (worker ${detail.workerId ?? 'unknown'})`;
    case 'RETRY_SCHEDULED':
      return detail.nextRetryAt
        ? `Attempt #${detail.nextAttemptNo ?? '-'} scheduled for ${formatToDateTime(detail.nextRetryAt)}`
        : '';
    case 'ATTEMPT_SUCCEEDED':
      return `Instance ${detail.instanceId ?? '-'}${detail.existing ? ' (reused via idempotency key)' : ''}`;
    case 'PROVISIONED':
      return `Instance ${detail.instanceId ?? '-'} / ${detail.privateIp ?? '-'}`;
    case 'APPROVED':
    case 'REJECTED':
      return detail.comment ? `Comment: ${detail.comment}` : '';
    case 'EXECUTION_QUEUED':
      return `Round ${detail.roundNo ?? '-'}, up to ${detail.maxAttempts ?? '-'} automatic attempts`;
    case 'EXECUTION_REQUEUED':
      return `Previous job state: ${detail.previousJobState ?? '-'}, ${detail.remainingAttempts ?? '-'} attempts remaining`;
    case 'RETRY_REQUESTED':
      return `Started provisioning round ${detail.roundNo ?? '-'}`;
    case 'ROUNDS_RESET':
      return `Reason: ${detail.reason ?? '-'} (round credit ${detail.before?.roundCredit ?? '-'} → ${detail.after?.roundCredit ?? '-'})`;
    default:
      return '';
  }
}

export function isFailureEvent(eventType: string): boolean {
  return FAILURE_EVENTS.has(eventType);
}
