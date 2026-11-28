import { EntityManager } from 'typeorm'

import { TicketEntity } from '../entities/ticket.entity'
import { ResLog } from '../observability/res-log'
import { isDeadlockOrLockWait, mysqlErrorCode } from './mysql-errors'

export interface DeadlockRetryOptions {
  /** 操作名，只写进 tx.retry 日志 */
  op: string
  /** 最多重试的次数（不含第一次执行），默认 2 */
  retries?: number
  /** 重试前随机退避的区间（毫秒），默认 20–100 */
  minDelayMs?: number
  maxDelayMs?: number
  /** 注入随机数与等待函数，便于单测 */
  random?: () => number
  sleep?: (ms: number) => Promise<void>
}

const log = new ResLog('TransactionRetry')

const defaultSleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

/**
 * 整笔事务遇到 MySQL 死锁（1213）或锁等待超时（1205）时有限次重试（计划 003 KTD9）。
 * 只用于事务内没有外部副作用的场景：命令事务（提交后才入队）与开通结果事务（云厂商调用在事务之外）。
 * 对账单行事务在持有行锁时入队，不能用它。其他错误原样抛出；重试用尽后抛出最后一次的原错误。
 * work 每次调用都必须开启一笔新的事务（例如 `() => em.transaction(...)`）。
 */
export async function withDeadlockRetry<T>(work: () => Promise<T>, options: DeadlockRetryOptions): Promise<T> {
  const retries = options.retries ?? 2
  const minDelayMs = options.minDelayMs ?? 20
  const maxDelayMs = options.maxDelayMs ?? 100
  const random = options.random ?? Math.random
  const sleep = options.sleep ?? defaultSleep
  for (let attempt = 0; ; attempt++) {
    try {
      return await work()
    }
    catch (error) {
      if (attempt >= retries || !isDeadlockOrLockWait(error))
        throw error
      const delayMs = Math.round(minDelayMs + random() * (maxDelayMs - minDelayMs))
      log.warn('tx.retry', { op: options.op, retry: attempt + 1, errorCode: mysqlErrorCode(error), delayMs })
      await sleep(delayMs)
    }
  }
}

/**
 * 在当前事务内对工单行加排他锁（计划 003 KTD9）。worker 侧会写工单相关数据的事务，锁定执行轮次之后、
 * 写任何尝试与事件之前先调用它，统一"执行轮次 → 工单"的加锁顺序；否则插入事件时外键检查先取得
 * 工单行的共享锁，之后更新工单还要升级为排他锁，形成死锁窗口。
 */
export async function lockTicketRow(manager: EntityManager, ticketId: number): Promise<void> {
  await manager
    .createQueryBuilder(TicketEntity, 't')
    .select('t.id')
    .setLock('pessimistic_write')
    .where('t.id = :id', { id: ticketId })
    .getOne()
}
