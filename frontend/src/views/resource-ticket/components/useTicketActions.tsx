import { ref } from 'vue';
import { message, Modal } from 'ant-design-vue';
import { useRouter } from 'vue-router';
import {
  ACTION_LABELS,
  ACTION_PERMS,
  businessReaction,
  contentOf,
  newClientRequestId,
  osImageLabel,
  specLabel,
  visibleActions,
  type ActionPage,
  type BusinessReaction,
} from './constants';
import { approveSchemas, rejectSchemas, resetRoundsSchemas, ticketContentSchemas } from './ticket-form-schemas';
import type { ActionItem } from '@/components/core/dynamic-table';
import {
  ticketApprove,
  ticketReject,
  ticketResetRounds,
  ticketRetry,
  ticketSubmit,
  ticketUpdate,
  ticketWithdraw,
  type SubmitResult,
  type TicketAction,
  type TicketContent,
  type TicketView,
} from '@/api/resource-ticket';
import { useFormModal } from '@/hooks/useModal/';

export const DETAIL_PATH = '/resource-ticket/detail';

export interface TicketActionHooks {
  /** 数据可能已变化：刷新列表或详情 */
  onChanged: () => unknown;
  /** 工单已不可见（2001），详情页据此展示不存在页面 */
  onNotFound?: () => void;
}

function summaryOf(ticket: TicketView): string {
  return `#${ticket.id} ${ticket.applicantName} · ${specLabel(ticket.spec)} · ${osImageLabel(ticket.osImage)} · ${ticket.durationDays}d`;
}

/**
 * 工单操作弹窗与业务码处理（U11）：同意/驳回/编辑/撤回携带 version，重试携带 expectedRound；
 * 提交表单打开时生成 clientRequestId，失败保留、成功或内容冲突后更换。
 */
