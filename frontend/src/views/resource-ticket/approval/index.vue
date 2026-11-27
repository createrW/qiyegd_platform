<template>
  <DynamicTable
    row-key="id"
    header-title="审批队列"
    title-tooltip="本部门其他成员提交、等待审批的申请；同意后系统自动开通。"
    :data-request="loadTableData"
    :columns="columns"
    :scroll="{ x: 1600 }"
    :locale="{ emptyText }"
  />
</template>

<script setup lang="tsx">
  import { computed, onMounted, ref } from 'vue';
  import { ticketColumns, TICKET_SEARCH_FORM_PROPS, type TicketColumn } from '../components/ticket-columns';
  import { useTicketActions } from '../components/useTicketActions';
  import type { LoadDataParams } from '@/components/core/dynamic-table';
  import { ticketApprovals, ticketMeta, type TicketMeta } from '@/api/resource-ticket';
  import { useTable } from '@/components/core/dynamic-table';

  defineOptions({ name: 'ResourceTicketApproval' });

  const [DynamicTable, dynamicTableInstance] = useTable({ formProps: TICKET_SEARCH_FORM_PROPS });
  const meta = ref<TicketMeta>();

  const actions = useTicketActions({ onChanged: () => dynamicTableInstance?.reload() });

  onMounted(async () => {
    meta.value = await ticketMeta();
  });

  /** 部门主管的数据范围为 DEPT；其他角色（例如管理员、审计员）没有审批待办 */
  const emptyText = computed(() =>
    meta.value && meta.value.scope !== 'DEPT' ? '仅部门主管有审批待办' : '暂无待审批的申请',
  );

  const loadTableData = (params: LoadDataParams) => ticketApprovals(params);

  const columns: TicketColumn[] = [
    ...ticketColumns({ onOpenDetail: actions.openDetail, showApplicant: true, statusFilter: false }),
    {
      title: '操作',
      dataIndex: 'ACTION',
      width: 200,
      fixed: 'right',
      actions: ({ record }) => actions.rowActions(record, 'approval'),
    },
  ];
</script>
