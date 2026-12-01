import { onBeforeUnmount, onMounted, ref } from 'vue';
import type { TicketMeta } from '@/api/resource-ticket/types';
import { ticketMeta } from '@/api/resource-ticket';

/**
 * 页面元数据（数据范围、提交资格、执行器状态）。
 * 加载失败时进入可重试的错误态，而不是抛出未处理的异常让页面停在加载中（请求封装已弹出错误提示）。
 */
export function useTicketMeta() {
  const meta = ref<TicketMeta>();
  const metaError = ref(false);
  const metaLoading = ref(false);
  let disposed = false;
  let controller: AbortController | null = null;

  /** 加载成功返回 true。加载进行中或组件已卸载时不会重复请求，立即返回 false */
  async function loadMeta(): Promise<boolean> {
    if (disposed || metaLoading.value) return false;
    metaLoading.value = true;
    metaError.value = false;
    controller?.abort();
    const currentController = new AbortController();
    controller = currentController;
    try {
      const data = await ticketMeta({ signal: currentController.signal });
      if (disposed || currentController.signal.aborted) return false;
      meta.value = data;
      return true;
    } catch {
      if (disposed || currentController.signal.aborted) return false;
      metaError.value = true;
      return false;
    } finally {
      if (controller === currentController) controller = null;
      if (!disposed) metaLoading.value = false;
    }
  }

  onMounted(loadMeta);

  onBeforeUnmount(() => {
    disposed = true;
    controller?.abort();
    controller = null;
  });

  return { meta, metaError, metaLoading, loadMeta };
}
