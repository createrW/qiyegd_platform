import { onMounted, ref } from 'vue';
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

  /** 加载成功返回 true。加载进行中再次调用不会重复请求，立即返回 false（这次调用没有完成加载） */
  async function loadMeta(): Promise<boolean> {
    if (metaLoading.value) return false;
    metaLoading.value = true;
    metaError.value = false;
    try {
      meta.value = await ticketMeta();
      return true;
    } catch {
      metaError.value = true;
      return false;
    } finally {
      metaLoading.value = false;
    }
  }

  onMounted(loadMeta);

  return { meta, metaError, metaLoading, loadMeta };
}
