<template>
  <a-empty v-if="!rounds.length" description="尚未开始开通" />
  <div v-else class="flex flex-col gap-3">
    <a-card v-for="round in rounds" :key="round.id" size="small">
      <template #title>
        <div class="flex flex-wrap items-center gap-2">
          <span>第 {{ round.roundNo }} 轮</span>
          <span class="text-xs font-normal text-gray-500">{{ triggerLabel(round.trigger) }}（{{ round.triggeredByName }}）</span>
          <a-tag :color="executionStatusMeta(round.status).color" class="!mr-0">
            {{ executionStatusMeta(round.status).label }}
          </a-tag>
        </div>
      </template>
      <template #extra>
        <span class="text-xs text-gray-500">失败 {{ round.failedAttempts }} / 最多 {{ round.maxAttempts }} 次</span>
      </template>
      <a-descriptions size="small" :column="{ xs: 1, sm: 2, lg: 3 }">
        <a-descriptions-item label="入队时间">{{ formatTime(round.queuedAt) }}</a-descriptions-item>
        <a-descriptions-item label="开始时间">{{ formatTime(round.startedAt) }}</a-descriptions-item>
        <a-descriptions-item label="结束时间">{{ formatTime(round.finishedAt) }}</a-descriptions-item>
        <a-descriptions-item v-if="round.status === 'RETRY_WAIT'" label="下次自动重试">
          {{ formatTime(round.nextRetryAt) }}
        </a-descriptions-item>
        <a-descriptions-item v-if="round.lastErrorCode" label="最近错误" :span="3">
          <span class="text-red-500 break-all">{{ round.lastErrorCode }}：{{ round.lastErrorMessage }}</span>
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
          <template v-else-if="column.key === 'startedAt'">{{ formatTime(record.startedAt) }}</template>
          <template v-else-if="column.key === 'durationMs'">
            {{ record.durationMs === null ? '-' : `${record.durationMs} ms` }}
          </template>
          <template v-else-if="column.key === 'result'">
            <span v-if="record.errorCode" class="text-red-500 break-all">
              {{ record.errorCode }}：{{ record.errorMessage }}
            </span>
            <span v-else-if="record.providerInstanceId" class="break-all">实例 {{ record.providerInstanceId }}</span>
            <span v-else class="text-gray-400">-</span>
          </template>
        </template>
      </a-table>
    </a-card>
  </div>
</template>

<script setup lang="ts">
  import { computed } from 'vue';
  import { attemptStatusMeta, executionStatusMeta, triggerLabel } from './constants';
  import type { ExecutionView } from '@/api/resource-ticket';
  import { formatToDateTime } from '@/utils/dateUtil';

  defineOptions({ name: 'ExecutionRounds' });

  const props = defineProps<{ executions: ExecutionView[] }>();

  /** 最新一轮在最上方 */
  const rounds = computed(() => [...(props.executions ?? [])].sort((a, b) => b.roundNo - a.roundNo));

  const attemptColumns = [
    { title: '次序', dataIndex: 'attemptNo', key: 'attemptNo', width: 64 },
    { title: '状态', dataIndex: 'status', key: 'status', width: 90 },
    { title: '开始时间', dataIndex: 'startedAt', key: 'startedAt', width: 170 },
    { title: '耗时', dataIndex: 'durationMs', key: 'durationMs', width: 100 },
    { title: '结果 / 错误', dataIndex: 'errorCode', key: 'result' },
    { title: '执行者', dataIndex: 'workerId', key: 'workerId', width: 200, ellipsis: true },
  ];

  const formatTime = (value: string | null) => (value ? formatToDateTime(value) : '-');
</script>
