import { Tooltip } from 'ant-design-vue';
import TicketStatusTag from './TicketStatusTag.vue';
import { osImageLabel, specLabel, TICKET_STATUS_OPTIONS } from './constants';
import type { TicketView } from '@/api/resource-ticket';
import type { TableColumn } from '@/components/core/dynamic-table';
import type { SchemaFormProps } from '@/components/core/schema-form';
import { formatToDateTime } from '@/utils/dateUtil';

export type TicketColumn = TableColumn<TicketView>;

export interface TicketColumnOptions {
  /** 点击编号打开详情 */
  onOpenDetail: (ticket: TicketView) => void;
  /** 显示申请人、部门与申请人筛选 */
  showApplicant?: boolean;
  /** 显示状态筛选（审批队列固定为待审批时关闭） */
  statusFilter?: boolean;
  /** 部门筛选选项：仅全部范围的调用者传入 */
  departments?: { id: number; name: string }[];
}

/** 列表页公共列；筛选字段与后端 TicketFilterDto 一致 */
export function ticketColumns(options: TicketColumnOptions): TicketColumn[] {
  const columns: TicketColumn[] = [
    {
      title: '编号',
      dataIndex: 'id',
      width: 80,
      hideInSearch: true,
      customRender: ({ record }) => (
        <a data-testid={`ticket-link-${record.id}`} onClick={() => options.onOpenDetail(record)}>
          #{record.id}
        </a>
      ),
    },
  ];

  if (options.showApplicant) {
    columns.push(
      {
        title: '申请人',
        dataIndex: 'applicantName',
        searchField: 'applicant',
        width: 100,
        formItemProps: { componentProps: { placeholder: '姓名关键字' } },
      },
      { title: '申请部门', dataIndex: 'applicantDeptName', width: 140, hideInSearch: true },
    );
  }

  if (options.departments) {
    columns.push({
      title: '部门',
      dataIndex: 'applicantDeptId',
      searchField: 'deptId',
      hideInTable: true,
      formItemProps: {
        component: 'Select',
        componentProps: {
          allowClear: true,
          placeholder: '全部部门',
          options: options.departments.map((dept) => ({ label: dept.name, value: dept.id })),
        },
      },
    });
  }

  columns.push(
    {
      title: '规格',
      dataIndex: 'spec',
      width: 100,
      hideInSearch: true,
      customRender: ({ record }) => specLabel(record.spec),
    },
    {
      title: '镜像',
      dataIndex: 'osImage',
      width: 130,
      hideInSearch: true,
      customRender: ({ record }) => osImageLabel(record.osImage),
    },
    { title: '天数', dataIndex: 'durationDays', width: 70, hideInSearch: true },
    {
      title: '用途说明',
      dataIndex: 'purpose',
      width: 220,
      hideInSearch: true,
      ellipsis: true,
      customRender: ({ record }) => (
        <Tooltip title={record.purpose}>
          <span>{record.purpose}</span>
        </Tooltip>
      ),
    },
    {
      title: '状态',
      dataIndex: 'status',
      width: 110,
      hideInSearch: options.statusFilter === false,
      customRender: ({ record }) => <TicketStatusTag status={record.status} />,
      formItemProps: {
        component: 'Select',
        componentProps: { allowClear: true, placeholder: '全部状态', options: TICKET_STATUS_OPTIONS },
      },
    },
    {
      title: '轮次',
      dataIndex: 'currentRound',
      width: 80,
      hideInSearch: true,
      customRender: ({ record }) =>
        record.currentRound ? `${record.currentRound}/${record.roundLimit}` : '-',
    },
    {
      title: '最近错误',
      dataIndex: 'lastErrorCode',
      width: 190,
      hideInSearch: true,
      customRender: ({ record }) =>
        record.lastErrorCode ? (
          <Tooltip title={record.lastErrorMessage}>
            <span class="text-red-500">{record.lastErrorCode}</span>
          </Tooltip>
        ) : (
          '-'
        ),
    },
    {
      title: '提交时间',
      dataIndex: 'submittedAt',
      searchField: 'submittedRange',
      width: 170,
      customRender: ({ record }) => formatToDateTime(record.submittedAt),
      formItemProps: {
        component: 'RangePicker',
        componentProps: { valueFormat: 'YYYY-MM-DD' },
      },
    },
  );

  return columns;
}

/** 搜索表单属性：日期区间映射为后端筛选字段 submittedFrom / submittedTo（“止”日期包含当天） */
export const TICKET_SEARCH_FORM_PROPS: Partial<SchemaFormProps> = {
  autoSubmitOnEnter: true,
  fieldMapToTime: [['submittedRange', ['submittedFrom', 'submittedTo'], 'YYYY-MM-DD']],
};