export function useTicketActions(hooks: TicketActionHooks) {
  const router = useRouter();
  const [showModal] = useFormModal();
  /** 请求进行中的工单：对应按钮禁用，防止重复点击 */
  const pendingIds = ref<number[]>([]);

  const isPending = (id: number) => pendingIds.value.includes(id);

  function openDetail(ticket: Pick<TicketView, 'id'>) {
    router.push({ path: DETAIL_PATH, query: { id: String(ticket.id) } });
  }

  /** 后端信息已由请求封装提示；这里执行刷新、补充提示等后续动作 */
  async function react(error: any): Promise<BusinessReaction> {
    const reaction = businessReaction(error?.code);
    if (reaction.hint) message.warning(reaction.hint);
    if (reaction.notFound) hooks.onNotFound?.();
    if (reaction.refresh) await hooks.onChanged();
    return reaction;
  }

  /** 弹窗提交：业务码决定关闭弹窗时吞掉错误，否则抛出以保留弹窗（便于修改后重试） */
  async function finishModal(work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (error) {
      if (!(await react(error)).closeModal) throw error;
    }
  }

  /** 请求进行中把工单记为处理中（对应按钮禁用）；错误原样抛出，由调用方决定提示方式与弹窗去留 */
  async function trackPending(id: number, work: () => Promise<void>): Promise<void> {
    pendingIds.value = [...pendingIds.value, id];
    try {
      await work();
    } finally {
      pendingIds.value = pendingIds.value.filter((pendingId) => pendingId !== id);
    }
  }

  async function guarded(id: number, work: () => Promise<void>): Promise<void> {
    if (isPending(id)) return;
    try {
      await trackPending(id, work);
    } catch (error) {
      await react(error);
    }
  }

  function notifySubmitted(result: SubmitResult) {
    message.success({
      duration: 6,
      content: () => (
        <span>
          {result.replayed ? 'Duplicate request detected — returning existing ticket' : `Request #${result.ticket.id} submitted and awaiting manager approval`}
          <a class="ml-2" onClick={() => openDetail(result.ticket)}>
            View Details
          </a>
        </span>
      ),
    });
  }

  async function openSubmit(prefill?: TicketContent, title = 'New Request') {
    let clientRequestId = newClientRequestId();
    const [formRef] = await showModal<TicketContent>({
      modalProps: {
        title,
        width: 640,
        okText: 'Submit',
        onFinish: async (values) => {
          try {
            const result = await ticketSubmit({ ...contentOf(values), clientRequestId });
            clientRequestId = newClientRequestId();
            notifySubmitted(result);
            await hooks.onChanged();
          } catch (error) {
            const reaction = await react(error);
            if (reaction.renewRequestId) clientRequestId = newClientRequestId();
            if (!reaction.closeModal) throw error;
          }
        },
      },
      formProps: { labelWidth: 120, schemas: ticketContentSchemas },
    });
    if (prefill) formRef?.setFieldsValue(contentOf(prefill));
  }

  async function openEdit(ticket: TicketView) {
    const [formRef] = await showModal<TicketContent>({
      modalProps: {
        title: `Edit Request #${ticket.id}`,
        width: 640,
        okText: 'Save',
        onFinish: (values) =>
          finishModal(async () => {
            await ticketUpdate(ticket.id, { ...contentOf(values), version: ticket.version });
            message.success('Request updated');
            await hooks.onChanged();
          }),
      },
      formProps: { labelWidth: 120, schemas: ticketContentSchemas },
    });
    formRef?.setFieldsValue(contentOf(ticket));
  }

  function confirmWithdraw(ticket: TicketView) {
    Modal.confirm({
      title: `Withdraw Request #${ticket.id}?`,
      content: 'Withdrawing closes this ticket permanently. You can use "Duplicate as New" later if you still need this VM.',
      okText: 'Confirm Withdraw',
      okType: 'danger',
      cancelText: 'Cancel',
      onOk: () =>
        guarded(ticket.id, async () => {
          await ticketWithdraw(ticket.id, { version: ticket.version });
          message.success('Request withdrawn');
          await hooks.onChanged();
        }),
    });
  }

  async function openApprove(ticket: TicketView) {
    await showModal<{ comment?: string }>({
      modalProps: {
        title: `Approve Request ${summaryOf(ticket)}`,
        width: 600,
        okText: 'Approve',
        onFinish: (values) =>
          finishModal(async () => {
            await ticketApprove(ticket.id, { version: ticket.version, comment: values.comment?.trim() || undefined });
            message.success('Approved — provisioning job enqueued');
            await hooks.onChanged();
          }),
      },
      formProps: { labelWidth: 110, schemas: approveSchemas },
    });
  }

  async function openReject(ticket: TicketView) {
    await showModal<{ comment: string }>({
      modalProps: {
        title: `Reject Request ${summaryOf(ticket)}`,
        width: 600,
        okText: 'Reject',
        okButtonProps: { danger: true },
        onFinish: (values) =>
          finishModal(async () => {
            await ticketReject(ticket.id, { version: ticket.version, comment: values.comment.trim() });
            message.success('Request rejected');
            await hooks.onChanged();
          }),
      },
      formProps: { labelWidth: 130, schemas: rejectSchemas },
    });
  }

  function confirmRetry(ticket: TicketView) {
    Modal.confirm({
      title: `Retry Provisioning #${ticket.id}?`,
      content: `This will start provisioning round ${ticket.currentRound + 1} (up to ${ticket.roundLimit} rounds). Provider calls are idempotent per ticket, so an existing VM will never be duplicated.`,
      okText: 'Confirm Retry',
      cancelText: 'Cancel',
      onOk: () =>
        guarded(ticket.id, async () => {
          await ticketRetry(ticket.id, { expectedRound: ticket.currentRound });
          message.success('Retry queued — check provisioning progress shortly');
          await hooks.onChanged();
        }),
    });
  }

  async function openResetRounds(ticket: TicketView) {
    await showModal<{ reason: string }>({
      modalProps: {
        title: `Reset Rounds ${summaryOf(ticket)}`,
        width: 600,
        okText: 'Confirm Reset',
        onFinish: (values) =>
          finishModal(() =>
            trackPending(ticket.id, async () => {
              await ticketResetRounds(ticket.id, { version: ticket.version, reason: values.reason.trim() });
              message.success(`Retry quota reset (+${ticket.maxRounds} rounds). Click "Retry Provisioning" to continue.`);
              await hooks.onChanged();
            }),
          ),
      },
      formProps: { labelWidth: 115, schemas: resetRoundsSchemas },
    });
  }

  function copyTicket(ticket: TicketView) {
    return openSubmit(contentOf(ticket), `Duplicate as New (from #${ticket.id})`);
  }

  function runAction(action: TicketAction, ticket: TicketView) {
    switch (action) {
      case 'EDIT':
        return openEdit(ticket);
      case 'WITHDRAW':
        return confirmWithdraw(ticket);
      case 'APPROVE':
        return openApprove(ticket);
      case 'REJECT':
        return openReject(ticket);
      case 'RETRY':
        return confirmRetry(ticket);
      case 'RESET_ROUNDS':
        return openResetRounds(ticket);
      case 'COPY':
        return copyTicket(ticket);
    }
  }

  /** 表格行操作：详情 + 服务端允许且属于当前页面的操作 */
  function rowActions(ticket: TicketView, page: ActionPage): ActionItem[] {
    return [
      {
        label: 'Details',
        auth: { perm: 'res:ticket:read', effect: 'delete' },
        onClick: () => openDetail(ticket),
      },
      ...visibleActions(ticket.allowedActions, page).map<ActionItem>((action) => ({
        label: ACTION_LABELS[action],
        color: action === 'REJECT' || action === 'WITHDRAW' ? 'red' : undefined,
        disabled: isPending(ticket.id),
        auth: { perm: ACTION_PERMS[action], effect: 'delete' },
        onClick: () => runAction(action, ticket),
      })),
    ];
  }

  return {
    pendingIds,
    isPending,
    openDetail,
    openSubmit,
    openEdit,
    confirmWithdraw,
    openApprove,
    openReject,
    confirmRetry,
    openResetRounds,
    copyTicket,
    runAction,
    rowActions,
  };
}
