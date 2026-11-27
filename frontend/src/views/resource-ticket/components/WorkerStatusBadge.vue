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

  const badge = computed(() => workerBadgeOf(worker.value));
  const showProvisioningHint = computed(
    () => props.provisioning && worker.value !== null && !worker.value.online,
  );

  /** 独立于工单轮询，每 5 秒刷新一次执行器状态 */
  const refresh = async () => {
    try {
      const meta = await ticketMeta();
      worker.value = meta.worker;
      emit('update', meta.worker);
    } catch {
      // 请求封装已提示错误；保留上一次状态
    }
  };

  onMounted(() => {
    refresh();
    timer = setInterval(refresh, props.intervalMs);
  });

  onBeforeUnmount(() => {
    if (timer) clearInterval(timer);
  });
</script>
