import { OS_IMAGE_OPTIONS, SPEC_OPTIONS } from './constants';
import type { TicketContent } from '@/api/resource-ticket';
import type { FormSchema } from '@/components/core/schema-form/';

/** 申请表单：规格与镜像下拉选择、天数 1–90、用途 5–500 字（与后端 DTO 一致） */
export const ticketContentSchemas: FormSchema<TicketContent>[] = [
  {
    field: 'spec',
    component: 'Select',
    label: '规格',
    rules: [{ required: true, message: '请选择规格' }],
    componentProps: {
      options: SPEC_OPTIONS,
      placeholder: '请选择规格',
      getPopupContainer: () => document.body,
    },
  },
  {
    field: 'osImage',
    component: 'Select',
    label: '操作系统镜像',
    rules: [{ required: true, message: '请选择操作系统镜像' }],
    componentProps: {
      options: OS_IMAGE_OPTIONS,
      placeholder: '请选择镜像',
      getPopupContainer: () => document.body,
    },
  },
  {
    field: 'durationDays',
    component: 'InputNumber',
    label: '使用天数',
    defaultValue: 7,
    rules: [
      { required: true, type: 'number', message: '请填写使用天数' },
      { type: 'number', min: 1, max: 90, message: '使用天数需在 1～90 天之间' },
    ],
    componentProps: { min: 1, max: 90, precision: 0, addonAfter: '天', class: 'w-full' },
  },
  {
    field: 'purpose',
    component: 'InputTextArea',
    label: '用途说明',
    rules: [
      { required: true, whitespace: true, message: '请填写用途说明' },
      { min: 5, max: 500, message: '用途说明需为 5～500 个字符' },
    ],
    componentProps: {
      rows: 4,
      showCount: true,
      maxlength: 500,
      placeholder: '例如：订单服务联调与压测环境，预计使用两周',
    },
  },
];

export const approveSchemas: FormSchema<{ comment?: string }>[] = [
  {
    field: 'comment',
    component: 'InputTextArea',
    label: '审批意见',
    rules: [{ max: 500, message: '审批意见最多 500 个字符' }],
    componentProps: { rows: 3, showCount: true, maxlength: 500, placeholder: '可选' },
  },
];

export const rejectSchemas: FormSchema<{ comment: string }>[] = [
  {
    field: 'comment',
    component: 'InputTextArea',
    label: '驳回意见',
    rules: [
      { required: true, whitespace: true, message: '请填写驳回意见' },
      { min: 2, max: 500, message: '驳回意见需为 2～500 个字符' },
    ],
    componentProps: { rows: 3, showCount: true, maxlength: 500, placeholder: '请说明驳回原因（必填）' },
  },
];

/** 重置轮次（计划 003 U7）：原因必填，写入审计事件，校验与后端一致（去除首尾空白后 2～500 个字符） */
export const resetRoundsSchemas: FormSchema<{ reason: string }>[] = [
  {
    field: 'reason',
    component: 'InputTextArea',
    label: '重置原因',
    rules: [
      { required: true, whitespace: true, message: '请填写重置原因' },
      { min: 2, max: 500, message: '重置原因需为 2～500 个字符' },
    ],
    componentProps: {
      rows: 3,
      showCount: true,
      maxlength: 500,
      placeholder: '例如：云平台配置已修复，确认可以重新开通（必填）',
    },
  },
];
