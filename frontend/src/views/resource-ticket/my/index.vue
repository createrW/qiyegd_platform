<template>
  <div ref="root">
    <MetaLiveRegion :message="announcement" />
    <!-- “新建申请”不可用时，页面信息恢复后的焦点回退到这里 -->
    <div tabindex="-1" aria-label="My Requests" data-testid="my-table-region">
      <DynamicTable
        row-key="id"
        header-title="My Requests"
        title-tooltip="Requests are routed to your department manager for approval and provisioned asynchronously once approved."
        :data-request="loadTableData"
        :columns="columns"
        :scroll="{ x: 1600 }"
        :locale="{ emptyText: 'No requests yet. Click &quot;New Request&quot; to submit your first VM ticket.' }"
      >
        <template #toolbar>
          <a-tooltip v-if="metaError || retrying" title="Failed to load submission eligibility. Reload to create a request.">
            <a-button :loading="metaLoading" data-testid="meta-reload" @click="retry">
              <Icon icon="ant-design:reload-outlined" /> Reload
            </a-button>
          </a-tooltip>
          <a-tooltip v-else-if="submitDisabledReason" :title="submitDisabledReason">
            <a-button type="primary" disabled data-testid="new-ticket">
              <Icon icon="ant-design:plus-outlined" /> New Request
            </a-button>
          </a-tooltip>
          <a-button
            v-else-if="canSubmit"
            type="primary"
            data-testid="new-ticket"
            @click="actions.openSubmit()"
          >
            <Icon icon="ant-design:plus-outlined" /> New Request
          </a-button>
        </template>
      </DynamicTable>
    </div>
  </div>
</template>

<script setup lang="tsx">
  import { computed, ref } from 'vue';
  import MetaLiveRegion from '../components/MetaLiveRegion.vue';
  import { ticketColumns, TICKET_SEARCH_FORM_PROPS, type TicketColumn } from '../components/ticket-columns';
  import { useLatestListRequest } from '../components/useLatestListRequest';
  import { useMetaRecovery, within } from '../components/useMetaRecovery';
  import { useTicketActions } from '../components/useTicketActions';
  import { useTicketMeta } from '../components/useTicketMeta';
  import type { LoadDataParams } from '@/components/core/dynamic-table';
  import { ticketMine } from '@/api/resource-ticket';
  import { Icon } from '@/components/basic/icon';
  import { useTable } from '@/components/core/dynamic-table';
  import { hasPermission } from '@/permission';

  defineOptions({ name: 'ResourceTicketMy' });

  const [DynamicTable, dynamicTableInstance] = useTable({ formProps: TICKET_SEARCH_FORM_PROPS });
  const { meta, metaError, metaLoading, loadMeta } = useTicketMeta();

  const root = ref<HTMLElement | null>(null);
  // 恢复后焦点落到“新建申请”；当前账号不能提交（按钮禁用或不显示）时回退到表格区域
  const { retrying, announcement, retry } = useMetaRecovery({
    loadMeta,
    retryEntry: within(root, '[data-testid="meta-reload"]'),
    successTargets: [within(root, '[data-testid="new-ticket"]'), within(root, '[data-testid="my-table-region"]')],
  });

  const actions = useTicketActions({ onChanged: () => dynamicTableInstance?.reload() });

  /** 服务端判定可提交且具备按钮权限时才显示“新建申请” */
  const canSubmit = computed(() => Boolean(meta.value?.canSubmit) && hasPermission('res:ticket:create'));

  /** 无部门（2008）时显示禁用按钮与原因；审计员、管理员（2004）直接隐藏 */
  const submitDisabledReason = computed(() => {
    const reason = meta.value?.submitBlockedReason;
    return meta.value && !meta.value.canSubmit && reason?.code === 2008 ? reason.message : '';
  });

  const { load: loadMine } = useLatestListRequest({
    fetcher: (params: LoadDataParams, options) => ticketMine(params, options),
  });

  const loadTableData = (params: LoadDataParams) => loadMine(params);

  const columns: TicketColumn[] = [
    ...ticketColumns({ onOpenDetail: actions.openDetail, expiryWarningDays: () => meta.value?.expiryWarningDays }),
    {
      title: 'Actions',
      dataIndex: 'ACTION',
      width: 280,
      fixed: 'right',
      actions: ({ record }) => actions.rowActions(record, 'mine'),
    },
  ];
</script>
