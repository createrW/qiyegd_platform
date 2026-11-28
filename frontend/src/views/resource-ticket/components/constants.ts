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
  PENDING_APPROVAL: { label: '待审批', color: 'blue' },
  REJECTED: { label: '已驳回', color: 'red' },
  WITHDRAWN: { label: '已撤回', color: 'default' },
  PROVISIONING: { label: '开通中', color: 'processing' },
  PROVISIONED: { label: '已开通', color: 'success' },
  PROVISION_FAILED: { label: '开通失败', color: 'error' },
};

export const EXECUTION_STATUS_META: Record<ExecutionStatus, TagMeta> = {
  QUEUED: { label: '排队中', color: 'default' },
  RUNNING: { label: '执行中', color: 'processing' },
  RETRY_WAIT: { label: '等待重试', color: 'warning' },
  SUCCEEDED: { label: '成功', color: 'success' },
  FAILED: { label: '失败', color: 'error' },
};

export const ATTEMPT_STATUS_META: Record<AttemptStatus, TagMeta> = {
  RUNNING: { label: '执行中', color: 'processing' },
  SUCCEEDED: { label: '成功', color: 'success' },
  FAILED: { label: '失败', color: 'error' },
  INTERRUPTED: { label: '中断', color: 'warning' },
};

const UNKNOWN_META: TagMeta = { label: '未知', color: 'default' };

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
  { label: '2 核 4G', value: 'small' },
  { label: '4 核 8G', value: 'medium' },
  { label: '8 核 16G', value: 'large' },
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
  SUBMITTED: '提交申请',
  UPDATED: '修改申请',
  WITHDRAWN: '撤回申请',
  APPROVED: '审批通过',
  REJECTED: '审批驳回',
  RETRY_REQUESTED: '发起重试',
  EXECUTION_QUEUED: '开通任务入队',
  ENQUEUE_FAILED: '入队失败，等待系统对账',
  EXECUTION_REQUEUED: '系统对账补投',
  ATTEMPT_STARTED: '开始尝试开通',
  ATTEMPT_INTERRUPTED: '尝试被中断',
  ATTEMPT_FAILED: '尝试失败',
  RETRY_SCHEDULED: '等待自动重试',
  ATTEMPT_SUCCEEDED: '尝试成功',
  EXECUTION_FAILED: '本轮开通失败',
  PROVISIONED: '开通完成',
  ROUNDS_RESET: '重置轮次',
};

export const ACTOR_TYPE_META: Record<EventView['actorType'], TagMeta> = {
  USER: { label: '用户', color: 'blue' },
  WORKER: { label: '执行器', color: 'purple' },
  SYSTEM: { label: '系统', color: 'orange' },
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
    const round = `第 ${ticket.currentRound + 1} 轮（最多 ${ticket.roundLimit} 轮）`;
    return ticket.allowedActions.includes('RETRY')
      ? `可点击“重试开通”发起${round}。`
      : `申请人、本部门主管或管理员可发起${round}。`;
  }
  const hints = ['已达到最大轮次，不能再重试'];
  if (ticket.allowedActions.includes('RESET_ROUNDS'))
    hints.push('确认问题已解决后可点击“重置轮次”并填写原因，恢复重试');
  if (ticket.allowedActions.includes('COPY')) hints.push('如仍需资源请“复制再申请”');
  return `${hints.join('；')}。`;
}

