import { Inject, Injectable } from '@nestjs/common'
import Redis from 'ioredis'

import { InjectRedis } from '~/common/decorators/inject-redis.decorator'

import { WorkerSnapshot } from '../ops/worker-snapshot'
import { withRedisTimeout } from '../queue/redis-timeout'
import { RES_TICKET_CONFIG, ResTicketConfig } from '../resource-ticket.config'
import { WORKER_HEARTBEAT_KEY_PREFIX, WORKER_LAST_SEEN_KEY, WORKER_SNAPSHOT_KEY_PREFIX } from '../resource-ticket.constants'

export interface WorkerStatus {
  online: boolean
  /** 当前在线的 worker 数量（在线键数量） */
  workers: number
  /** 最近一次心跳时间；worker 离线后仍可展示 */
  lastSeenAt: string | null
}

/** 读取 worker 心跳（R20）：在线以带过期时间的心跳键是否存在判定，最近心跳时间取自 last-seen 键 */
@Injectable()
export class WorkerStatusService {
  constructor(
    @InjectRedis() private readonly redis: Redis,
    @Inject(RES_TICKET_CONFIG) private readonly config: ResTicketConfig,
  ) {}

  async status(): Promise<WorkerStatus> {
    // 两次只读互不依赖，并行发出以减少 /meta 的往返
    const [keys, lastSeen] = await Promise.all([this.scanHeartbeatKeys(), this.redis.get(WORKER_LAST_SEEN_KEY)])
    return {
      online: keys.length > 0,
      workers: keys.length,
      lastSeenAt: lastSeen ? new Date(Number(lastSeen)).toISOString() : null,
    }
  }

  /**
   * 运维概览用（计划 003 KTD11）：在线状态与各 worker 快照一起读取，整体受 Redis 等待上限约束，
   * 失败或超时以 RedisOpError 抛出，由调用方把 Redis 部分标为不可用。/meta 仍走 status()，行为不变。
   */
  async overview(): Promise<{ status: WorkerStatus, snapshots: WorkerSnapshot[] }> {
    return withRedisTimeout('worker_overview', this.config.redisOpTimeoutMs, async () => {
      const [status, keys] = await Promise.all([this.status(), this.scanKeys(WORKER_SNAPSHOT_KEY_PREFIX)])
      const values = keys.length > 0 ? await this.redis.mget(...keys) : []
      return { status, snapshots: values.flatMap(value => parseSnapshot(value)) }
    })
  }

  private scanHeartbeatKeys(): Promise<string[]> {
    return this.scanKeys(WORKER_HEARTBEAT_KEY_PREFIX)
  }

  private async scanKeys(prefix: string): Promise<string[]> {
    const keys: string[] = []
    let cursor = '0'
    do {
      const [next, batch] = await this.redis.scan(cursor, 'MATCH', `${prefix}*`, 'COUNT', 100)
      keys.push(...batch)
      cursor = next
    } while (cursor !== '0')
    return keys
  }
}

/** 键在 SCAN 与 MGET 之间过期时值为 null；内容损坏的快照跳过，不让一条坏数据拖垮整个概览 */
function parseSnapshot(value: string | null): WorkerSnapshot[] {
  if (!value)
    return []
  try {
    return [JSON.parse(value) as WorkerSnapshot]
  }
  catch {
    return []
  }
}
