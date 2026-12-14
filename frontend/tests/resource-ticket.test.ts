import { describe, expect, it } from 'vitest';
import { parseExportResponse } from '@/api/resource-ticket/export-response';
import type { EventView, TicketAction, TicketStatus, TicketView } from '@/api/resource-ticket/types';
import {
  ACTION_LABELS,
  ACTION_PERMS,
  businessReaction,
  describeEvent,
  EXPIRY_TAG_META,
  expiryOf,
  expiryText,
  exportFailureMessage,
  failureDescriptionOf,
  newClientRequestId,
  pollIntervalOf,
  sortEvents,
  TICKET_STATUS_META,
  ticketStatusMeta,
  visibleActions,
  waitingDurationText,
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

function ticket(partial: Partial<TicketView>): Pick<TicketView, 'status' | 'currentRound' | 'roundLimit' | 'terminal'> {
  return { status: 'PENDING_APPROVAL', currentRound: 0, roundLimit: 3, terminal: false, ...partial };
}

function failed(
  partial: Partial<TicketView>,
): Pick<TicketView, 'lastErrorCode' | 'lastErrorMessage' | 'currentRound' | 'roundLimit' | 'allowedActions'> {
  return {
    lastErrorCode: 'PROVIDER_UNAVAILABLE',
    lastErrorMessage: '开通接口暂不可用（HTTP 503）',
    currentRound: 1,
    roundLimit: 3,
    allowedActions: ['RETRY'],
    ...partial,
  };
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
    expect(ticketStatusMeta('PROVISION_FAILED')).toEqual({ label: 'Provisioning Failed', color: 'error' });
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

  it('计划 003 KTD3：轮询按有效轮次上限判断，返还的额度让第 3 轮失败后仍保持刷新', () => {
    expect(pollIntervalOf(ticket({ status: 'PROVISION_FAILED', currentRound: 3, roundLimit: 4 }))).toBe(10_000);
    expect(pollIntervalOf(ticket({ status: 'PROVISION_FAILED', currentRound: 4, roundLimit: 4 }))).toBeNull();
  });

  it('计划 003 KTD3/KTD4：失败说明按有效上限给出还能否重试，配置类错误另外提示联系管理员', () => {
    expect(failureDescriptionOf(failed({ currentRound: 1, roundLimit: 3 }))).toBe(
      '开通接口暂不可用（HTTP 503） Click "Retry Provisioning" to start round 2 (up to 3 rounds).',
    );
    expect(failureDescriptionOf(failed({ currentRound: 3, roundLimit: 3, allowedActions: ['COPY'] }))).toBe(
      '开通接口暂不可用（HTTP 503） Maximum retry rounds reached; use "Duplicate as New" if you still need this VM.',
    );
    // 额度为 1：第 3 轮之后仍可重试，上限显示为 4
    expect(failureDescriptionOf(failed({ currentRound: 3, roundLimit: 4 }))).toContain('start round 4 (up to 4 rounds)');
    expect(
      failureDescriptionOf(failed({ lastErrorCode: 'PROVIDER_CONFIG', lastErrorMessage: '开通接口返回配置类错误（HTTP 401）', currentRound: 1, roundLimit: 4 })),
    ).toBe('开通接口返回配置类错误（HTTP 401） Cloud provider configuration error — please contact an administrator; this round does not count toward the retry limit. Click "Retry Provisioning" to start round 2 (up to 4 rounds).');
    expect(failureDescriptionOf(failed({ lastErrorMessage: null, currentRound: 2, roundLimit: 3 }))).toBe('Click "Retry Provisioning" to start round 3 (up to 3 rounds).');
  });

  it('计划 003 U7：轮次用尽时失败说明按当前用户可用的操作区分——管理员提示重置轮次，申请人提示复制再申请，其他人只说明已用尽', () => {
    const exhausted = { currentRound: 3, roundLimit: 3 };
    expect(failureDescriptionOf(failed({ ...exhausted, allowedActions: ['RESET_ROUNDS'] }))).toBe(
      '开通接口暂不可用（HTTP 503） Maximum retry rounds reached; once the underlying issue is resolved, click "Reset Rounds" with a reason to restore retries.',
    );
    expect(failureDescriptionOf(failed({ ...exhausted, allowedActions: ['COPY'] }))).toBe(
      '开通接口暂不可用（HTTP 503） Maximum retry rounds reached; use "Duplicate as New" if you still need this VM.',
    );
    expect(failureDescriptionOf(failed({ ...exhausted, allowedActions: [] }))).toBe('开通接口暂不可用（HTTP 503） Maximum retry rounds reached.');
    // 还能重试、但当前用户没有重试入口（如审计员）：不提示点击按钮
    expect(failureDescriptionOf(failed({ currentRound: 1, roundLimit: 3, allowedActions: [] }))).toBe(
      '开通接口暂不可用（HTTP 503） The requester, department manager, or administrator can start round 2 (up to 3 rounds).',
    );
  });

  it('计划 003 U7：重置轮次的标签、页面范围与时间线说明', () => {
    expect(ACTION_LABELS.RESET_ROUNDS).toBe('Reset Rounds');
    // 管理员在追踪页与详情页操作；我的申请与审批队列不出现
    expect(visibleActions(['RESET_ROUNDS'], 'track')).toEqual(['RESET_ROUNDS']);
    expect(visibleActions(['RETRY', 'RESET_ROUNDS', 'COPY'], 'detail')).toEqual(['RETRY', 'RESET_ROUNDS', 'COPY']);
    expect(visibleActions(['RESET_ROUNDS'], 'mine')).toEqual([]);
    expect(visibleActions(['RESET_ROUNDS'], 'approval')).toEqual([]);

    const reset = {
      ...event(5, 'ROUNDS_RESET'),
      actorType: 'USER' as const,
      detail: { reason: '云平台配置已修复', version: 6, before: { currentRound: 3, roundCredit: 0 }, after: { currentRound: 3, roundCredit: 3 } },
    };
    expect(describeEvent(reset)).toBe('Reason: 云平台配置已修复 (round credit 0 → 3)');
  });

  it('计划 003 KTD6：到期状态按剩余时长计算，剩余天数向上取整；没有到期时间为“无”', () => {
    const DAY = 86_400_000;
    const now = Date.parse('2026-11-28T00:00:00.000Z');
    const at = (offsetMs: number) => new Date(now + offsetMs).toISOString();
    expect(expiryOf(at(7 * DAY), now, 3)).toEqual({ state: 'normal', daysLeft: 7 });
    expect(expiryOf(at(3 * DAY), now, 3)).toEqual({ state: 'soon', daysLeft: 3 });
    expect(expiryOf(at(3 * DAY + 1), now, 3)).toEqual({ state: 'normal', daysLeft: 4 });
    expect(expiryOf(at(1), now, 3)).toEqual({ state: 'soon', daysLeft: 1 });
    expect(expiryOf(at(0), now, 3)).toEqual({ state: 'expired', daysLeft: 0 });
    expect(expiryOf(at(-5 * DAY), now, 3)).toEqual({ state: 'expired', daysLeft: 0 });
    expect(expiryOf(null, now, 3)).toEqual({ state: 'none', daysLeft: null });
    expect(expiryOf('不是时间', now, 3)).toEqual({ state: 'none', daysLeft: null });

    expect(expiryText(expiryOf(at(30 * DAY), now, 3))).toBe('30d left');
    expect(expiryText(expiryOf(at(-1), now, 3))).toBe('Expired');
    expect(expiryText(expiryOf(null, now, 3))).toBe('-');
    expect(EXPIRY_TAG_META).toEqual({ soon: { label: 'Expiring Soon', color: 'orange' }, expired: { label: 'Expired', color: 'red' } });
  });

  it('计划 003 KTD6：到期状态与时区无关——同一时刻的 UTC 与东八区写法、以及进程时区为 UTC 或 Asia/Shanghai 时结果一致', () => {
    const now = Date.parse('2026-11-28T00:00:00.000Z');
    expect(expiryOf('2026-11-30T12:00:00.000+08:00', now, 3)).toEqual(expiryOf('2026-11-30T04:00:00.000Z', now, 3));
    const originalTz = process.env.TZ;
    try {
      const results = ['UTC', 'Asia/Shanghai'].map((tz) => {
        process.env.TZ = tz;
        return expiryOf('2026-11-30T04:00:00.000Z', now, 3);
      });
      expect(results[0]).toEqual({ state: 'soon', daysLeft: 3 });
      expect(results[1]).toEqual(results[0]);
    } finally {
      if (originalTz === undefined) delete process.env.TZ;
      else process.env.TZ = originalTz;
    }
  });

  it('计划 003 KTD7：已等待时长按分钟、小时、天显示，负值（客户端时钟偏慢）按 0 处理', () => {
    const submitted = '2026-11-28T00:00:00.000Z';
    const base = Date.parse(submitted);
    const MINUTE = 60_000;
    const HOUR = 60 * MINUTE;
    expect(waitingDurationText(submitted, base)).toBe('< 1m');
    expect(waitingDurationText(submitted, base + 59_000)).toBe('< 1m');
    expect(waitingDurationText(submitted, base + 59 * MINUTE)).toBe('59m');
    expect(waitingDurationText(submitted, base + HOUR)).toBe('1h');
    expect(waitingDurationText(submitted, base + 25 * HOUR)).toBe('1d 1h');
    expect(waitingDurationText(submitted, base + 48 * HOUR)).toBe('2d');
    expect(waitingDurationText(submitted, base - 5 * MINUTE)).toBe('< 1m');
    expect(waitingDurationText('不是时间', base)).toBe('-');
  });

  it('计划 003 KTD5：重置轮次复用重试的按钮权限码，与后端 @Perm 一致', () => {
    expect(ACTION_PERMS.RESET_ROUNDS).toBe('res:ticket:retry');
    expect(ACTION_PERMS.RESET_ROUNDS).toBe(ACTION_PERMS.RETRY);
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
    expect(describeEvent(failed)).toBe('PROVIDER_TIMEOUT: 调用开通接口超时（5000ms）');
  });

  it('计划 003 KTD4：配置类错误结束的轮次在时间线上注明不计入重试次数，计入上限的轮次不加注', () => {
    const configFailed = {
      ...event(2, 'EXECUTION_FAILED'),
      detail: { errorCode: 'PROVIDER_CONFIG', errorMessage: '开通接口返回配置类错误（HTTP 401）', countsTowardLimit: false, httpStatus: 401 },
    };
    expect(describeEvent(configFailed)).toBe('PROVIDER_CONFIG: 开通接口返回配置类错误（HTTP 401） (not counted toward retry limit)');

    const counted = {
      ...event(3, 'EXECUTION_FAILED'),
      detail: { errorCode: 'PROVIDER_UNAVAILABLE', errorMessage: '开通接口暂不可用（HTTP 503）', countsTowardLimit: true, httpStatus: 503 },
    };
    expect(describeEvent(counted)).toBe('PROVIDER_UNAVAILABLE: 开通接口暂不可用（HTTP 503）');
    // 计划 003 之前写入的事件没有 countsTowardLimit，同样不加注
    const legacy = { ...event(4, 'EXECUTION_FAILED'), detail: { errorCode: 'PROVIDER_UNAVAILABLE', errorMessage: '开通接口暂不可用（HTTP 503）' } };
    expect(describeEvent(legacy)).toBe('PROVIDER_UNAVAILABLE: 开通接口暂不可用（HTTP 503）');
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
    expect(exportFailureMessage(outcome)).toContain('Narrow your filters');

    const broken = await parseExportResponse(new Blob(['<html>']), 'text/html');
    expect(broken).toMatchObject({ kind: 'error', code: null });
  });

  it('worker 徽标：在线绿色“执行器在线”，离线橙色“执行器离线”并给出最近心跳', () => {
    expect(workerBadgeOf({ online: true, workers: 1, lastSeenAt: '2026-11-27T10:00:00.000Z' })).toEqual({ color: 'green', text: 'Worker Online' });
    const offline = workerBadgeOf({ online: false, workers: 0, lastSeenAt: '2026-11-27T10:00:00.000Z' });
    expect(offline.color).toBe('orange');
    expect(offline.text).toBe('Worker Offline');
    expect(offline.detail).toContain('Last heartbeat');
    expect(workerBadgeOf({ online: false, workers: 0, lastSeenAt: null }).detail).toBe('No heartbeat recorded');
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
