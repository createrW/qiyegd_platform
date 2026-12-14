import type { TicketMeta } from '@/api/resource-ticket/types';

export const APPROVAL_EMPTY_TEXT = {
  none: 'No requests pending approval',
  notManager: 'Only department managers have approval tasks',
  metaFailed: 'Unable to verify approval scope. Please reload.',
} as const;

/**
 * 审批队列的空态文案。列表本身不依赖页面元数据，元数据只用来判断当前账号是否为部门主管（数据范围 DEPT）；
 * 元数据加载失败时无法做这个判断，不能把空列表说成“暂无待审批的申请”。
 */
export function approvalEmptyText(meta: Pick<TicketMeta, 'scope'> | undefined, metaFailed: boolean): string {
  if (!meta) return metaFailed ? APPROVAL_EMPTY_TEXT.metaFailed : APPROVAL_EMPTY_TEXT.none;
  return meta.scope === 'DEPT' ? APPROVAL_EMPTY_TEXT.none : APPROVAL_EMPTY_TEXT.notManager;
}
