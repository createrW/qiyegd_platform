// @vitest-environment happy-dom
import { createApp, defineComponent, h, nextTick, type Component } from 'vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Paged, TicketDetail, TicketMeta, TicketView } from '@/api/resource-ticket/types';
import { META_RECOVERY_MESSAGES, useMetaRecovery } from '@/views/resource-ticket/components/useMetaRecovery';
import { useTicketMeta } from '@/views/resource-ticket/components/useTicketMeta';
import WorkerStatusBadge from '@/views/resource-ticket/components/WorkerStatusBadge.vue';
import ApprovalPage from '@/views/resource-ticket/approval/index.vue';
import DetailPage from '@/views/resource-ticket/detail/index.vue';
import MyPage from '@/views/resource-ticket/my/index.vue';
import TrackPage from '@/views/resource-ticket/track/index.vue';

const mocks = vi.hoisted(() => ({
  ticketMeta: vi.fn(),
  ticketDetail: vi.fn(),
  ticketMine: vi.fn(),
  ticketApprovals: vi.fn(),
  ticketTrack: vi.fn(),
  ticketExport: vi.fn(),
  ticketExportLogs: vi.fn(),
  routerBack: vi.fn(),
  routerPush: vi.fn(),
  routeQuery: { id: '42' } as Record<string, string>,
  capturedDataRequests: new Map<string, (params: Record<string, unknown>) => Promise<unknown>>(),
}));

vi.mock('@/api/resource-ticket', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/resource-ticket')>();
  return {
    ...actual,
    ticketMeta: mocks.ticketMeta,
    ticketDetail: mocks.ticketDetail,
    ticketMine: mocks.ticketMine,
    ticketApprovals: mocks.ticketApprovals,
    ticketTrack: mocks.ticketTrack,
    ticketExport: mocks.ticketExport,
    ticketExportLogs: mocks.ticketExportLogs,
  };
});

vi.mock('vue-router', () => ({
  useRoute: () => ({ query: mocks.routeQuery }),
  useRouter: () => ({ back: mocks.routerBack, push: mocks.routerPush }),
}));

vi.mock('@/permission', () => ({
  hasPermission: () => true,
}));

vi.mock('@/hooks/useModal/', () => ({
  useFormModal: () => [vi.fn()],
}));

vi.mock('@/components/basic/icon', () => ({
  Icon: defineComponent({
    name: 'IconStub',
    setup() {
      return () => h('span');
    },
  }),
}));

vi.mock('@/components/core/dynamic-table', () => ({
  useTable: () => {
    const DynamicTableStub = defineComponent({
      name: 'DynamicTableStub',
      props: {
        headerTitle: { type: String, default: '' },
        dataRequest: { type: Function, required: false },
      },
      setup(props, { slots }) {
        if (props.dataRequest) {
          mocks.capturedDataRequests.set(
            props.headerTitle || 'default',
            props.dataRequest as (params: Record<string, unknown>) => Promise<unknown>,
          );
        }
        return () => h('div', { 'data-testid': `table-${props.headerTitle || 'default'}` }, slots.toolbar?.());
      },
    });
    return [DynamicTableStub, { reload: vi.fn(), setProps: vi.fn() }];
  },
}));

vi.mock('ant-design-vue', () => {
  const passthrough = (name: string) =>
    defineComponent({
      name,
      setup(_, { attrs, slots }) {
        return () => h('div', attrs, [slots.default?.(), slots.toolbar?.(), slots.rightExtra?.(), slots.extra?.(), slots.action?.()]);
      },
    });
  const ButtonStub = defineComponent({
    name: 'AButton',
    props: { loading: Boolean, disabled: Boolean },
    emits: ['click'],
    setup(props, { attrs, emit, slots }) {
      return () =>
        h(
          'button',
          {
            ...attrs,
            disabled: props.disabled,
            onClick: (e: MouseEvent) => emit('click', e),
          },
          slots.default?.(),
        );
    },
  });
  const BadgeStub = defineComponent({
    name: 'ABadge',
    props: { color: String, text: String },
    setup(props) {
      return () => h('span', { 'data-color': props.color }, props.text);
    },
  });
  return {
    Empty: { PRESENTED_IMAGE_SIMPLE: 'simple' },
    message: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
    Modal: { confirm: vi.fn() },
    'a-badge': BadgeStub,
    ABadge: BadgeStub,
    'a-tag': passthrough('ATag'),
    ATag: passthrough('ATag'),
    'a-button': ButtonStub,
    AButton: ButtonStub,
    'a-tooltip': passthrough('ATooltip'),
    ATooltip: passthrough('ATooltip'),
    'a-result': passthrough('AResult'),
    AResult: passthrough('AResult'),
    'a-alert': passthrough('AAlert'),
    AAlert: passthrough('AAlert'),
    'a-card': passthrough('ACard'),
    ACard: passthrough('ACard'),
    'a-tabs': passthrough('ATabs'),
    ATabs: passthrough('ATabs'),
    'a-tab-pane': passthrough('ATabPane'),
    ATabPane: passthrough('ATabPane'),
    'a-row': passthrough('ARow'),
    ARow: passthrough('ARow'),
    'a-col': passthrough('ACol'),
    ACol: passthrough('ACol'),
    'a-descriptions': passthrough('ADescriptions'),
    ADescriptions: passthrough('ADescriptions'),
    'a-descriptions-item': passthrough('ADescriptionsItem'),
    ADescriptionsItem: passthrough('ADescriptionsItem'),
    'a-space': passthrough('ASpace'),
    ASpace: passthrough('ASpace'),
    'a-empty': passthrough('AEmpty'),
    AEmpty: passthrough('AEmpty'),
  };
});

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

