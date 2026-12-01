<template>
  <span class="inline-flex flex-wrap items-center gap-2" data-testid="worker-status">
    <a-badge :color="badge.color" :text="badge.text" />
    <span v-if="badge.detail" class="text-xs text-gray-500">{{ badge.detail }}</span>
    <a-tag v-if="showProvisioningHint" color="orange" class="!mr-0">
      {{ WORKER_OFFLINE_PROVISIONING_HINT }}
    </a-tag>
  </span>
</template>

<script setup lang="ts">
  import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
  import { WORKER_OFFLINE_PROVISIONING_HINT, workerBadgeOf } from './constants';
  import { ticketMeta, type WorkerStatus } from '@/api/resource-ticket';

  defineOptions({ name: 'WorkerStatusBadge' });

  const props = withDefaults(defineProps<{ provisioning?: boolean; intervalMs?: number }>(), {
    provisioning: false,
    intervalMs: 5000,
  });

  const emit = defineEmits<{ update: [worker: WorkerStatus] }>();

  const worker = ref<WorkerStatus | null>(null);
  let timer: ReturnType<typeof setInterval> | undefined;
  let inFlight = false;
  let disposed = false;
  let controller: AbortController | null = null;

  const badge = computed(() => workerBadgeOf(worker.value));
  const showProvisioningHint = computed(
    () => props.provisioning && worker.value !== null && !worker.value.online,
  );

  function sameStatus(current: WorkerStatus | null, next: WorkerStatus): boolean {
    return (
      current !== null &&
      current.online === next.online &&
      current.workers === next.workers &&
      current.lastSeenAt === next.lastSeenAt
    );
  }

  /** 独立于工单轮询，每 5 秒刷新一次执行器状态；上一次请求未结束时跳过，内容不变时不更新 */
  const refresh = async () => {
    if (disposed || inFlight) return;
    inFlight = true;
    controller?.abort();
    const currentController = new AbortController();
    controller = currentController;
    try {
      const meta = await ticketMeta({ signal: currentController.signal });
      if (disposed || currentController.signal.aborted) return;
      if (sameStatus(worker.value, meta.worker)) return;
      worker.value = meta.worker;
      emit('update', meta.worker);
    } catch {
      // 请求封装已提示错误；保留上一次状态
    } finally {
      if (controller === currentController) controller = null;
      if (!disposed) inFlight = false;
    }
  };

  onMounted(() => {
    refresh();
    timer = setInterval(refresh, props.intervalMs);
  });

  onBeforeUnmount(() => {
    disposed = true;
    if (timer) clearInterval(timer);
    timer = undefined;
    controller?.abort();
    controller = null;
  });
</script>
