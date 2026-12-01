import { Logger } from '@nestjs/common'

/**
 * 资源工单的结构化日志（计划 003 KTD10）。每条日志是单行：`event=<事件名> k=v ... src=<类名>`。
 *
 * - 固定字段按 RES_LOG_FIXED_FIELDS 的顺序输出，其余白名单字段按字母序附后；值为 undefined 的字段不输出。
 * - 只输出白名单字段。申请人、用途说明、口令、令牌与云厂商原始响应都不在白名单里，传入也会被丢弃。
 * - 值含空白、等号、双引号或反斜杠时加双引号并转义，换行转义为 \n，保证一条日志只占一行；字符串超过 200 字符时截断。
 * - 类名写进消息末尾的 src，因为上游 LoggerService.warn 写入日志文件时会丢掉 context。
 */
export const RES_LOG_FIXED_FIELDS = ['ticketId', 'executionId', 'attemptNo', 'workerId', 'errorCode', 'httpStatus', 'durationMs'] as const

const RES_LOG_EXTRA_FIELDS = [
  'aborted',
  'attemptsMade',
  'creditCapped',
  'deferred',
  'delayMs',
  'errorClass',
  'errorMessage',
  'errors',
  'failed',
  'failures',
  'final',
  'healthy',
  'jobId',
  'limit',
  'op',
  'outcome',
  'pendingCount',
  'providerDriver',
  'quarantined',
  'reason',
  'requeueCount',
  'requeued',
  'retry',
  'roundNo',
  'scanned',
  'state',
  'timeoutMs',
] as const

export type ResLogField = typeof RES_LOG_FIXED_FIELDS[number] | typeof RES_LOG_EXTRA_FIELDS[number]
export type ResLogValue = string | number | boolean | null | undefined
export type ResLogFields = Partial<Record<ResLogField, ResLogValue>>

const SORTED_EXTRA_FIELDS = [...RES_LOG_EXTRA_FIELDS].sort()
const MAX_VALUE_LENGTH = 200

function formatValue(value: Exclude<ResLogValue, undefined>): string {
  if (value === null)
    return 'null'
  if (typeof value !== 'string')
    return String(value)
  const text = value.length > MAX_VALUE_LENGTH ? `${value.slice(0, MAX_VALUE_LENGTH)}…` : value
  if (text !== '' && !/[\s="\\]/.test(text))
    return text
  const escaped = text.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r\n|\r|\n/g, '\\n')
  return `"${escaped}"`
}

/** 拼出一条结构化日志；只遍历白名单，所以调用方多传的字段不会出现在输出里 */
export function formatResLog(event: string, fields: ResLogFields = {}, source?: string): string {
  const values = fields as Record<string, ResLogValue>
  const parts = [`event=${event}`]
  for (const key of [...RES_LOG_FIXED_FIELDS, ...SORTED_EXTRA_FIELDS]) {
    const value = values[key]
    if (value !== undefined)
      parts.push(`${key}=${formatValue(value)}`)
  }
  if (source)
    parts.push(`src=${source}`)
  return parts.join(' ')
}

/** 错误的类别：错误名，带驱动或系统错误码时附在后面（如 Error:ECONNREFUSED），不含错误原文 */
export function errorClassOf(error: unknown): string {
  // 按 name 字段识别而不是 instanceof：别的执行上下文（vm、Jest 沙箱里的 Node 内置模块）抛出的错误不是当前上下文 Error 的实例
  if (typeof error !== 'object' || error === null || typeof (error as { name?: unknown }).name !== 'string')
    return typeof error
  const { name, code } = error as { name: string, code?: unknown }
  return typeof code === 'string' && code !== '' ? `${name}:${code}` : name
}

/** 经 Nest Logger 输出结构化日志的薄封装，每个类各持一个 */
export class ResLog {
  private readonly logger: Logger

  constructor(private readonly source: string) {
    this.logger = new Logger(source)
  }

  info(event: string, fields?: ResLogFields): void {
    this.logger.log(formatResLog(event, fields, this.source))
  }

  warn(event: string, fields?: ResLogFields): void {
    this.logger.warn(formatResLog(event, fields, this.source))
  }

  error(event: string, fields?: ResLogFields): void {
    this.logger.error(formatResLog(event, fields, this.source))
  }
}
