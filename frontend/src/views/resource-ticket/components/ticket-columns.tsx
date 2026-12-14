import { Tag, Tooltip } from 'ant-design-vue';
import TicketStatusTag from './TicketStatusTag.vue';
import {
  DEFAULT_EXPIRY_WARNING_DAYS,
  EXPIRY_TAG_META,
  expiryOf,
  expiryText,
  osImageLabel,
  specLabel,
  TICKET_STATUS_OPTIONS,
} from './constants';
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
  /** 显示“到期”列（审批队列都是待审批的工单，关闭） */
  showExpiry?: boolean;
  /** 到期提醒天数：取自 /meta，以函数传入，元数据加载后单元格随之重新渲染 */
  expiryWarningDays?: () => number | undefined;
}

/** 列表页公共列；筛选字段与后端 TicketFilterDto 一致 */
export function ticketColumns(options: TicketColumnOptions): TicketColumn[] {
  const columns: TicketColumn[] = [
    {
      title: 'ID',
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
        title: 'Requester',
        dataIndex: 'applicantName',
        searchField: 'applicant',
        width: 115,
        formItemProps: { componentProps: { placeholder: 'Name keyword' } },
      },
      { title: 'Department', dataIndex: 'applicantDeptName', width: 150, hideInSearch: true },
    );
  }

  if (options.departments) {
    columns.push({
      title: 'Department',
      dataIndex: 'applicantDeptId',
      searchField: 'deptId',
      hideInTable: true,
      formItemProps: {
        component: 'Select',
        componentProps: {
          allowClear: true,
          placeholder: 'All departments',
          options: options.departments.map((dept) => ({ label: dept.name, value: dept.id })),
        },
      },
    });
  }

  columns.push(
    {
      title: 'Size',
      dataIndex: 'spec',
      width: 135,
      hideInSearch: true,
      customRender: ({ record }) => specLabel(record.spec),
    },
    {
      title: 'OS Image',
      dataIndex: 'osImage',
      width: 130,
      hideInSearch: true,
      customRender: ({ record }) => osImageLabel(record.osImage),
    },
    { title: 'Days', dataIndex: 'durationDays', width: 70, hideInSearch: true },
    {
      title: 'Purpose',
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
      title: 'Status',
      dataIndex: 'status',
      width: 155,
      hideInSearch: options.statusFilter === false,
      customRender: ({ record }) => <TicketStatusTag status={record.status} />,
      formItemProps: {
        component: 'Select',
        componentProps: { allowClear: true, placeholder: 'All statuses', options: TICKET_STATUS_OPTIONS },
      },
    },
    {
      title: 'Round',
      dataIndex: 'currentRound',
      width: 80,
      hideInSearch: true,
      customRender: ({ record }) =>
        record.currentRound ? `${record.currentRound}/${record.roundLimit}` : '-',
    },
  );

  if (options.showExpiry !== false) {
    columns.push({
      title: 'Expiration',
      dataIndex: 'expiresAt',
      width: 185,
      hideInSearch: true,
      customRender: ({ record }) => {
        if (record.status !== 'PROVISIONED' || !record.expiresAt) return '-';
        const warningDays = options.expiryWarningDays?.() ?? DEFAULT_EXPIRY_WARNING_DAYS;
        const info = expiryOf(record.expiresAt, Date.now(), warningDays);
        const tag = info.state === 'soon' || info.state === 'expired' ? EXPIRY_TAG_META[info.state] : null;
        return (
          <Tooltip title={`Expires at: ${formatToDateTime(record.expiresAt)}`}>
            <span class="whitespace-nowrap" data-testid={`expiry-${record.id}`}>
              {tag ? <Tag color={tag.color}>{tag.label}</Tag> : null}
              {info.state === 'expired' ? null : expiryText(info)}
            </span>
          </Tooltip>
        );
      },
    });
  }

  columns.push(
    {
      title: 'Last Error',
      dataIndex: 'lastErrorCode',
      width: 210,
      hideInSearch: true,
      customRender: ({ record }) =>
        record.lastErrorCode ? (
          <Tooltip title={record.lastErrorMessage}>
            <span class="whitespace-nowrap text-red-500">{record.lastErrorCode}</span>
          </Tooltip>
        ) : (
          '-'
        ),
    },
    {
      title: 'Submitted At',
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
