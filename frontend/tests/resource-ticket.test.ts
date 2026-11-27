import { describe, expect, it } from 'vitest';
import { parseExportResponse } from '@/api/resource-ticket/export-response';
import type { EventView, TicketAction, TicketStatus, TicketView } from '@/api/resource-ticket/types';
import {
  businessReaction,
  describeEvent,
  exportFailureMessage,
  newClientRequestId,
  pollIntervalOf,
  sortEvents,
  TICKET_STATUS_META,
  ticketStatusMeta,
  visibleActions,
  workerBadgeOf,
} from '@/views/resource-ticket/components/constants';

const ALL_STATUSES: TicketStatus[] = [
  'PENDING_APPROVAL',
  'REJECTED',
  'WITHDRAWN',
  'PROVISIONING',
  'PROVISIONED',
  'PROVISION_FAILED',
];

function ticket(partial: Partial<TicketView>): Pick<TicketView, 'status' | 'currentRound' | 'maxRounds' | 'terminal'> {
  return { status: 'PENDING_APPROVAL', currentRound: 0, maxRounds: 3, terminal: false, ...partial };
}

function event(id: number, eventType: string, createdAt = '2026-11-27T10:00:00.000Z'): EventView {
  return {
    id,
    eventType,
    fromStatus: null,
    toStatus: null,
    actorType: 'WORKER',
    actorName: 'worker',
    executionId: 1,
    attemptId: null,
    detail: null,
    createdAt,
  };
}

