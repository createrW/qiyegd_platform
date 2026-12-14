/**
 * 资源工单接口：沿用生成客户端的函数风格（路径带 /api、request<T>()、末参 options）。
 * 浏览器经 vite 代理访问时 baseURL 为 /api，因此完整路径为 /api/api/res/...，代理去掉一层 /api。
 */
import axios from 'axios';
import qs from 'qs';
import type {
  CreateTicketBody,
  ExportLogView,
  Paged,
  SubmitResult,
  TicketContent,
  TicketDetail,
  TicketFilters,
  TicketMeta,
  TicketQuery,
  TicketView,
} from './types';
import { parseExportResponse, type ExportOutcome } from './export-response';
import { accessToken } from '@/store/runtime';
import { baseApiUrl, request, type RequestOptions } from '@/utils/request';

export * from './types';
export * from './export-response';

const BASE = '/api/res/tickets';

/** 页面元数据：提交资格、worker 状态、轮次上限、部门选项（全部范围） GET /api/res/tickets/meta */
export async function ticketMeta(options?: RequestOptions) {
  return request<TicketMeta>(`${BASE}/meta`, { method: 'GET', ...options });
}

/** 我的申请 GET /api/res/tickets/mine */
export async function ticketMine(params: TicketQuery, options?: RequestOptions) {
  return request<Paged<TicketView>>(`${BASE}/mine`, { method: 'GET', params, ...options });
}

/** 审批队列 GET /api/res/tickets/approvals */
export async function ticketApprovals(params: TicketQuery, options?: RequestOptions) {
  return request<Paged<TicketView>>(`${BASE}/approvals`, { method: 'GET', params, ...options });
}

/** 工单追踪 GET /api/res/tickets */
export async function ticketTrack(params: TicketQuery, options?: RequestOptions) {
  return request<Paged<TicketView>>(BASE, { method: 'GET', params, ...options });
}

/** 工单详情 GET /api/res/tickets/{id} */
export async function ticketDetail(id: number, options?: RequestOptions) {
  return request<TicketDetail>(`${BASE}/${id}`, { method: 'GET', ...options });
}

/** 提交申请 POST /api/res/tickets */
export async function ticketSubmit(body: CreateTicketBody, options?: RequestOptions) {
  return request<SubmitResult>(BASE, { method: 'POST', data: body, ...options });
}

/** 修改申请 PUT /api/res/tickets/{id} */
export async function ticketUpdate(
  id: number,
  body: TicketContent & { version: number },
  options?: RequestOptions,
) {
  return request<TicketView>(`${BASE}/${id}`, { method: 'PUT', data: body, ...options });
}

/** 撤回申请 POST /api/res/tickets/{id}/withdraw */
export async function ticketWithdraw(id: number, body: { version: number }, options?: RequestOptions) {
  return request<TicketView>(`${BASE}/${id}/withdraw`, {
    method: 'POST',
    data: body,
    ...options,
  });
}

/** 同意 POST /api/res/tickets/{id}/approve */
export async function ticketApprove(
  id: number,
  body: { version: number; comment?: string },
  options?: RequestOptions,
) {
  return request<TicketView>(`${BASE}/${id}/approve`, {
    method: 'POST',
    data: body,
    ...options,
  });
}

/** 驳回 POST /api/res/tickets/{id}/reject */
export async function ticketReject(
  id: number,
  body: { version: number; comment: string },
  options?: RequestOptions,
) {
  return request<TicketView>(`${BASE}/${id}/reject`, {
    method: 'POST',
    data: body,
    ...options,
  });
}

/** 手动重试 POST /api/res/tickets/{id}/retry */
export async function ticketRetry(id: number, body: { expectedRound: number }, options?: RequestOptions) {
  return request<TicketView>(`${BASE}/${id}/retry`, { method: 'POST', data: body, ...options });
}

/** 重置轮次（仅管理员，原因必填） POST /api/res/tickets/{id}/reset-rounds */
export async function ticketResetRounds(
  id: number,
  body: { version: number; reason: string },
  options?: RequestOptions,
) {
  return request<TicketView>(`${BASE}/${id}/reset-rounds`, { method: 'POST', data: body, ...options });
}

/** 导出日志（仅全部范围） GET /api/res/tickets/export-logs */
export async function ticketExportLogs(
  params: { page?: number; pageSize?: number },
  options?: RequestOptions,
) {
  return request<Paged<ExportLogView>>(`${BASE}/export-logs`, {
    method: 'GET',
    params,
    ...options,
  });
}

/** 导出 CSV GET /api/res/tickets/export（带鉴权头的 blob 请求） */
export async function ticketExport(filters: TicketFilters): Promise<ExportOutcome> {
  try {
    const response = await axios.get<Blob>(`${baseApiUrl}${BASE}/export`, {
      params: filters,
      paramsSerializer: (params) => qs.stringify(params, { arrayFormat: 'brackets' }),
      responseType: 'blob',
      timeout: 60_000,
      headers: accessToken.value ? { Authorization: `Bearer ${accessToken.value}` } : {},
    });
    return parseExportResponse(
      response.data,
      String(response.headers['content-type'] ?? ''),
      response.headers['content-disposition'] as string | undefined,
    );
  } catch (error: any) {
    const blob: Blob | undefined = error?.response?.data;
    if (blob instanceof Blob)
      return parseExportResponse(blob, String(error.response.headers?.['content-type'] ?? ''));
    return { kind: 'error', code: null, message: error?.message || 'Export failed. Please check your network and try again.' };
  }
}
