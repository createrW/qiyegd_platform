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
  return `#${ticket.id} ${ticket.applicantName} · ${specLabel(ticket.spec)} · ${osImageLabel(ticket.osImage)} · ${ticket.durationDays} 天`;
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
          {result.replayed ? '该申请已提交过，返回原工单' : `申请 #${result.ticket.id} 已提交，等待主管审批`}
          <a class="ml-2" onClick={() => openDetail(result.ticket)}>
            查看详情
          </a>
        </span>
      ),
    });
  }

  async function openSubmit(prefill?: TicketContent, title = '新建申请') {
    let clientRequestId = newClientRequestId();
    const [formRef] = await showModal<TicketContent>({
      modalProps: {
        title,
        width: 640,
        okText: '提交',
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
      formProps: { labelWidth: 110, schemas: ticketContentSchemas },
    });
    if (prefill) formRef?.setFieldsValue(contentOf(prefill));
  }

  async function openEdit(ticket: TicketView) {
    const [formRef] = await showModal<TicketContent>({
      modalProps: {
        title: `编辑申请 #${ticket.id}`,
        width: 640,
        okText: '保存',
        onFinish: (values) =>
          finishModal(async () => {
            await ticketUpdate(ticket.id, { ...contentOf(values), version: ticket.version });
            message.success('申请已更新');
            await hooks.onChanged();
          }),
      },
      formProps: { labelWidth: 110, schemas: ticketContentSchemas },
    });
    formRef?.setFieldsValue(contentOf(ticket));
  }

  function confirmWithdraw(ticket: TicketView) {
    Modal.confirm({
      title: `撤回申请 #${ticket.id}？`,
      content: '撤回后工单结束，如需继续可使用“复制再申请”重新提交。',
      okText: '确认撤回',
      okType: 'danger',
      cancelText: '取消',
      onOk: () =>
        guarded(ticket.id, async () => {
          await ticketWithdraw(ticket.id, { version: ticket.version });
          message.success('申请已撤回');
          await hooks.onChanged();
        }),
    });
  }

  async function openApprove(ticket: TicketView) {
    await showModal<{ comment?: string }>({
      modalProps: {
        title: `同意申请 ${summaryOf(ticket)}`,
        width: 600,
        okText: '同意',
        onFinish: (values) =>
          finishModal(async () => {
            await ticketApprove(ticket.id, { version: ticket.version, comment: values.comment?.trim() || undefined });
            message.success('已同意，开通任务已提交');
            await hooks.onChanged();
          }),
      },
      formProps: { labelWidth: 90, schemas: approveSchemas },
    });
  }

  async function openReject(ticket: TicketView) {
    await showModal<{ comment: string }>({
      modalProps: {
        title: `驳回申请 ${summaryOf(ticket)}`,
        width: 600,
        okText: '驳回',
        okButtonProps: { danger: true },
        onFinish: (values) =>
          finishModal(async () => {
            await ticketReject(ticket.id, { version: ticket.version, comment: values.comment.trim() });
            message.success('已驳回');
            await hooks.onChanged();
          }),
      },
      formProps: { labelWidth: 90, schemas: rejectSchemas },
    });
  }

  function confirmRetry(ticket: TicketView) {
    Modal.confirm({
      title: `重试开通 #${ticket.id}？`,
      content: `将发起第 ${ticket.currentRound + 1} 轮开通（最多 ${ticket.roundLimit} 轮）。开通接口按工单幂等，已创建的实例不会重复创建。`,
      okText: '确认重试',
      cancelText: '取消',
      onOk: () =>
        guarded(ticket.id, async () => {
          await ticketRetry(ticket.id, { expectedRound: ticket.currentRound });
          message.success('已发起重试，请稍候查看开通结果');
          await hooks.onChanged();
        }),
    });
  }

  /**
   * 重置轮次（计划 003 U7）：原因必填；请求进行中工单的按钮禁用、弹窗确认按钮带加载态；
   * 版本冲突等业务码沿用 finishModal 的处理（刷新并决定是否关闭弹窗）。重置不自动重试。
   */
  async function openResetRounds(ticket: TicketView) {
    await showModal<{ reason: string }>({
      modalProps: {
        title: `重置轮次 ${summaryOf(ticket)}`,
        width: 600,
        okText: '确认重置',
        onFinish: (values) =>
          finishModal(() =>
            trackPending(ticket.id, async () => {
              await ticketResetRounds(ticket.id, { version: ticket.version, reason: values.reason.trim() });
              message.success(`已重置轮次，可再发起 ${ticket.maxRounds} 轮开通，请点击“重试开通”继续`);
              await hooks.onChanged();
            }),
          ),
      },
      formProps: { labelWidth: 90, schemas: resetRoundsSchemas },
    });
  }

  function copyTicket(ticket: TicketView) {
    return openSubmit(contentOf(ticket), `复制再申请（来自 #${ticket.id}）`);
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
        label: '详情',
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