describe('资源工单前端逻辑（U11）', () => {
  it('状态到标签与颜色的映射覆盖全部工单状态，标签互不相同', () => {
    expect(Object.keys(TICKET_STATUS_META).sort()).toEqual([...ALL_STATUSES].sort());
    for (const status of ALL_STATUSES) {
      const meta = ticketStatusMeta(status);
      expect(meta.label).toBeTruthy();
      expect(meta.color).toBeTruthy();
    }
    expect(new Set(ALL_STATUSES.map((status) => ticketStatusMeta(status).label)).size).toBe(ALL_STATUSES.length);
    expect(ticketStatusMeta('PROVISION_FAILED')).toEqual({ label: '开通失败', color: 'error' });
    expect(ticketStatusMeta('SOMETHING_NEW').label).toBe('SOMETHING_NEW');
  });

  it('轮询间隔：开通中 2 秒；待审批与仍可重试的开通失败 10 秒；终态与重试已达上限停止', () => {
    expect(pollIntervalOf(ticket({ status: 'PROVISIONING', currentRound: 1 }))).toBe(2000);
    expect(pollIntervalOf(ticket({ status: 'PENDING_APPROVAL' }))).toBe(10_000);
    expect(pollIntervalOf(ticket({ status: 'PROVISION_FAILED', currentRound: 2 }))).toBe(10_000);
    expect(pollIntervalOf(ticket({ status: 'PROVISION_FAILED', currentRound: 3, terminal: true }))).toBeNull();
    expect(pollIntervalOf(ticket({ status: 'PROVISION_FAILED', currentRound: 3, terminal: false }))).toBeNull();
    for (const status of ['REJECTED', 'WITHDRAWN', 'PROVISIONED'] as TicketStatus[])
      expect(pollIntervalOf(ticket({ status, terminal: true }))).toBeNull();
  });

  it('allowedActions 到按钮：无 RETRY 时不显示重试；有 COPY 时显示复制再申请；顺序按页面定义', () => {
    expect(visibleActions(['EDIT', 'WITHDRAW'], 'mine')).toEqual(['EDIT', 'WITHDRAW']);
    expect(visibleActions(['EDIT', 'WITHDRAW'], 'mine')).not.toContain('RETRY');
    expect(visibleActions(['COPY'], 'mine')).toEqual(['COPY']);
    expect(visibleActions(['RETRY', 'COPY'], 'detail')).toEqual(['RETRY', 'COPY']);
    // 审批队列只显示同意/驳回，即使服务端还允许其他操作
    const allowed: TicketAction[] = ['REJECT', 'APPROVE', 'RETRY'];
    expect(visibleActions(allowed, 'approval')).toEqual(['APPROVE', 'REJECT']);
    expect(visibleActions([], 'track')).toEqual([]);
  });

  it('时间线条目以 id 排序，同一时间戳的事件不乱序', () => {
    const sameTime = '2026-11-27T10:00:00.000Z';
    const sorted = sortEvents([event(12, 'ATTEMPT_SUCCEEDED', sameTime), event(10, 'APPROVED', sameTime), event(11, 'ATTEMPT_STARTED', sameTime)]);
    expect(sorted.map((item) => item.id)).toEqual([10, 11, 12]);
  });

  it('失败事件的说明包含错误码与错误信息', () => {
    const failed = { ...event(1, 'ATTEMPT_FAILED'), detail: { errorCode: 'PROVIDER_TIMEOUT', errorMessage: '调用开通接口超时（5000ms）' } };
    expect(describeEvent(failed)).toBe('PROVIDER_TIMEOUT：调用开通接口超时（5000ms）');
  });

  it('导出响应判定：text/csv 视为文件；JSON 的 2009 返回“缩小筛选范围”提示且不保存', async () => {
    const csv = new Blob(['﻿"工单编号"\r\n'], { type: 'text/csv' });
    const file = await parseExportResponse(csv, 'text/csv; charset=utf-8', 'attachment; filename="resource-tickets-20261127.csv"');
    expect(file).toMatchObject({ kind: 'file', filename: 'resource-tickets-20261127.csv' });

    const json = new Blob([JSON.stringify({ code: 2009, message: '导出数据超过上限，请缩小筛选范围', data: null })], { type: 'application/json' });
    const outcome = await parseExportResponse(json, 'application/json; charset=utf-8');
    expect(outcome.kind).toBe('error');
    if (outcome.kind !== 'error') throw new Error('expected error outcome');
    expect(outcome.code).toBe(2009);
    expect(exportFailureMessage(outcome)).toContain('缩小筛选范围');

    const broken = await parseExportResponse(new Blob(['<html>']), 'text/html');
    expect(broken).toMatchObject({ kind: 'error', code: null });
  });

  it('worker 徽标：在线绿色“执行器在线”，离线橙色“执行器离线”并给出最近心跳', () => {
    expect(workerBadgeOf({ online: true, workers: 1, lastSeenAt: '2026-11-27T10:00:00.000Z' })).toEqual({ color: 'green', text: '执行器在线' });
    const offline = workerBadgeOf({ online: false, workers: 0, lastSeenAt: '2026-11-27T10:00:00.000Z' });
    expect(offline.color).toBe('orange');
    expect(offline.text).toBe('执行器离线');
    expect(offline.detail).toContain('最近心跳');
    expect(workerBadgeOf({ online: false, workers: 0, lastSeenAt: null }).detail).toBe('尚无心跳记录');
  });

  it('业务码反应：2001 展示不存在并刷新；2002/2003/2006 刷新；2004/2005 保持；2007 更换提交编号且保留弹窗', () => {
    expect(businessReaction(2001)).toMatchObject({ notFound: true, refresh: true, closeModal: true });
    for (const code of [2002, 2003, 2006])
      expect(businessReaction(code)).toMatchObject({ refresh: true, closeModal: true, notFound: false });
    for (const code of [2004, 2005])
      expect(businessReaction(code)).toMatchObject({ refresh: false, closeModal: true });
    expect(businessReaction(2007)).toMatchObject({ renewRequestId: true, closeModal: false });
    expect(businessReaction(422)).toMatchObject({ refresh: false, closeModal: false, renewRequestId: false });
  });

  it('提交编号为 UUID v4 且每次生成都不同', () => {
    const first = newClientRequestId();
    const second = newClientRequestId();
    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(first).not.toBe(second);
  });
});
