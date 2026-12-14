<template>
  <div ref="root">
    <MetaLiveRegion :message="announcement" />
    <!-- 用户触发的重试进行中仍保留错误块：入口不卸载，键盘焦点才不会丢 -->
    <a-result
      v-if="!meta && (metaError || retrying)"
      status="warning"
      title="Failed to Load Page Metadata"
      sub-title="Could not fetch data scope and worker health. Check your connection or service status and try again."
      data-testid="meta-error"
    >
      <template #extra>
        <a-button type="primary" :loading="metaLoading" data-testid="meta-retry" @click="retry">Retry</a-button>
      </template>
    </a-result>
    <a-card v-else-if="!meta" :loading="true" :bordered="false" />
    <a-tabs v-else v-model:active-key="activeTab" class="track-tabs" :animated="false">
      <template #rightExtra>
        <WorkerStatusBadge />
      </template>
      <a-tab-pane key="tickets" tab="Tickets">
        <TicketTable
          row-key="id"
          :header-title="scopeTitle"
          :data-request="loadTickets"
          :columns="ticketTableColumns"
          :scroll="{ x: 1800 }"
          :locale="{ emptyText: 'No tickets match the current filters' }"
        >
          <template #toolbar>
            <a-button
              v-if="$auth('res:ticket:export')"
              data-testid="export-csv"
              :loading="exporting"
              :disabled="exporting"
              @click="exportCsv"
            >
              <Icon icon="ant-design:download-outlined" /> Export CSV
            </a-button>
          </template>
        </TicketTable>
      </a-tab-pane>
      <a-tab-pane v-if="meta.scope === 'ALL'" key="exports" tab="Export History">
        <ExportLogTable
          row-key="id"
          header-title="Export History"
          :data-request="loadExportLogs"
          :columns="exportLogColumns"
          :search="false"
          :locale="{ emptyText: 'No export records yet' }"
        />
      </a-tab-pane>
    </a-tabs>
  </div>
</template>

