import { createHash } from 'node:crypto'

/** 参与幂等比对的提交内容白名单（KTD5） */
export interface TicketPayload {
  spec: string
  osImage: string
  durationDays: number
  purpose: string
}

/** 按固定字段顺序规范化后计算 SHA-256；白名单外的字段不参与 */
export function ticketPayloadHash(payload: TicketPayload): string {
  const normalized = JSON.stringify([
    payload.spec,
    payload.osImage,
    Number(payload.durationDays),
    String(payload.purpose ?? '').trim(),
  ])
  return createHash('sha256').update(normalized).digest('hex')
}
