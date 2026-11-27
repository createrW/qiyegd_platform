// @vitest-environment happy-dom
import { createApp, defineComponent, h } from 'vue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TicketMeta } from '@/api/resource-ticket/types';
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