<script setup lang="tsx">
  import { computed, ref } from 'vue';
  import { message } from 'ant-design-vue';
  import { saveAs } from 'file-saver';
  import { pick } from 'lodash-es';
  import MetaLiveRegion from '../components/MetaLiveRegion.vue';
  import WorkerStatusBadge from '../components/WorkerStatusBadge.vue';
  import { exportFailureMessage } from '../components/constants';
  import { ticketColumns, TICKET_SEARCH_FORM_PROPS, type TicketColumn } from '../components/ticket-columns';
  import { useLatestListRequest } from '../components/useLatestListRequest';
  import { useTicketActions } from '../components/useTicketActions';
  import { useMetaRecovery, within } from '../components/useMetaRecovery';
  import { useTicketMeta } from '../components/useTicketMeta';
  import type { LoadDataParams, TableColumn } from '@/components/core/dynamic-table';
  import {
    ticketExport,
    ticketExportLogs,
    ticketTrack,
    type ExportLogView,
    type TicketFilters,
  } from '@/api/resource-ticket';
  import { Icon } from '@/components/basic/icon';
  import { useTable } from '@/components/core/dynamic-table';
  import { formatToDateTime } from '@/utils/dateUtil';

  defineOptions({ name: 'ResourceTicketTrack' });

  const SCOPE_TITLES = { SELF: 'My Tickets', DEPT: 'Department Tickets', ALL: 'All Tickets' } as const;
  const SCOPE_LABELS: Record<string, string> = { SELF: 'Self', DEPT: 'Department', ALL: 'All' };
  const FILTER_KEYS = ['status', 'applicant', 'submittedFrom', 'submittedTo', 'deptId'] as const;

  const [TicketTable, ticketTableInstance] = useTable({ formProps: TICKET_SEARCH_FORM_PROPS });
  const [ExportLogTable, exportLogTableInstance] = useTable();

  const { meta, metaError, metaLoading, loadMeta } = useTicketMeta();

  const root = ref<HTMLElement | null>(null);
  // 恢复后焦点落到当前激活的页签（方向键可切换），回退到其内容面板；不聚焦整个 a-tabs，避免读屏读出整块内容
  const { retrying, announcement, retry } = useMetaRecovery({
    loadMeta,
    retryEntry: within(root, '[data-testid="meta-retry"]'),
    successTargets: [within(root, '.track-tabs [role="tab"][aria-selected="true"]'), within(root, '.track-tabs [role="tabpanel"]')],
  });
  const activeTab = ref('tickets');
  const exporting = ref(false);
  /** 最近一次列表查询的筛选条件：导出与列表保持同一范围、同一筛选 */
  const lastFilters = ref<TicketFilters>({});

  const actions = useTicketActions({ onChanged: () => ticketTableInstance?.reload() });

  const scopeTitle = computed(() => (meta.value ? SCOPE_TITLES[meta.value.scope] : 'Ticket Tracker'));

  const { load: loadTrackTickets } = useLatestListRequest({
    fetcher: (params: LoadDataParams, options) => ticketTrack(params, options),
    onSuccess: (_, params) => {
      lastFilters.value = pick(params, FILTER_KEYS) as TicketFilters;
    },
  });

  const { load: loadLatestExportLogs } = useLatestListRequest({
    fetcher: (params: LoadDataParams, options) => ticketExportLogs(params, options),
  });

  const loadTickets = (params: LoadDataParams) => loadTrackTickets(params);

  const loadExportLogs = (params: LoadDataParams) => loadLatestExportLogs(params);

  const exportCsv = async () => {
    if (exporting.value) return;
    exporting.value = true;
    try {
      const outcome = await ticketExport(lastFilters.value);
      if (outcome.kind === 'file') {
        saveAs(outcome.blob, outcome.filename);
        message.success('CSV export completed');
        if (meta.value?.scope === 'ALL') exportLogTableInstance?.reload();
      } else {
        message.error(exportFailureMessage(outcome));
      }
    } finally {
      exporting.value = false;
    }
  };

  /** 部门筛选只对全部范围（审计员、管理员）显示；列定义在元数据加载后生成 */
  const ticketTableColumns = computed<TicketColumn[]>(() => [
    ...ticketColumns({
      onOpenDetail: actions.openDetail,
      showApplicant: meta.value?.scope !== 'SELF',
      departments: meta.value?.scope === 'ALL' ? meta.value.departments : undefined,
      expiryWarningDays: () => meta.value?.expiryWarningDays,
    }),
    {
      title: 'Actions',
      dataIndex: 'ACTION',
      width: 240,
      fixed: 'right',
      actions: ({ record }) => actions.rowActions(record, 'track'),
    },
  ]);

  const describeFilters = (filters: Record<string, unknown> | null) => {
    if (!filters) return 'None';
    return Object.entries(filters)
      .map(([key, value]) => `${key}=${value}`)
      .join(', ');
  };

  const exportLogColumns: TableColumn<ExportLogView>[] = [
    { title: 'ID', dataIndex: 'id', width: 80 },
    { title: 'Exported By', dataIndex: 'userName', width: 130 },
    {
      title: 'Scope',
      dataIndex: 'scope',
      width: 115,
      customRender: ({ record }) => SCOPE_LABELS[record.scope] ?? record.scope,
    },
    {
      title: 'Filters',
      dataIndex: 'filters',
      ellipsis: true,
      customRender: ({ record }) => describeFilters(record.filters),
    },
    { title: 'Rows', dataIndex: 'rowCount', width: 90 },
    {
      title: 'Exported At',
      dataIndex: 'createdAt',
      width: 180,
      customRender: ({ record }) => formatToDateTime(record.createdAt),
    },
  ];
</script>

<style scoped>
  .track-tabs :deep(.ant-tabs-nav) {
    margin-bottom: 8px;
    padding: 0 12px;
    background: var(--component-background, #fff);
  }
</style>
