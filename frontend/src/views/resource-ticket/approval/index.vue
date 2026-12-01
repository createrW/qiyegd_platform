<template>
  <div ref="root">
    <MetaLiveRegion :message="announcement" />
    <!-- 页面信息恢复后焦点落到这里；简短的 aria-label 让读屏只读出区域名而不是整张表 -->
    <div tabindex="-1" aria-label="审批队列" data-testid="approval-table-region">
      <DynamicTable
        row-key="id"
        header-title="审批队列"
        title-tooltip="本部门其他成员提交、等待审批的申请；同意后系统自动开通。"
        :data-request="loadTableData"
        :columns="columns"
        :scroll="{ x: 1600 }"
        :locale="{ emptyText }"
      >
        <template #toolbar>
          <a-tooltip
            v-if="metaError || retrying"
            title="未能确认当前账号的审批范围；列表与审批操作不受影响，重新加载后可确认"
          >
            <a-button :loading="metaLoading" data-testid="meta-reload" @click="retry">
              <Icon icon="ant-design:reload-outlined" /> 重新加载
            </a-button>
          </a-tooltip>
        </template>
      </DynamicTable>
    </div>
  </div>
</template>

<script setup lang="tsx">
  import { computed, ref, watch } from 'vue';
  import { approvalEmptyText } from '../components/approval-empty-text';
  import { waitingDurationText } from '../components/constants';
  import MetaLiveRegion from '../components/MetaLiveRegion.vue';
  import { ticketColumns, TICKET_SEARCH_FORM_PROPS, type TicketColumn } from '../components/ticket-columns';
  import { useLatestListRequest } from '../components/useLatestListRequest';
  import { useMetaRecovery, within } from '../components/useMetaRecovery';
  import { useTicketActions } from '../components/useTicketActions';
  import { useTicketMeta } from '../components/useTicketMeta';
  import type { LoadDataParams } from '@/components/core/dynamic-table';
  import { ticketApprovals } from '@/api/resource-ticket';
  import { Icon } from '@/components/basic/icon';
  import { useTable } from '@/components/core/dynamic-table';

  defineOptions({ name: 'ResourceTicketApproval' });

  const [DynamicTable, dynamicTableInstance] = useTable({ formProps: TICKET_SEARCH_FORM_PROPS });
  // 列表与审批操作不依赖元数据，元数据只用来判断当前账号是否为部门主管，决定空态文案
  const { meta, metaError, metaLoading, loadMeta } = useTicketMeta();

  const root = ref<HTMLElement | null>(null);
  const { retrying, announcement, retry } = useMetaRecovery({
    loadMeta,
    retryEntry: within(root, '[data-testid="meta-reload"]'),
    successTargets: [within(root, '[data-testid="approval-table-region"]')],
  });

  const actions = useTicketActions({ onChanged: () => dynamicTableInstance?.reload() });

  const emptyText = computed(() => approvalEmptyText(meta.value, metaError.value || retrying.value));
  // DynamicTable 只在挂载时读取一次 locale，之后的变化要经表格实例的 setProps 传入，否则空态文案停在初始值
  watch(emptyText, (text) => dynamicTableInstance?.setProps({ locale: { emptyText: text } }), { flush: 'post' });

  const { load: loadApprovals } = useLatestListRequest({
    fetcher: (params: LoadDataParams, options) => ticketApprovals(params, options),
  });

  const loadTableData = (params: LoadDataParams) => loadApprovals(params);

  const columns: TicketColumn[] = [
    ...ticketColumns({ onOpenDetail: actions.openDetail, showApplicant: true, statusFilter: false, showExpiry: false }),
    // 计划 003 KTD7：队列由服务端按等待时长排好（等得最久的在前），这里只显示时长，不在当前页内重排
    {
      title: '已等待',
      dataIndex: 'waiting',
      width: 120,
      hideInSearch: true,
      customRender: ({ record }) =>
        record.status === 'PENDING_APPROVAL' ? (
          <span class="whitespace-nowrap" data-testid={`waiting-${record.id}`}>
            {waitingDurationText(record.submittedAt, Date.now())}
          </span>
        ) : (
          '-'
        ),
    },
    {
      title: '操作',
      dataIndex: 'ACTION',
      width: 200,
      fixed: 'right',
      actions: ({ record }) => actions.rowActions(record, 'approval'),
    },
  ];
</script>
