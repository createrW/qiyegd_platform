import { onMounted, ref } from 'vue';
import { ticketMeta, type TicketMeta } from '@/api/resource-ticket';

/**
 * 页面元数据（提交资格、数据范围、部门选项、执行器状态）的加载与失败重试。
 * 请求封装在失败时已弹出提示；这里只保留错误态，供页面展示重试入口，避免页面停在加载中。
 */
export function useTicketMeta() {
  const meta = ref<TicketMeta>();
  const metaError = ref(false);
  const metaLoading = ref(false);

  async function loadMeta(): Promise<void> {
    if (metaLoading.value) return;
    metaLoading.value = true;
    metaError.value = false;
    try {
      meta.value = await ticketMeta();
    } catch {
      metaError.value = true;
    } finally {
      metaLoading.value = false;
    }
  }

  onMounted(loadMeta);

  return { meta, metaError, metaLoading, loadMeta };
}
