// @vitest-environment happy-dom
import { createApp, defineComponent, h } from 'vue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TicketMeta } from '@/api/resource-ticket/types';
import { APPROVAL_EMPTY_TEXT, approvalEmptyText } from '@/views/resource-ticket/components/approval-empty-text';
import { META_RECOVERY_MESSAGES, useMetaRecovery } from '@/views/resource-ticket/components/useMetaRecovery';
import { useTicketMeta } from '@/views/resource-ticket/components/useTicketMeta';

const { ticketMeta } = vi.hoisted(() => ({ ticketMeta: vi.fn() }));
vi.mock('@/api/resource-ticket', () => ({ ticketMeta }));

const META: TicketMeta = {
  canSubmit: true,
  submitBlockedReason: null,
  scope: 'DEPT',
  maxRounds: 3,
  worker: { online: true, workers: 1, lastSeenAt: '2026-11-27T10:00:00.000Z' },
  departments: [],
  labels: {},
};

/** 在真实组件实例中调用组合函数，使 onMounted 按页面中的时机触发 */
function mountMeta() {
  let state!: ReturnType<typeof useTicketMeta>;
  const app = createApp(
    defineComponent({
      setup() {
        state = useTicketMeta();
        return () => h('div');
      },
    }),
  );
  app.mount(document.createElement('div'));
  return { state, app };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('页面元数据加载（评审修复：失败后可重试）', () => {
  afterEach(() => {
    ticketMeta.mockReset();
  });

  it('首次加载失败进入错误态且不产生未处理的异常；重试成功后清除错误态', async () => {
    ticketMeta.mockRejectedValueOnce(Object.assign(new Error('服务暂不可用'), { code: 500 }));
    ticketMeta.mockResolvedValueOnce(META);
    const { state, app } = mountMeta();
    await flush();

    expect(state.meta.value).toBeUndefined();
    expect(state.metaError.value).toBe(true);
    expect(state.metaLoading.value).toBe(false);

    await state.loadMeta();

    expect(state.metaError.value).toBe(false);
    expect(state.meta.value).toEqual(META);
    expect(ticketMeta).toHaveBeenCalledTimes(2);
    app.unmount();
  });

  it('加载进行中再次触发重试不会重复请求', async () => {
    let resolveMeta!: (meta: TicketMeta) => void;
    ticketMeta.mockImplementationOnce(() => new Promise<TicketMeta>((resolve) => (resolveMeta = resolve)));
    const { state, app } = mountMeta();

    expect(state.metaLoading.value).toBe(true);
    await state.loadMeta();
    expect(ticketMeta).toHaveBeenCalledTimes(1);

    resolveMeta(META);
    await flush();
    expect(state.meta.value).toEqual(META);
    expect(state.metaLoading.value).toBe(false);
    app.unmount();
  });
});

describe('loadMeta 的返回值（计划 002 KTD5）', () => {
  afterEach(() => {
    ticketMeta.mockReset();
  });

  it('加载失败返回 false，成功返回 true', async () => {
    ticketMeta.mockRejectedValueOnce(new Error('服务暂不可用'));
    ticketMeta.mockRejectedValueOnce(new Error('服务暂不可用'));
    ticketMeta.mockResolvedValueOnce(META);
    const { state, app } = mountMeta();
    await flush();

    expect(await state.loadMeta()).toBe(false);
    expect(await state.loadMeta()).toBe(true);
    app.unmount();
  });

  it('加载进行中再次调用立即返回 false，不重复请求', async () => {
    let resolveMeta!: (meta: TicketMeta) => void;
    ticketMeta.mockImplementationOnce(() => new Promise<TicketMeta>((resolve) => (resolveMeta = resolve)));
    const { state, app } = mountMeta();

    expect(await state.loadMeta()).toBe(false);
    expect(ticketMeta).toHaveBeenCalledTimes(1);

    resolveMeta(META);
    await flush();
    expect(state.meta.value).toEqual(META);
    app.unmount();
  });
});

describe('重试后的移焦与播报（计划 002 KTD5）', () => {
  /** 挂到 document.body 的重试入口与成功目标 */
  function mountElements() {
    const entry = document.createElement('button');
    const target = document.createElement('div');
    target.tabIndex = -1;
    document.body.append(entry, target);
    return { entry, target };
  }

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('重试成功：焦点落到第一个存在的成功目标，播报“已加载”，重试期间保留入口', async () => {
    const { entry, target } = mountElements();
    let resolveLoad!: (ok: boolean) => void;
    const loadMeta = vi.fn(() => new Promise<boolean>((resolve) => (resolveLoad = resolve)));
    const recovery = useMetaRecovery({ loadMeta, retryEntry: () => entry, successTargets: [() => null, () => target] });
    entry.focus();

    const pending = recovery.retry();
    expect(recovery.retrying.value).toBe(true);
    expect(recovery.announcement.value).toBe(META_RECOVERY_MESSAGES.loading);
    resolveLoad(true);
    await pending;

    expect(recovery.retrying.value).toBe(false);
    expect(recovery.announcement.value).toBe(META_RECOVERY_MESSAGES.success);
    expect(document.activeElement).toBe(target);
  });

  it('重试仍失败：焦点回到重试入口，播报“失败”', async () => {
    const { entry, target } = mountElements();
    const recovery = useMetaRecovery({
      loadMeta: vi.fn().mockResolvedValue(false),
      retryEntry: () => entry,
      successTargets: [() => target],
    });
    target.focus();

    await recovery.retry();

    expect(recovery.announcement.value).toBe(META_RECOVERY_MESSAGES.failure);
    expect(document.activeElement).toBe(entry);
  });

  it('成功目标都不存在时不抛错，焦点保持原处', async () => {
    const { entry } = mountElements();
    const recovery = useMetaRecovery({
      loadMeta: vi.fn().mockResolvedValue(true),
      retryEntry: () => entry,
      successTargets: [() => null, () => undefined],
    });
    entry.focus();

    await expect(recovery.retry()).resolves.toBeUndefined();

    expect(document.activeElement).toBe(entry);
  });

  it('重试进行中再次点击不会发起第二次加载', async () => {
    const { entry, target } = mountElements();
    let resolveLoad!: (ok: boolean) => void;
    const loadMeta = vi.fn(() => new Promise<boolean>((resolve) => (resolveLoad = resolve)));
    const recovery = useMetaRecovery({ loadMeta, retryEntry: () => entry, successTargets: [() => target] });

    const first = recovery.retry();
    await recovery.retry();
    resolveLoad(true);
    await first;

    expect(loadMeta).toHaveBeenCalledTimes(1);
  });
});

describe('审批队列空态文案（计划 002 R5）', () => {
  it('元数据加载失败时不把空列表说成“暂无待审批的申请”', () => {
    expect(approvalEmptyText(undefined, true)).toBe('Unable to verify approval scope. Please reload.');
  });

  it('元数据尚未返回且没有失败时沿用通用文案', () => {
    expect(approvalEmptyText(undefined, false)).toBe(APPROVAL_EMPTY_TEXT.none);
  });

  it('部门主管（数据范围 DEPT）显示“暂无待审批的申请”，其他范围提示仅部门主管有审批待办', () => {
    expect(approvalEmptyText({ scope: 'DEPT' }, false)).toBe('No requests pending approval');
    expect(approvalEmptyText({ scope: 'ALL' }, false)).toBe('Only department managers have approval tasks');
    expect(approvalEmptyText({ scope: 'SELF' }, false)).toBe('Only department managers have approval tasks');
  });

  it('已有元数据时，失败标记不改变文案（以已加载的范围为准）', () => {
    expect(approvalEmptyText({ scope: 'DEPT' }, true)).toBe(APPROVAL_EMPTY_TEXT.none);
  });
});
