/** 导出响应判定（无运行时依赖，供 API 模块与单元测试共用） */

export type ExportOutcome =
  | { kind: 'file'; blob: Blob; filename: string }
  | { kind: 'error'; code: number | null; message: string };

const DEFAULT_EXPORT_NAME = 'resource-tickets.csv';

export function filenameOf(disposition: string | undefined): string {
  const match = disposition?.match(/filename\*?=(?:UTF-8'')?"?([^";]+)"?/i);
  return match ? decodeURIComponent(match[1]) : DEFAULT_EXPORT_NAME;
}

/**
 * 判定导出响应：text/csv 视为文件；其他类型（上游错误响应为 JSON）解析出业务码与信息，调用方不得保存。
 * 上游 request 封装不处理 blob，因此导出单独发请求并在保存前检查类型（KTD13）。
 */
export async function parseExportResponse(
  blob: Blob,
  contentType: string | undefined,
  disposition?: string,
): Promise<ExportOutcome> {
  if (contentType?.toLowerCase().includes('text/csv'))
    return { kind: 'file', blob, filename: filenameOf(disposition) };
  try {
    const body = JSON.parse(await blob.text()) as { code?: number; message?: string };
    return { kind: 'error', code: body.code ?? null, message: body.message || 'Export failed. Please try again later.' };
  } catch {
    return { kind: 'error', code: null, message: 'Export failed: response is not a CSV file.' };
  }
}