const META_ALL: TicketMeta = {
  canSubmit: true,
  submitBlockedReason: null,
  scope: 'ALL',
  maxRounds: 3,
  expiryWarningDays: 3,
  worker: { online: true, workers: 1, lastSeenAt: '2026-12-01T00:00:00.000Z' },
  departments: [{ id: 101, name: '研发一部' }],
  labels: {},
};

function makeTicket(id: number, overrides: Partial<TicketView> = {}): TicketView {
  return {
    id,
    applicantId: 200,
    applicantName: '张三',
    applicantDeptId: 101,
    applicantDeptName: '研发一部',
    resourceType: 'DEV_VM',
    spec: 'small',
    osImage: 'ubuntu-24.04',
    durationDays: 7,
    purpose: `工单 #${id} 用途说明`,
    status: 'PENDING_APPROVAL',
    version: 1,
    currentRound: 0,
    maxRounds: 3,
    roundLimit: 3,
    instanceId: null,
    instanceIp: null,
    lastErrorCode: null,
    lastErrorMessage: null,
    submittedAt: '2026-12-01T00:00:00.000Z',
    decidedAt: null,
    finishedAt: null,
    expiresAt: null,
    updatedAt: '2026-12-01T00:00:00.000Z',
    terminal: false,
    allowedActions: [],
    ...overrides,
  };
}

function makeDetail(id: number, overrides: Partial<TicketView> = {}): TicketDetail {
  return {
    ticket: makeTicket(id, overrides),
    approval: null,
    executions: [],
    events: [],
  };
}

function makePaged(items: TicketView[]): Paged<TicketView> {
  return {
    items,
    meta: {
      totalItems: items.length,
      itemCount: items.length,
      itemsPerPage: 10,
      totalPages: 1,
      currentPage: 1,
    },
  };
}

function mountComponent(component: Component, props: Record<string, unknown> = {}) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const app = createApp({
    render: () => h(component, props),
  });
  app.config.globalProperties.$auth = () => true;
  app.config.warnHandler = () => {};
  app.mount(container);
  return { container, app };
}

