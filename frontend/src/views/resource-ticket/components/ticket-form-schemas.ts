import { OS_IMAGE_OPTIONS, SPEC_OPTIONS } from './constants';
import type { TicketContent } from '@/api/resource-ticket';
import type { FormSchema } from '@/components/core/schema-form/';

export const ticketContentSchemas: FormSchema<TicketContent>[] = [
  {
    field: 'spec',
    component: 'Select',
    label: 'Instance Size',
    rules: [{ required: true, message: 'Please select an instance size' }],
    componentProps: {
      options: SPEC_OPTIONS,
      placeholder: 'Select instance size',
      getPopupContainer: () => document.body,
    },
  },
  {
    field: 'osImage',
    component: 'Select',
    label: 'OS Image',
    rules: [{ required: true, message: 'Please select an OS image' }],
    componentProps: {
      options: OS_IMAGE_OPTIONS,
      placeholder: 'Select OS image',
      getPopupContainer: () => document.body,
    },
  },
  {
    field: 'durationDays',
    component: 'InputNumber',
    label: 'Duration',
    defaultValue: 7,
    rules: [
      { required: true, type: 'number', message: 'Please enter duration in days' },
      { type: 'number', min: 1, max: 90, message: 'Duration must be between 1 and 90 days' },
    ],
    componentProps: { min: 1, max: 90, precision: 0, addonAfter: 'days', class: 'w-full' },
  },
  {
    field: 'purpose',
    component: 'InputTextArea',
    label: 'Purpose',
    rules: [
      { required: true, whitespace: true, message: 'Please enter a justification / purpose' },
      { min: 5, max: 500, message: 'Purpose must be between 5 and 500 characters' },
    ],
    componentProps: {
      rows: 4,
      showCount: true,
      maxlength: 500,
      placeholder: 'e.g., Staging environment for order service & payment webhook integration testing',
    },
  },
];

export const approveSchemas: FormSchema<{ comment?: string }>[] = [
  {
    field: 'comment',
    component: 'InputTextArea',
    label: 'Comment',
    rules: [{ max: 500, message: 'Comment cannot exceed 500 characters' }],
    componentProps: { rows: 3, showCount: true, maxlength: 500, placeholder: 'Optional approval note' },
  },
];

export const rejectSchemas: FormSchema<{ comment: string }>[] = [
  {
    field: 'comment',
    component: 'InputTextArea',
    label: 'Rejection Reason',
    rules: [
      { required: true, whitespace: true, message: 'Please provide a rejection reason' },
      { min: 2, max: 500, message: 'Rejection reason must be between 2 and 500 characters' },
    ],
    componentProps: { rows: 3, showCount: true, maxlength: 500, placeholder: 'Explain why this request is rejected (required)' },
  },
];

export const resetRoundsSchemas: FormSchema<{ reason: string }>[] = [
  {
    field: 'reason',
    component: 'InputTextArea',
    label: 'Reset Reason',
    rules: [
      { required: true, whitespace: true, message: 'Please provide a reset reason' },
      { min: 2, max: 500, message: 'Reset reason must be between 2 and 500 characters' },
    ],
    componentProps: {
      rows: 3,
      showCount: true,
      maxlength: 500,
      placeholder: 'e.g., Cloud provider quota restored; cleared for provisioning retry (required)',
    },
  },
];
