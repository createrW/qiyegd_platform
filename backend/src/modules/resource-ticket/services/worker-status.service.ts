import { Injectable } from '@nestjs/common'
import Redis from 'ioredis'

import { InjectRedis } from '~/common/decorators/inject-redis.decorator'

import { WORKER_HEARTBEAT_KEY_PREFIX, WORKER_LAST_SEEN_KEY } from '../resource-ticket.constants'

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
  constructor(@InjectRedis() private readonly redis: Redis) {}

  async status(): Promise<WorkerStatus> {
    // 两次只读互不依赖，并行发出以减少 /meta 的往返
    const [keys, lastSeen] = await Promise.all([this.scanHeartbeatKeys(), this.redis.get(WORKER_LAST_SEEN_KEY)])
    return {
      online: keys.length > 0,
      workers: keys.length,
      lastSeenAt: lastSeen ? new Date(Number(lastSeen)).toISOString() : null,
    }
  }

  private async scanHeartbeatKeys(): Promise<string[]> {
    const keys: string[] = []
    let cursor = '0'
    do {
      const [next, batch] = await this.redis.scan(cursor, 'MATCH', `${WORKER_HEARTBEAT_KEY_PREFIX}*`, 'COUNT', 100)
      keys.push(...batch)
      cursor = next
    } while (cursor !== '0')
    return keys
  }
}