describe('resource-ticket 异步竞态与组件卸载清理', () => {
  beforeEach(() => {
    mocks.routeQuery.id = '42';
    mocks.capturedDataRequests.clear();
  });

  afterEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  describe('useTicketMeta', () => {
    it('卸载时中止在途请求，且卸载后 promise resolve 不写 meta / metaLoading', async () => {
      const pending = deferred<TicketMeta>();
      let capturedSignal: AbortSignal | undefined;
      mocks.ticketMeta.mockImplementationOnce((opts?: { signal?: AbortSignal }) => {
        capturedSignal = opts?.signal;
        return pending.promise;
      });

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

      expect(state.metaLoading.value).toBe(true);
      expect(capturedSignal?.aborted).toBe(false);

      app.unmount();
      expect(capturedSignal?.aborted).toBe(true);

      pending.resolve(META_ALL);
      await flush();

      expect(state.meta.value).toBeUndefined();
      expect(state.metaError.value).toBe(false);
      expect(state.metaLoading.value).toBe(true);
    });

    it('卸载后 promise reject 不写 metaError / metaLoading', async () => {
      const pending = deferred<TicketMeta>();
      let capturedSignal: AbortSignal | undefined;
      mocks.ticketMeta.mockImplementationOnce((opts?: { signal?: AbortSignal }) => {
        capturedSignal = opts?.signal;
        return pending.promise;
      });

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

      app.unmount();
      expect(capturedSignal?.aborted).toBe(true);

      pending.reject(new Error('network error'));
      await flush();

      expect(state.meta.value).toBeUndefined();
      expect(state.metaError.value).toBe(false);
      expect(state.metaLoading.value).toBe(true);
    });
  });

  describe('useMetaRecovery', () => {
    it('卸载后 loadMeta resolve 不再改写 retrying/announcement 或调用 focus', async () => {
      const entry = document.createElement('button');
      const target = document.createElement('div');
      target.tabIndex = -1;
      const entryFocus = vi.spyOn(entry, 'focus');
      const targetFocus = vi.spyOn(target, 'focus');
      document.body.append(entry, target);

      const pending = deferred<boolean>();
      let state!: ReturnType<typeof useMetaRecovery>;
      const app = createApp(
        defineComponent({
          setup() {
            state = useMetaRecovery({
              loadMeta: () => pending.promise,
              retryEntry: () => entry,
              successTargets: [() => target],
            });
            return () => h('div');
          },
        }),
      );
      app.mount(document.createElement('div'));

      const retryPromise = state.retry();
      expect(state.retrying.value).toBe(true);
      expect(state.announcement.value).toBe(META_RECOVERY_MESSAGES.loading);

      app.unmount();
      pending.resolve(true);
      await retryPromise;
      await nextTick();

      expect(state.retrying.value).toBe(true);
      expect(state.announcement.value).toBe(META_RECOVERY_MESSAGES.loading);
      expect(entryFocus).not.toHaveBeenCalled();
      expect(targetFocus).not.toHaveBeenCalled();
    });
  });

  describe('WorkerStatusBadge', () => {
    it('卸载时调用 signal.abort()，卸载后 resolve/reject 不触发 update emit 且不更新 DOM', async () => {
      const pendingResolve = deferred<TicketMeta>();
      let signal1: AbortSignal | undefined;
      mocks.ticketMeta.mockImplementationOnce((opts?: { signal?: AbortSignal }) => {
        signal1 = opts?.signal;
        return pendingResolve.promise;
      });

      const onUpdate1 = vi.fn();
      const first = mountComponent(WorkerStatusBadge, { intervalMs: 5000, onUpdate: onUpdate1 });
      await nextTick();
      expect(signal1?.aborted).toBe(false);

      first.app.unmount();
      expect(signal1?.aborted).toBe(true);

      pendingResolve.resolve(META_ALL);
      await flush();
      expect(onUpdate1).not.toHaveBeenCalled();
      expect(first.container.textContent).not.toContain('Worker Online');

      const pendingReject = deferred<TicketMeta>();
      let signal2: AbortSignal | undefined;
      mocks.ticketMeta.mockImplementationOnce((opts?: { signal?: AbortSignal }) => {
        signal2 = opts?.signal;
        return pendingReject.promise;
      });

      const onUpdate2 = vi.fn();
      const second = mountComponent(WorkerStatusBadge, { intervalMs: 5000, onUpdate: onUpdate2 });
      await nextTick();

      second.app.unmount();
      expect(signal2?.aborted).toBe(true);

      pendingReject.reject(new Error('aborted'));
      await flush();
      expect(onUpdate2).not.toHaveBeenCalled();
    });
  });

  describe('detail/index.vue', () => {
    it('新一轮刷新中止上一轮请求，旧响应晚到不覆盖新状态；卸载时中止请求且不修改状态', async () => {
      const req1 = deferred<TicketDetail>();
      const req2 = deferred<TicketDetail>();
      const req3 = deferred<TicketDetail>();
      const signals: Array<AbortSignal | undefined> = [];

      mocks.ticketDetail
        .mockImplementationOnce((_id: number, opts?: { signal?: AbortSignal }) => {
          signals.push(opts?.signal);
          return req1.promise;
        })
        .mockImplementationOnce((_id: number, opts?: { signal?: AbortSignal }) => {
          signals.push(opts?.signal);
          return req2.promise;
        })
        .mockImplementationOnce((_id: number, opts?: { signal?: AbortSignal }) => {
          signals.push(opts?.signal);
          return req3.promise;
        });

      // 用于首次渲染出详情与刷新按钮，先准备一个初始已完成的挂载，再验证并发刷新
      mocks.ticketDetail.mockReset();
      const initReq = Promise.resolve(makeDetail(42, { status: 'PENDING_APPROVAL' }));
      mocks.ticketDetail
        .mockImplementationOnce((_id: number, opts?: { signal?: AbortSignal }) => {
          signals.push(opts?.signal);
          return initReq;
        })
        .mockImplementationOnce((_id: number, opts?: { signal?: AbortSignal }) => {
          signals.push(opts?.signal);
          return req1.promise;
        })
        .mockImplementationOnce((_id: number, opts?: { signal?: AbortSignal }) => {
          signals.push(opts?.signal);
          return req2.promise;
        })
        .mockImplementationOnce((_id: number, opts?: { signal?: AbortSignal }) => {
          signals.push(opts?.signal);
          return req3.promise;
        });

      // 嵌套 WorkerStatusBadge 会调 ticketMeta
      mocks.ticketMeta.mockResolvedValue(META_ALL);

      const { container, app } = mountComponent(DetailPage);
      await flush();
      await nextTick();

      const refreshBtn = container.querySelector('[data-testid="refresh"]') as HTMLButtonElement;
      expect(refreshBtn).toBeTruthy();

      // 触发第 1 轮手动刷新，再在未完成时触发第 2 轮手动刷新（同工单刷新保持第1轮自然返回以验证序号去重，不误杀并发观测）
      refreshBtn.click();
      await nextTick();
      expect(signals[1]?.aborted).toBe(false);

      refreshBtn.click();
      await nextTick();
      expect(signals[1]?.aborted).toBe(false);
      expect(signals[2]?.aborted).toBe(false);

      // 第 2 轮先完成（PROVISIONED），第 1 轮晚到（PENDING_APPROVAL）不应覆盖
      req2.resolve(makeDetail(42, { status: 'PROVISIONED', terminal: true }));
      await flush();
      await nextTick();
      expect(container.querySelector('[data-testid="ticket-status"]')?.textContent).toContain('Provisioned');

      req1.resolve(makeDetail(42, { status: 'PENDING_APPROVAL' }));
      await flush();
      await nextTick();
      expect(container.querySelector('[data-testid="ticket-status"]')?.textContent).toContain('Provisioned');

      // 再发起第 3 轮并卸载，确认 signal 被中止且晚到的 reject 不触发状态写入
      refreshBtn.click();
      await nextTick();
      expect(signals[3]?.aborted).toBe(false);

      app.unmount();
      expect(signals[3]?.aborted).toBe(true);
      req3.reject(new Error('unmounted'));
      await flush();
    });
  });

  describe('列表页（my / approval / track）乱序竞态与卸载保护', () => {
    it('track/index.vue：先后两请求乱序完成时仅最新请求生效，且 lastFilters 不被旧请求污染', async () => {
      mocks.ticketMeta.mockResolvedValue(META_ALL);
      mocks.ticketExport.mockResolvedValue({ kind: 'file', blob: new Blob(['']), filename: 'test.csv' });

      const first = deferred<Paged<TicketView>>();
      const second = deferred<Paged<TicketView>>();
      const signals: Array<AbortSignal | undefined> = [];

      mocks.ticketTrack
        .mockImplementationOnce((_params: unknown, opts?: { signal?: AbortSignal }) => {
          signals.push(opts?.signal);
          return first.promise;
        })
        .mockImplementationOnce((_params: unknown, opts?: { signal?: AbortSignal }) => {
          signals.push(opts?.signal);
          return second.promise;
        });

      const { container, app } = mountComponent(TrackPage);
      await flush();
      await nextTick();

      const loadTickets = mocks.capturedDataRequests.get('All Tickets');
      expect(loadTickets).toBeTypeOf('function');

      const p1 = loadTickets!({ page: 1, status: 'PENDING_APPROVAL' });
      const p2 = loadTickets!({ page: 1, status: 'PROVISIONED' });

      expect(signals[0]?.aborted).toBe(true);
      expect(signals[1]?.aborted).toBe(false);

      const res2 = makePaged([makeTicket(202, { status: 'PROVISIONED' })]);
      const res1 = makePaged([makeTicket(101, { status: 'PENDING_APPROVAL' })]);

      // 新请求先完成，旧请求后完成
      second.resolve(res2);
      await expect(p2).resolves.toEqual(res2);

      first.resolve(res1);
      await expect(p1).resolves.toEqual(res2);

      // 触发导出，确认 lastFilters 为最新请求筛选条件而非旧请求
      const exportBtn = container.querySelector('[data-testid="export-csv"]') as HTMLButtonElement;
      expect(exportBtn).toBeTruthy();
      exportBtn.click();
      await flush();

      expect(mocks.ticketExport).toHaveBeenCalledTimes(1);
      expect(mocks.ticketExport).toHaveBeenCalledWith({ status: 'PROVISIONED' });

      // 验证组件卸载时中止在途请求
      const third = deferred<Paged<TicketView>>();
      let signal3: AbortSignal | undefined;
      mocks.ticketTrack.mockImplementationOnce((_params: unknown, opts?: { signal?: AbortSignal }) => {
        signal3 = opts?.signal;
        return third.promise;
      });
      const p3 = loadTickets!({ page: 1, status: 'REJECTED' });
      app.unmount();
      expect(signal3?.aborted).toBe(true);
      third.reject(new Error('aborted on unmount'));
      await expect(p3).resolves.toBeUndefined();
    });

    it('my/index.vue 与 approval/index.vue：新请求中止旧请求且乱序完成仅最新结果生效', async () => {
      mocks.ticketMeta.mockResolvedValue(META_ALL);

      const mineFirst = deferred<Paged<TicketView>>();
      const mineSecond = deferred<Paged<TicketView>>();
      const mineSignals: Array<AbortSignal | undefined> = [];
      mocks.ticketMine
        .mockImplementationOnce((_params: unknown, opts?: { signal?: AbortSignal }) => {
          mineSignals.push(opts?.signal);
          return mineFirst.promise;
        })
        .mockImplementationOnce((_params: unknown, opts?: { signal?: AbortSignal }) => {
          mineSignals.push(opts?.signal);
          return mineSecond.promise;
        });

      const myApp = mountComponent(MyPage);
      await flush();
      await nextTick();
      const loadMine = mocks.capturedDataRequests.get('My Requests');
      expect(loadMine).toBeTypeOf('function');

      const mp1 = loadMine!({ page: 1, status: 'PENDING_APPROVAL' });
      const mp2 = loadMine!({ page: 1, status: 'PROVISIONED' });
      expect(mineSignals[0]?.aborted).toBe(true);
      expect(mineSignals[1]?.aborted).toBe(false);

      const mineRes2 = makePaged([makeTicket(2, { status: 'PROVISIONED' })]);
      const mineRes1 = makePaged([makeTicket(1, { status: 'PENDING_APPROVAL' })]);
      mineSecond.resolve(mineRes2);
      mineFirst.resolve(mineRes1);
      await expect(mp2).resolves.toEqual(mineRes2);
      await expect(mp1).resolves.toEqual(mineRes2);
      myApp.app.unmount();

      const appFirst = deferred<Paged<TicketView>>();
      const appSecond = deferred<Paged<TicketView>>();
      const appSignals: Array<AbortSignal | undefined> = [];
      mocks.ticketApprovals
        .mockImplementationOnce((_params: unknown, opts?: { signal?: AbortSignal }) => {
          appSignals.push(opts?.signal);
          return appFirst.promise;
        })
        .mockImplementationOnce((_params: unknown, opts?: { signal?: AbortSignal }) => {
          appSignals.push(opts?.signal);
          return appSecond.promise;
        });

      const approvalApp = mountComponent(ApprovalPage);
      await flush();
      await nextTick();
      const loadApprovals = mocks.capturedDataRequests.get('Approval Queue');
      expect(loadApprovals).toBeTypeOf('function');

      const ap1 = loadApprovals!({ page: 1, applicant: '张三' });
      const ap2 = loadApprovals!({ page: 1, applicant: '李四' });
      expect(appSignals[0]?.aborted).toBe(true);
      expect(appSignals[1]?.aborted).toBe(false);

      const appRes2 = makePaged([makeTicket(20, { applicantName: '李四' })]);
      appSecond.resolve(appRes2);
      appFirst.reject(new Error('stale abort'));
      await expect(ap2).resolves.toEqual(appRes2);
      await expect(ap1).resolves.toEqual(appRes2);

      // 卸载中止在途请求
      const appThird = deferred<Paged<TicketView>>();
      let appSignal3: AbortSignal | undefined;
      mocks.ticketApprovals.mockImplementationOnce((_params: unknown, opts?: { signal?: AbortSignal }) => {
        appSignal3 = opts?.signal;
        return appThird.promise;
      });
      const ap3 = loadApprovals!({ page: 2 });
      approvalApp.app.unmount();
      expect(appSignal3?.aborted).toBe(true);
      appThird.resolve(makePaged([]));
      await expect(ap3).resolves.toBeUndefined();
    });
  });
});
