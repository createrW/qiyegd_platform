<template>
  <a-empty v-if="!rounds.length" description="Provisioning has not started yet" />
  <div v-else class="flex flex-col gap-3">
    <a-card v-for="round in rounds" :key="round.id" size="small">
      <template #title>
        <div class="flex flex-wrap items-center gap-2">
          <span>Round {{ round.roundNo }}</span>
          <span class="text-xs font-normal text-gray-500">{{ triggerLabel(round.trigger) }} ({{ round.triggeredByName }})</span>
          <a-tag :color="executionStatusMeta(round.status).color" class="!mr-0">
            {{ executionStatusMeta(round.status).label }}
          </a-tag>
        </div>
      </template>
      <template #extra>
        <span class="text-xs text-gray-500">{{ round.failedAttempts }} failed / max {{ round.maxAttempts }} attempts</span>
      </template>
      <a-descriptions size="small" :column="{ xs: 1, sm: 2, lg: 3 }">
        <a-descriptions-item label="Queued At">{{ formatTimeOrDash(round.queuedAt) }}</a-descriptions-item>
        <a-descriptions-item label="Started At">{{ formatTimeOrDash(round.startedAt) }}</a-descriptions-item>
        <a-descriptions-item label="Finished At">{{ formatTimeOrDash(round.finishedAt) }}</a-descriptions-item>
        <a-descriptions-item v-if="round.status === 'RETRY_WAIT'" label="Next Auto-Retry">
          {{ formatTimeOrDash(round.nextRetryAt) }}
        </a-descriptions-item>
        <a-descriptions-item v-if="round.lastErrorCode" label="Last Error" :span="3">
          <span class="text-red-500 break-words">{{ round.lastErrorCode }}: {{ round.lastErrorMessage }}</span>
        </a-descriptions-item>
      </a-descriptions>
      <a-table
        class="mt-2"
        size="small"
        row-key="id"
        :columns="attemptColumns"
        :data-source="round.attempts"
        :pagination="false"
        :scroll="{ x: 760 }"
      >
        <template #bodyCell="{ column, record }">
          <template v-if="column.key === 'status'">
            <a-tag :color="attemptStatusMeta(record.status).color" class="!mr-0">
              {{ attemptStatusMeta(record.status).label }}
            </a-tag>
          </template>
          <template v-else-if="column.key === 'startedAt'">{{ formatTimeOrDash(record.startedAt) }}</template>
          <template v-else-if="column.key === 'durationMs'">
            {{ record.durationMs === null ? '-' : `${record.durationMs} ms` }}
          </template>
          <template v-else-if="column.key === 'result'">
            <span v-if="record.errorCode" class="text-red-500 break-words">
              {{ record.errorCode }}: {{ record.errorMessage }}
            </span>
            <span v-else-if="record.providerInstanceId" class="break-words">Instance {{ record.providerInstanceId }}</span>
            <span v-else class="text-gray-400">-</span>
          </template>
        </template>
      </a-table>
    </a-card>
  </div>
</template>

<script setup lang="ts">
  import { computed } from 'vue';
  import { attemptStatusMeta, executionStatusMeta, formatTimeOrDash, triggerLabel } from './constants';
  import type { ExecutionView } from '@/api/resource-ticket';

  defineOptions({ name: 'ExecutionRounds' });

  const props = defineProps<{ executions: ExecutionView[] }>();

  /** 最新一轮在最上方 */
  const rounds = computed(() => [...(props.executions ?? [])].sort((a, b) => b.roundNo - a.roundNo));

  const attemptColumns = [
    { title: '#', dataIndex: 'attemptNo', key: 'attemptNo', width: 64 },
    { title: 'Status', dataIndex: 'status', key: 'status', width: 110 },
    { title: 'Started At', dataIndex: 'startedAt', key: 'startedAt', width: 170 },
    { title: 'Duration', dataIndex: 'durationMs', key: 'durationMs', width: 100 },
    { title: 'Outcome / Error', dataIndex: 'errorCode', key: 'result' },
    { title: 'Worker ID', dataIndex: 'workerId', key: 'workerId', width: 200, ellipsis: true },
  ];
</script>