/** 开通失败时详情页的说明：失败原因、配置类错误的引导与下一步，轮次上限一律用有效上限 */
export function failureDescriptionOf(ticket: FailureTicket): string {
  const configHint =
    ticket.lastErrorCode === PROVIDER_CONFIG_ERROR
      ? '云平台配置有误，请联系管理员；本轮不计入重试次数。'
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

/** 即将到期、已到期的标签：标签本身带文字，不只靠颜色区分 */
export const EXPIRY_TAG_META: Record<'soon' | 'expired', TagMeta> = {
  soon: { label: '即将到期', color: 'orange' },
  expired: { label: '已到期', color: 'red' },
};

/** 剩余天数的文字；已到期时为“已到期” */
export function expiryText(info: ExpiryInfo): string {
  if (info.state === 'none') return '-';
  if (info.state === 'expired') return '已到期';
  return `剩余 ${info.daysLeft} 天`;
}

/**
 * 审批队列的“已等待”时长（计划 003 KTD7）：按提交时间到当前时间计算，小于 0（客户端时钟偏慢）按 0 处理；
 * 不足 1 分钟、按分钟、按小时，满 1 天后显示天数与余下的小时。
 */
export function waitingDurationText(submittedAt: string, now: number): string {
  const submittedAtMs = Date.parse(submittedAt);
  if (Number.isNaN(submittedAtMs)) return '-';
  const waitedMs = Math.max(0, now - submittedAtMs);
  const minutes = Math.floor(waitedMs / 60_000);
  if (minutes < 1) return '不到 1 分钟';
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时`;
  const days = Math.floor(hours / 24);
  const restHours = hours % 24;
  return restHours ? `${days} 天 ${restHours} 小时` : `${days} 天`;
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
  EDIT: '编辑',
  WITHDRAW: '撤回',
  APPROVE: '同意',
  REJECT: '驳回',
  RETRY: '重试开通',
  RESET_ROUNDS: '重置轮次',
  COPY: '复制再申请',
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
        hint: '内容与上次提交不一致，已生成新的提交编号，请确认内容后重新提交',
      };
    case 2009:
      return { ...KEEP, hint: '导出数据超过上限，请缩小筛选范围后重试' };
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

/** worker 状态徽标：在线绿色“执行器在线”，离线橙色“执行器离线”与最近心跳时间 */
export function workerBadgeOf(worker: WorkerStatus | null | undefined): WorkerBadge {
  if (!worker) return { color: 'default', text: '执行器状态未知' };
  if (worker.online) return { color: 'green', text: '执行器在线' };
  return {
    color: 'orange',
    text: '执行器离线',
    detail: worker.lastSeenAt
      ? `最近心跳 ${formatToDateTime(worker.lastSeenAt)}`
      : '尚无心跳记录',
  };
}

export const WORKER_OFFLINE_PROVISIONING_HINT = '开通将在执行器恢复后继续';

/** 时间展示：空值显示为 - */
export function formatTimeOrDash(value: string | null | undefined): string {
  return value ? formatToDateTime(value) : '-';
}

const ROUND_TRIGGER_LABELS: Record<string, string> = { APPROVAL: '审批通过触发', MANUAL_RETRY: '手动重试触发' };

export function triggerLabel(trigger: string): string {
  return ROUND_TRIGGER_LABELS[trigger] ?? trigger;
}

export function eventLabel(eventType: string): string {
  return EVENT_TYPE_LABELS[eventType] ?? eventType;
}

/** 时间线条目的补充说明：失败项给出错误码与信息，便于定位原因 */
export function describeEvent(event: EventView): string {
  const detail = (event.detail ?? {}) as Record<string, any>;
  switch (event.eventType) {
    case 'ATTEMPT_FAILED':
      return [detail.errorCode, detail.errorMessage].filter(Boolean).join('：');
    case 'EXECUTION_FAILED': {
      const reason = [detail.errorCode, detail.errorMessage].filter(Boolean).join('：');
      // 计划 003 KTD4：配置类错误的轮次已返还额度，时间线上注明，避免申请人误以为用掉了一次重试机会
      return detail.countsTowardLimit === false ? `${reason}（本轮不计入重试次数）` : reason;
    }
    case 'ENQUEUE_FAILED':
      return detail.message ? `原因：${detail.message}` : '';
    case 'ATTEMPT_STARTED':
      return `第 ${detail.roundNo ?? '-'} 轮第 ${detail.attemptNo ?? '-'} 次尝试`;
    case 'ATTEMPT_INTERRUPTED':
      return `第 ${detail.attemptNo ?? '-'} 次尝试结果未知（执行者 ${detail.workerId ?? '未知'}）`;
    case 'RETRY_SCHEDULED':
      return detail.nextRetryAt
        ? `预计 ${formatToDateTime(detail.nextRetryAt)} 进行第 ${detail.nextAttemptNo ?? '-'} 次尝试`
        : '';
    case 'ATTEMPT_SUCCEEDED':
      return `实例 ${detail.instanceId ?? '-'}${detail.existing ? '（同一幂等键的已有实例）' : ''}`;
    case 'PROVISIONED':
      return `实例 ${detail.instanceId ?? '-'} / ${detail.privateIp ?? '-'}`;
    case 'APPROVED':
    case 'REJECTED':
      return detail.comment ? `意见：${detail.comment}` : '';
    case 'EXECUTION_QUEUED':
      return `第 ${detail.roundNo ?? '-'} 轮，最多自动尝试 ${detail.maxAttempts ?? '-'} 次`;
    case 'EXECUTION_REQUEUED':
      return `原任务状态 ${detail.previousJobState ?? '-'}，剩余自动尝试 ${detail.remainingAttempts ?? '-'} 次`;
    case 'RETRY_REQUESTED':
      return `发起第 ${detail.roundNo ?? '-'} 轮开通`;
    case 'ROUNDS_RESET':
      return `原因：${detail.reason ?? '-'}（轮次额度 ${detail.before?.roundCredit ?? '-'} → ${detail.after?.roundCredit ?? '-'}）`;
    default:
      return '';
  }
}

export function isFailureEvent(eventType: string): boolean {
  return FAILURE_EVENTS.has(eventType);
}
